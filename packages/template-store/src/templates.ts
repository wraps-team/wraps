import { toPlainText } from "@react-email/render";
import {
  and,
  type DbOrTx,
  eq,
  type NewTemplate,
  sqlExpr,
  type Template,
  type TemplateVersion,
  template,
  templateVersion,
} from "@wraps/db";
import { normalizePlainTextForSes } from "@wraps/template-render";
import type { SQL } from "drizzle-orm";
import type { StoreContext } from "./context";
import {
  type EngineOutcome,
  entryPathFor,
  type LibraryFiles,
  libraryHashesFor,
  loadLibraryFiles,
  runEngine,
  skipsEngine,
} from "./engine";
import {
  type CompiledFields,
  conflictOrMissing,
  engineColumns,
  findOrgTemplate,
  hashOf,
  ifMatchPredicate,
  inTransaction,
  latestVersion,
  libraryHashesOf,
  type WriteResult,
  writeVersionIfSourceChanged,
} from "./write-helpers";

type EngineTarget = {
  id: string;
  slug?: string | null;
  cliProjectPath?: string | null;
  source: string | null;
  channel: "email" | "sms";
  sourceFormat: "tiptap" | "react-email";
};

async function compileTarget(
  db: DbOrTx,
  ctx: StoreContext,
  target: EngineTarget
): Promise<{ outcome: EngineOutcome; library: LibraryFiles }> {
  if (skipsEngine(target)) {
    return { outcome: { ran: false }, library: {} };
  }
  const library = await loadLibraryFiles(db, ctx.organizationId);
  const outcome = await runEngine({
    source: target.source,
    channel: target.channel,
    sourceFormat: target.sourceFormat,
    entry: entryPathFor(target),
    library,
    compile: ctx.compile,
    timeoutMs: ctx.compileTimeoutMs,
    log: ctx.log,
  });
  return { outcome, library };
}

// ── create ──────────────────────────────────────────────────────────────

export type CreateTemplateInput = {
  name: string;
  slug?: string | null;
  description?: string | null;
  subject?: string | null;
  previewText?: string | null;
  emailType?: "marketing" | "transactional";
  channel?: "email" | "sms";
  content: Record<string, unknown>;
  source?: string | null;
} & CompiledFields;

/** A new DRAFT react-email template. No version row (none is written on create today). */
export async function createTemplate(
  ctx: StoreContext,
  input: CreateTemplateInput
): Promise<Template> {
  const id = crypto.randomUUID();
  const channel = input.channel ?? "email";
  const source = input.source ?? null;
  const { outcome } = await compileTarget(ctx.db, ctx, {
    id,
    slug: input.slug,
    source,
    channel,
    sourceFormat: "react-email",
  });
  const cols = engineColumns(outcome, {
    compiledHtml: input.compiledHtml ?? null,
    compiledText: input.compiledText ?? null,
    variables: input.variables ?? [],
  });
  const [row] = await ctx.db
    .insert(template)
    .values({
      id,
      organizationId: ctx.organizationId,
      name: input.name,
      slug: input.slug ?? null,
      description: input.description ?? null,
      subject: input.subject ?? null,
      previewText: input.previewText ?? null,
      ...(input.emailType ? { emailType: input.emailType } : {}),
      channel,
      content: input.content,
      source,
      sourceFormat: "react-email",
      sourceHash: hashOf(source),
      ...cols,
      status: "DRAFT",
      lastEditedFrom: ctx.origin,
      lastEditedBy: ctx.userId,
      createdBy: ctx.userId,
    })
    .returning();
  return row as Template;
}

// ── save source (dashboard editor) ─────────────────────────────────────

export type SaveTemplateSourceInput = {
  id: string;
  source: string;
  testData?: Record<string, unknown>;
  /**
   * sourceHash the client last saw, or `IF_MATCH_EMPTY` when it saw no source;
   * null/absent keeps today's last-write-wins.
   */
  ifMatch?: string | null;
} & CompiledFields;

export function saveTemplateSource(
  ctx: StoreContext,
  input: SaveTemplateSourceInput
): Promise<WriteResult> {
  return inTransaction(ctx.db, async (tx) => {
    const existing = await findOrgTemplate(tx, ctx.organizationId, input.id);
    if (!existing) {
      return { kind: "not_found" };
    }
    const { outcome } = await compileTarget(tx, ctx, {
      ...existing,
      source: input.source,
    });
    const cols = engineColumns(outcome, {
      compiledHtml: input.compiledHtml,
      compiledText: input.compiledText,
      variables: input.variables,
    });
    const [row] = await tx
      .update(template)
      .set({
        source: input.source,
        sourceHash: hashOf(input.source),
        ...cols,
        testData: input.testData,
        lastEditedFrom: ctx.origin,
        lastEditedBy: ctx.userId,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(template.id, input.id),
          eq(template.organizationId, ctx.organizationId),
          ifMatchPredicate(input.ifMatch)
        )
      )
      .returning();
    if (!row) {
      return conflictOrMissing(tx, ctx, input.id);
    }
    await writeVersionIfSourceChanged(tx, {
      organizationId: ctx.organizationId,
      templateId: row.id,
      source: input.source,
      content: row.content,
      compiledHtml: row.compiledHtml,
      userId: ctx.userId,
      origin: ctx.origin,
      libraryHashes: libraryHashesOf(outcome),
      variableSchema: row.variableSchema,
    });
    return { kind: "ok", template: row };
  });
}

// ── patch (API) ─────────────────────────────────────────────────────────

export type PatchTemplateFields = {
  name?: string;
  description?: string;
  subject?: string;
  previewText?: string;
  emailType?: "marketing" | "transactional";
  channel?: "email" | "sms";
} & CompiledFields;

export type PatchTemplateInput = {
  id: string;
  fields: PatchTemplateFields;
  /** When present the template is recompiled and a version row may be written. */
  source?: string;
  ifMatch?: string | null;
};

/**
 * What a source-less patch does to visualEditable, bundleHash and
 * variableSchema when it sends compiled output (compiledHtml, compiledText
 * or variables). If every sent field equals the stored value, all three
 * stay: a client that echoes the row back with a new name hasn't changed
 * what the engine produced. If any differs, the row now holds output the
 * engine didn't produce from its source, so visualEditable = false,
 * bundleHash = null ("unknown") and variableSchema = null (it no longer
 * describes the stored HTML); the next publish then records
 * publishedBundleHash = null rather than claiming SES holds the engine's
 * bundle. Decided in SQL, against the row the UPDATE locks, so no read can
 * race it. engineIssues and libraryImports describe the source, which
 * hasn't changed, so they stay.
 */
function compiledOutputColumns(fields: PatchTemplateFields) {
  const same: SQL[] = [];
  if (fields.compiledHtml !== undefined) {
    same.push(
      sqlExpr`${template.compiledHtml} IS NOT DISTINCT FROM ${fields.compiledHtml}`
    );
  }
  if (fields.compiledText !== undefined) {
    same.push(
      sqlExpr`${template.compiledText} IS NOT DISTINCT FROM ${fields.compiledText}`
    );
  }
  if (fields.variables !== undefined) {
    same.push(
      sqlExpr`${template.variables} IS NOT DISTINCT FROM ${JSON.stringify(fields.variables)}::jsonb`
    );
  }
  if (same.length === 0) {
    return {};
  }
  const unchanged = and(...same);
  return {
    visualEditable: sqlExpr<boolean>`CASE WHEN ${unchanged} THEN ${template.visualEditable} ELSE false END`,
    bundleHash: sqlExpr<
      string | null
    >`CASE WHEN ${unchanged} THEN ${template.bundleHash} ELSE NULL END`,
    variableSchema: sqlExpr<
      Template["variableSchema"]
    >`CASE WHEN ${unchanged} THEN ${template.variableSchema} ELSE NULL END`,
  };
}

/** Partial update. Absent fields keep their stored values; a metadata-only patch does not compile. */
export function patchTemplate(
  ctx: StoreContext,
  input: PatchTemplateInput
): Promise<WriteResult> {
  return inTransaction(ctx.db, async (tx) => {
    const base = {
      ...input.fields,
      lastEditedFrom: ctx.origin,
      lastEditedBy: ctx.userId,
      updatedAt: new Date(),
    };
    if (input.source === undefined) {
      const [patched] = await tx
        .update(template)
        .set({ ...base, ...compiledOutputColumns(input.fields) })
        .where(
          and(
            eq(template.id, input.id),
            eq(template.organizationId, ctx.organizationId),
            ifMatchPredicate(input.ifMatch)
          )
        )
        .returning();
      return patched
        ? { kind: "ok", template: patched }
        : conflictOrMissing(tx, ctx, input.id);
    }

    const existing = await findOrgTemplate(tx, ctx.organizationId, input.id);
    if (!existing) {
      return { kind: "not_found" };
    }
    const { outcome } = await compileTarget(tx, ctx, {
      ...existing,
      channel: input.fields.channel ?? existing.channel,
      sourceFormat: "react-email",
      source: input.source,
    });
    const cols = engineColumns(outcome, {
      compiledHtml: input.fields.compiledHtml,
      compiledText: input.fields.compiledText,
      variables: input.fields.variables,
    });
    const [row] = await tx
      .update(template)
      .set({
        ...base,
        ...cols,
        source: input.source,
        sourceFormat: "react-email",
        sourceHash: hashOf(input.source),
      })
      .where(
        and(
          eq(template.id, input.id),
          eq(template.organizationId, ctx.organizationId),
          ifMatchPredicate(input.ifMatch)
        )
      )
      .returning();
    if (!row) {
      return conflictOrMissing(tx, ctx, input.id);
    }
    await writeVersionIfSourceChanged(tx, {
      organizationId: ctx.organizationId,
      templateId: row.id,
      source: input.source,
      content: row.content,
      compiledHtml: row.compiledHtml,
      userId: ctx.userId,
      origin: ctx.origin,
      libraryHashes: libraryHashesOf(outcome),
      variableSchema: row.variableSchema,
    });
    return { kind: "ok", template: row };
  });
}

// ── duplicate ───────────────────────────────────────────────────────────

/** What a duplicate copies from the original. Each app keeps its own set. */
export type DuplicateValues = Pick<NewTemplate, "name" | "content"> &
  Partial<
    Pick<
      NewTemplate,
      | "description"
      | "subject"
      | "previewText"
      | "emailType"
      | "channel"
      | "variables"
      | "testData"
      | "source"
      | "sourceFormat"
      | "aiGenerated"
    >
  >;

export type DuplicateTemplateInput = {
  id: string;
  copy: (original: Template) => DuplicateValues;
};

/** A DRAFT copy. Never copies slug, sesTemplateName, publishedAt or publishedBundleHash. */
export async function duplicateTemplate(
  ctx: StoreContext,
  input: DuplicateTemplateInput
): Promise<Template | null> {
  const original = await findOrgTemplate(ctx.db, ctx.organizationId, input.id);
  if (!original) {
    return null;
  }
  const values = input.copy(original);
  const id = crypto.randomUUID();
  const { outcome } = await compileTarget(ctx.db, ctx, {
    id,
    source: values.source ?? null,
    channel: values.channel ?? "email",
    sourceFormat: values.sourceFormat ?? "react-email",
  });
  const compiled = outcome.ran && outcome.compiled;
  const cols = compiled
    ? engineColumns(outcome, {})
    : {
        compiledHtml: original.compiledHtml,
        compiledText: original.compiledText,
        visualEditable: original.visualEditable,
        engineIssues: original.engineIssues,
        libraryImports: original.libraryImports,
        bundleHash: original.bundleHash,
        variableSchema: original.variableSchema,
      };
  const [row] = await ctx.db
    .insert(template)
    .values({
      ...values,
      ...cols,
      id,
      organizationId: ctx.organizationId,
      sourceHash: hashOf(values.source),
      status: "DRAFT",
      lastEditedFrom: ctx.origin,
      lastEditedBy: ctx.userId,
      createdBy: ctx.userId,
    })
    .returning();
  return row as Template;
}

// ── versions ────────────────────────────────────────────────────────────

export type RestoreResult =
  | { kind: "ok"; template: Template; restoredFromVersion: number }
  | { kind: "template_not_found" }
  | { kind: "version_not_found" };

/**
 * Restore a version: a backup row of the current state, the template update,
 * and a "Restored from" row, as the dashboard has always written. The
 * template is resolved under the org before the version is read, and the
 * version is read through a join on its org-scoped parent.
 */
export function restoreTemplateVersion(
  ctx: StoreContext,
  input: { id: string; versionId: string }
): Promise<RestoreResult> {
  return inTransaction(ctx.db, async (tx) => {
    const existing = await findOrgTemplate(tx, ctx.organizationId, input.id);
    if (!existing) {
      return { kind: "template_not_found" };
    }
    const [found] = await tx
      .select({ version: templateVersion })
      .from(templateVersion)
      .innerJoin(template, eq(template.id, templateVersion.templateId))
      .where(
        and(
          eq(templateVersion.id, input.versionId),
          eq(templateVersion.templateId, existing.id),
          eq(template.organizationId, ctx.organizationId)
        )
      )
      .limit(1);
    if (!found) {
      return { kind: "version_not_found" };
    }
    const restoring = found.version;

    const { outcome, library } = await compileTarget(tx, ctx, {
      ...existing,
      source: restoring.source,
    });
    const fallbackHtml = restoring.compiledHtml;
    const cols = engineColumns(outcome, {
      compiledHtml: fallbackHtml,
      // As the API publish route derives it.
      compiledText:
        fallbackHtml === null
          ? null
          : normalizePlainTextForSes(toPlainText(fallbackHtml), fallbackHtml),
    });

    const latest = await latestVersion(tx, ctx.organizationId, existing.id);
    const nextVersion = latest ? latest.version + 1 : 1;
    // The library is loaded only when the engine ran; the backup row needs it
    // whenever the current state imports something.
    const backupLibrary =
      (existing.libraryImports?.length ?? 0) > 0 && !outcome.ran
        ? await loadLibraryFiles(tx, ctx.organizationId)
        : library;

    await tx.insert(templateVersion).values({
      templateId: existing.id,
      content: existing.content,
      source: existing.source,
      compiledHtml: existing.compiledHtml,
      version: nextVersion,
      createdBy: ctx.userId,
      changeNote: `Backup before restoring to v${restoring.version}`,
      sourceHash: hashOf(existing.source),
      libraryHashes:
        existing.libraryImports === null
          ? null
          : libraryHashesFor(existing.libraryImports, backupLibrary),
      lastEditedFrom: existing.lastEditedFrom,
      variableSchema: existing.variableSchema,
    });

    const [row] = await tx
      .update(template)
      .set({
        content: restoring.content,
        source: restoring.source,
        sourceHash: hashOf(restoring.source),
        ...cols,
        updatedAt: new Date(),
        lastEditedBy: ctx.userId,
        lastEditedFrom: ctx.origin,
      })
      .where(
        and(
          eq(template.id, existing.id),
          eq(template.organizationId, ctx.organizationId)
        )
      )
      .returning();

    await tx.insert(templateVersion).values({
      templateId: existing.id,
      content: restoring.content,
      source: restoring.source,
      compiledHtml: restoring.compiledHtml,
      version: nextVersion + 1,
      createdBy: ctx.userId,
      changeNote: `Restored from v${restoring.version}`,
      sourceHash: hashOf(restoring.source),
      libraryHashes: libraryHashesOf(outcome),
      lastEditedFrom: ctx.origin,
      // Beside restoring.compiledHtml: accepted, since nothing reads a
      // version row's schema for sending (099b reads the template row's).
      variableSchema: row?.variableSchema ?? null,
    });

    return {
      kind: "ok",
      template: row as Template,
      restoredFromVersion: restoring.version,
    };
  });
}

/** A manual snapshot of the template's current state as a version row. */
export function snapshotTemplateVersion(
  ctx: StoreContext,
  input: { id: string; changeNote: string | null }
): Promise<{ kind: "ok"; version: TemplateVersion } | { kind: "not_found" }> {
  return inTransaction(ctx.db, async (tx) => {
    const existing = await findOrgTemplate(tx, ctx.organizationId, input.id);
    if (!existing) {
      return { kind: "not_found" };
    }
    const libraryHashes =
      existing.libraryImports === null
        ? null
        : libraryHashesFor(
            existing.libraryImports,
            existing.libraryImports.length > 0
              ? await loadLibraryFiles(tx, ctx.organizationId)
              : {}
          );
    const latest = await latestVersion(tx, ctx.organizationId, existing.id);
    const [version] = await tx
      .insert(templateVersion)
      .values({
        templateId: existing.id,
        content: existing.content,
        source: existing.source,
        compiledHtml: existing.compiledHtml,
        version: latest ? latest.version + 1 : 1,
        createdBy: ctx.userId,
        changeNote: input.changeNote,
        sourceHash: hashOf(existing.source),
        libraryHashes,
        lastEditedFrom: ctx.origin,
        variableSchema: existing.variableSchema,
      })
      .returning();
    return { kind: "ok", version: version as TemplateVersion };
  });
}
