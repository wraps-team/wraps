import { and, eq, type TemplateEngineIssue, template } from "@wraps/db";
import { sourceHash } from "@wraps/template-engine";
import type { StoreContext } from "./context";
import {
  type EngineOutcome,
  entryPathFor,
  loadLibraryFiles,
  runEngine,
  skipsEngine,
} from "./engine";
import { IF_MATCH_EMPTY } from "./if-match";
import {
  hashOf,
  inTransaction,
  writeVersionIfSourceChanged,
} from "./write-helpers";

/** One template as `wraps email templates push` sends it. */
export type CliPushBody = {
  slug: string;
  source: string;
  compiledHtml: string;
  compiledText: string;
  subject: string;
  previewText?: string;
  emailType: "marketing" | "transactional";
  channel?: "email" | "sms";
  variables: Array<{ name: string; fallback?: string }>;
  /** The CLI's hash of the source. The store computes its own and only logs a mismatch. */
  sourceHash: string;
  sesTemplateName: string;
  cliProjectPath?: string;
  force?: boolean;
};

/** A push compiled ahead of the write, so a batch compiles outside its transaction. */
export type PreparedCliPush = {
  body: CliPushBody;
  outcome: EngineOutcome;
};

export type CliUpsertResult = {
  id: string;
  slug: string;
  /** ISO 8601. */
  updatedAt: string;
  created: boolean;
  conflict?: boolean;
  /** On a conflict: the row's real lastEditedFrom. */
  lastEditedFrom?: string | null;
};

type CompileCtx = Pick<
  StoreContext,
  | "db"
  | "organizationId"
  | "log"
  | "compile"
  | "compileTimeoutMs"
  | "compileConcurrency"
>;

/**
 * Compiles a CLI batch runs at once. Each is a renderer invocation in
 * production; 4 keeps a 200-template push's compile phase under 10 s
 * (plans/097-evidence.md) without one org filling the renderer's reserved
 * concurrency.
 */
export const DEFAULT_COMPILE_CONCURRENCY = 4;

/**
 * Compile every push against the org's library, loaded once, at most
 * `compileConcurrency` at a time. The result keeps the input's order.
 */
export async function prepareCliPushes(
  ctx: CompileCtx,
  bodies: readonly CliPushBody[]
): Promise<PreparedCliPush[]> {
  const needsEngine = bodies.some(
    (b) =>
      !skipsEngine({
        source: b.source,
        channel: b.channel ?? "email",
        sourceFormat: "react-email",
      })
  );
  const library = needsEngine
    ? await loadLibraryFiles(ctx.db, ctx.organizationId)
    : {};
  const prepared: PreparedCliPush[] = new Array(bodies.length);
  let next = 0;
  const worker = async () => {
    while (next < bodies.length) {
      const index = next;
      next += 1;
      const body = bodies[index] as CliPushBody;
      const outcome = await runEngine({
        source: body.source,
        channel: body.channel ?? "email",
        sourceFormat: "react-email",
        entry: entryPathFor({
          id: body.slug,
          slug: body.slug,
          cliProjectPath: body.cliProjectPath,
        }),
        library,
        compile: ctx.compile,
        timeoutMs: ctx.compileTimeoutMs,
        log: ctx.log,
      });
      prepared[index] = { body, outcome };
    }
  };
  const width = Math.max(
    1,
    Math.min(
      ctx.compileConcurrency ?? DEFAULT_COMPILE_CONCURRENCY,
      bodies.length
    )
  );
  await Promise.all(
    Array.from({ length: width }, () =>
      worker().catch((error: unknown) => {
        // Stop the other workers: the batch fails as a whole.
        next = bodies.length;
        throw error;
      })
    )
  );
  return prepared;
}

/**
 * What a push stores beside the CLI's own output (which is always stored
 * unchanged): visual-edit safety, issues, closure, bundle hash, and the
 * engine's variable schema only when the engine's HTML is the CLI's, so the
 * schema always describes the stored HTML. The CLI's `variables` stay as
 * pushed.
 */
function cliEngineColumns(outcome: EngineOutcome, cliHtml: string) {
  if (!outcome.ran) {
    return {
      visualEditable: false,
      engineIssues: [] as TemplateEngineIssue[],
      libraryImports: null,
      bundleHash: null,
      variableSchema: null,
    };
  }
  if (!(outcome.compiled && outcome.result)) {
    return {
      visualEditable: false,
      engineIssues: outcome.issues,
      libraryImports: outcome.libraryImports,
      bundleHash: null,
      variableSchema: null,
    };
  }
  const same = outcome.result.compiledHtml === cliHtml;
  return {
    visualEditable: same,
    engineIssues: same
      ? []
      : [
          {
            code: "cli_html_mismatch",
            message:
              "The CLI's compiled HTML differs from the server's; the visual editor treats this template as code-only until it is saved from the dashboard.",
          },
        ],
    libraryImports: outcome.libraryImports,
    bundleHash: outcome.bundleHash,
    variableSchema: same ? (outcome.result.variableSchema ?? null) : null,
  };
}

/**
 * The old-client rule (no ifMatch): a dashboard or API edit blocks the push.
 * With ifMatch: the stored source moved since the CLI last saw it, or, for
 * `IF_MATCH_EMPTY`, the template has a source now.
 */
function isPushConflict(
  existing: { source: string | null; lastEditedFrom: string | null },
  force: boolean | undefined,
  ifMatch: string | undefined
): boolean {
  if (force) {
    return false;
  }
  if (ifMatch === undefined) {
    return (
      existing.lastEditedFrom === "dashboard" ||
      existing.lastEditedFrom === "api"
    );
  }
  if (ifMatch === IF_MATCH_EMPTY) {
    return existing.source !== null;
  }
  return hashOf(existing.source) !== ifMatch;
}

/**
 * Upsert one pushed template by (organizationId, slug). A push is a publish
 * (design §5.4): it sets status PUBLISHED, publishedAt, publishedBundleHash
 * and writes a version row when the source changed.
 *
 * Conflicts: with no `ifMatch` (every client today) the old rule holds
 * exactly: a row last edited from the dashboard or the API refuses the push
 * unless `force`. With `ifMatch`, the push is refused when the stored
 * source's hash differs from it.
 */
export async function upsertTemplateFromCli(
  ctx: StoreContext,
  input: { body: CliPushBody; ifMatch?: string; prepared?: PreparedCliPush }
): Promise<CliUpsertResult> {
  const { body } = input;
  const prepared = input.prepared ?? (await prepareCliPushes(ctx, [body]))[0];
  const outcome = (prepared as PreparedCliPush).outcome;
  const serverHash = sourceHash(body.source);
  if (serverHash !== body.sourceHash) {
    ctx.log?.warn(
      "template-store: CLI-sent sourceHash differs from the server's",
      {
        slug: body.slug,
        organizationId: ctx.organizationId,
      }
    );
  }
  const cols = cliEngineColumns(outcome, body.compiledHtml);

  return inTransaction(ctx.db, async (tx) => {
    const now = new Date();
    const [existing] = await tx
      .select({
        id: template.id,
        source: template.source,
        lastEditedFrom: template.lastEditedFrom,
        updatedAt: template.updatedAt,
      })
      .from(template)
      .where(
        and(
          eq(template.organizationId, ctx.organizationId),
          eq(template.slug, body.slug)
        )
      )
      .limit(1);

    const written = {
      source: body.source,
      sourceFormat: "react-email" as const,
      sourceHash: serverHash,
      subject: body.subject,
      previewText: body.previewText ?? null,
      compiledHtml: body.compiledHtml,
      compiledText: body.compiledText,
      emailType: body.emailType,
      channel: body.channel ?? "email",
      variables: body.variables as Record<string, unknown>[],
      sesTemplateName: body.sesTemplateName,
      status: "PUBLISHED" as const,
      publishedAt: now,
      publishedBundleHash: cols.bundleHash,
      pushedFromCli: true,
      lastPushedAt: now,
      cliProjectPath: body.cliProjectPath,
      lastEditedBy: ctx.userId,
      lastEditedFrom: ctx.origin,
      ...cols,
    };

    if (existing) {
      if (isPushConflict(existing, body.force, input.ifMatch)) {
        return {
          id: existing.id,
          slug: body.slug,
          updatedAt: existing.updatedAt.toISOString(),
          created: false,
          conflict: true,
          lastEditedFrom: existing.lastEditedFrom,
        };
      }
      const [row] = await tx
        .update(template)
        .set({ ...written, updatedAt: now })
        .where(
          and(
            eq(template.id, existing.id),
            eq(template.organizationId, ctx.organizationId)
          )
        )
        .returning({ id: template.id, content: template.content });
      await writeVersionIfSourceChanged(tx, {
        organizationId: ctx.organizationId,
        templateId: existing.id,
        source: body.source,
        content: row?.content ?? {},
        compiledHtml: body.compiledHtml,
        userId: ctx.userId,
        origin: ctx.origin,
        libraryHashes: outcome.ran ? outcome.libraryHashes : null,
        variableSchema: cols.variableSchema,
      });
      return {
        id: existing.id,
        slug: body.slug,
        updatedAt: now.toISOString(),
        created: false,
      };
    }

    const id = crypto.randomUUID();
    await tx.insert(template).values({
      ...written,
      id,
      organizationId: ctx.organizationId,
      name: body.slug,
      slug: body.slug,
      content: {}, // Code-pushed templates have no editor content
      createdBy: ctx.userId,
    });
    await writeVersionIfSourceChanged(tx, {
      organizationId: ctx.organizationId,
      templateId: id,
      source: body.source,
      content: {},
      compiledHtml: body.compiledHtml,
      userId: ctx.userId,
      origin: ctx.origin,
      libraryHashes: outcome.ran ? outcome.libraryHashes : null,
      variableSchema: cols.variableSchema,
    });
    return { id, slug: body.slug, updatedAt: now.toISOString(), created: true };
  });
}
