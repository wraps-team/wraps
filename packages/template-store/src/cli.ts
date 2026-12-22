import {
  and,
  type DbOrTx,
  eq,
  isNull,
  or,
  type TemplateEngineIssue,
  template,
} from "@wraps/db";
import { sourceHash } from "@wraps/template-engine";
import { sql } from "drizzle-orm";
import type { StoreContext } from "./context";
import {
  type EngineOutcome,
  entryPathFor,
  loadLibraryFiles,
  runEngine,
  skipsEngine,
} from "./engine";
import {
  hashOf,
  ifMatchPredicate,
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
  /** On a conflict: the stored source's hash (null when it has none). */
  currentSourceHash?: string | null;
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
 * Which existing row a push may overwrite, as a WHERE clause so the check
 * and the write are one statement (store rule 5). `force` overwrites
 * anything. With `ifMatch`, the stored source must still be the one the CLI
 * last saw (`IF_MATCH_EMPTY`: still none). Without it, the old-client rule:
 * only a row last written by a push (or never edited) is overwritten, so a
 * dashboard or API edit blocks the push.
 *
 * `ifUpdatedAt`, the row's `updatedAt` when the CLI last saw it, covers what
 * the source hash can't see: after a dashboard or API edit of the subject or
 * another pushed field, the push passes only if the CLI has seen that edit.
 */
function pushMayOverwrite(
  force: boolean | undefined,
  ifMatch: string | undefined,
  ifUpdatedAt: string | undefined
) {
  if (force) {
    return;
  }
  const lastWrittenByPush = or(
    isNull(template.lastEditedFrom),
    eq(template.lastEditedFrom, "cli")
  );
  if (ifMatch === undefined) {
    return lastWrittenByPush;
  }
  if (ifUpdatedAt === undefined) {
    return ifMatchPredicate(ifMatch);
  }
  // Milliseconds, which is what a caller was told. The column is a UTC
  // timestamp without a zone, so the value is normalised to UTC first.
  const seen = new Date(ifUpdatedAt).toISOString();
  return and(
    ifMatchPredicate(ifMatch),
    or(
      lastWrittenByPush,
      sql`date_trunc('milliseconds', ${template.updatedAt}) = ${seen}::timestamp`
    )
  );
}

/** The push's conflict answer when the org has a template with this slug, else null. */
async function pushConflict(
  tx: DbOrTx,
  organizationId: string,
  slug: string
): Promise<CliUpsertResult | null> {
  const [existing] = await tx
    .select({
      id: template.id,
      source: template.source,
      lastEditedFrom: template.lastEditedFrom,
      updatedAt: template.updatedAt,
    })
    .from(template)
    .where(
      and(eq(template.organizationId, organizationId), eq(template.slug, slug))
    )
    .limit(1);
  if (!existing) {
    return null;
  }
  return {
    id: existing.id,
    slug,
    updatedAt: existing.updatedAt.toISOString(),
    created: false,
    conflict: true,
    lastEditedFrom: existing.lastEditedFrom,
    currentSourceHash: hashOf(existing.source),
  };
}

/**
 * Upsert one pushed template by (organizationId, slug). A push is a publish
 * (design §5.4): it sets status PUBLISHED, publishedAt, publishedBundleHash
 * and writes a version row when the source changed.
 *
 * Conflicts: with no `ifMatch` the old rule holds exactly: a row last
 * edited from the dashboard or the API refuses the push unless `force`.
 * With `ifMatch` (a hash or `IF_MATCH_EMPTY`), the push is refused when the
 * stored source moved, and with `ifUpdatedAt` too, when the dashboard or the
 * API wrote the row since. All live in the UPDATE's WHERE, so two concurrent
 * pushes with one `ifMatch` can't both win. A missing row is created
 * (`ON CONFLICT DO NOTHING`), whatever `ifMatch` says; losing a concurrent
 * create is a conflict when `ifMatch` was sent without `force`, else the
 * update runs once.
 */
export async function upsertTemplateFromCli(
  ctx: StoreContext,
  input: {
    body: CliPushBody;
    ifMatch?: string;
    ifUpdatedAt?: string;
    prepared?: PreparedCliPush;
  }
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

  return inTransaction(ctx.db, async (tx): Promise<CliUpsertResult> => {
    const now = new Date();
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
    const version = (templateId: string, content: Record<string, unknown>) =>
      writeVersionIfSourceChanged(tx, {
        organizationId: ctx.organizationId,
        templateId,
        source: body.source,
        content,
        compiledHtml: body.compiledHtml,
        userId: ctx.userId,
        origin: ctx.origin,
        libraryHashes: outcome.ran ? outcome.libraryHashes : null,
        variableSchema: cols.variableSchema,
      });

    const update = async (): Promise<CliUpsertResult | null> => {
      const [row] = await tx
        .update(template)
        .set({ ...written, updatedAt: now })
        .where(
          and(
            eq(template.organizationId, ctx.organizationId),
            eq(template.slug, body.slug),
            pushMayOverwrite(body.force, input.ifMatch, input.ifUpdatedAt)
          )
        )
        .returning({ id: template.id, content: template.content });
      if (!row) {
        return null;
      }
      await version(row.id, row.content ?? {});
      return {
        id: row.id,
        slug: body.slug,
        updatedAt: now.toISOString(),
        created: false,
      };
    };

    const updated = await update();
    if (updated) {
      return updated;
    }
    // Zero rows: refused by the WHERE, or no such row yet. Try the create
    // before reading the row, so a row a concurrent push commits in between
    // can't turn a push without ifMatch into a conflict.
    const id = crypto.randomUUID();
    const [created] = await tx
      .insert(template)
      .values({
        ...written,
        id,
        organizationId: ctx.organizationId,
        name: body.slug,
        slug: body.slug,
        content: {}, // Code-pushed templates have no editor content
        createdBy: ctx.userId,
        updatedAt: now,
      })
      .onConflictDoNothing({
        target: [template.organizationId, template.slug],
      })
      .returning({ id: template.id });
    if (created) {
      await version(id, {});
      return {
        id,
        slug: body.slug,
        updatedAt: now.toISOString(),
        created: true,
      };
    }
    // The row exists: refused by the WHERE, or a concurrent push created it
    // after our UPDATE. Without ifMatch, or with force, the update path runs
    // once more.
    if (input.ifMatch === undefined || body.force) {
      const retried = await update();
      if (retried) {
        return retried;
      }
    }
    const lost = await pushConflict(tx, ctx.organizationId, body.slug);
    if (!lost) {
      throw new Error(
        "template-store: the push found the template's slug taken, but no row"
      );
    }
    return lost;
  });
}
