import {
  and,
  type DbOrTx,
  desc,
  eq,
  sqlExpr,
  type Template,
  type TemplateEngineIssue,
  type TemplateVariableSchemaEntry,
  template,
  templateVersion,
} from "@wraps/db";
import { sourceHash } from "@wraps/template-engine";
import type { StoreContext, TemplateOrigin } from "./context";
import type { EngineOutcome } from "./engine";
import { IF_MATCH_EMPTY } from "./if-match";

/** The row's state when an `ifMatch` write lost, for the 409 body. */
export type ConflictState = {
  sourceHash: string | null;
  updatedAt: Date;
  lastEditedFrom: string | null;
};

export type WriteResult =
  | { kind: "ok"; template: Template }
  | { kind: "not_found" }
  | { kind: "conflict"; current: ConflictState };

export type CompiledFields = {
  compiledHtml?: string | null;
  compiledText?: string | null;
  variables?: Record<string, unknown>[];
};

export type EngineColumns = CompiledFields & {
  visualEditable: boolean;
  engineIssues: TemplateEngineIssue[];
  libraryImports: string[] | null;
  bundleHash: string | null;
  /** The engine's variable schema, only beside the engine's own compiled output. */
  variableSchema: TemplateVariableSchemaEntry[] | null;
};

/** Run `fn` atomically: in the caller's transaction when given one, else in a new one. */
export function inTransaction<T>(
  db: DbOrTx,
  fn: (tx: DbOrTx) => Promise<T>
): Promise<T> {
  if ("rollback" in db) {
    return fn(db);
  }
  return db.transaction((tx) => fn(tx));
}

export function hashOf(source: string | null | undefined): string | null {
  return typeof source === "string" ? sourceHash(source) : null;
}

/** The template, only if it belongs to the org. */
export async function findOrgTemplate(
  db: DbOrTx,
  organizationId: string,
  id: string
): Promise<Template | null> {
  const [row] = await db
    .select()
    .from(template)
    .where(
      and(eq(template.id, id), eq(template.organizationId, organizationId))
    )
    .limit(1);
  return row ?? null;
}

/**
 * `ifMatch` lives in the UPDATE's WHERE, so two concurrent saves with the
 * same ifMatch cannot both win: the second re-checks the predicate after the
 * first commits and updates nothing. `IF_MATCH_EMPTY` matches only a row whose
 * source is NULL (an empty string has a hash, so it takes the hash branch);
 * null or undefined adds no predicate (last-write-wins).
 */
export function ifMatchPredicate(ifMatch: string | null | undefined) {
  if (ifMatch === null || ifMatch === undefined) {
    return;
  }
  if (ifMatch === IF_MATCH_EMPTY) {
    return sqlExpr`${template.source} IS NULL`;
  }
  return sqlExpr`encode(sha256(convert_to(${template.source}, 'UTF8')), 'hex') = ${ifMatch}`;
}

/** After an UPDATE matched nothing: a conflict when the row exists, else not found. */
export async function conflictOrMissing(
  db: DbOrTx,
  ctx: StoreContext,
  id: string
): Promise<WriteResult> {
  const current = await findOrgTemplate(db, ctx.organizationId, id);
  if (!current) {
    return { kind: "not_found" };
  }
  return {
    kind: "conflict",
    current: {
      sourceHash: hashOf(current.source),
      updatedAt: current.updatedAt,
      lastEditedFrom: current.lastEditedFrom,
    },
  };
}

/**
 * Columns a dashboard or API write stores (plan 088 step 3): the engine's
 * output when it compiled, else the writer's fallback.
 */
export function engineColumns(
  outcome: EngineOutcome,
  fallback: CompiledFields
): EngineColumns {
  if (!outcome.ran) {
    return {
      ...fallback,
      visualEditable: false,
      engineIssues: [],
      libraryImports: null,
      bundleHash: null,
      variableSchema: null,
    };
  }
  if (outcome.compiled && outcome.result) {
    return {
      compiledHtml: outcome.result.compiledHtml,
      compiledText: outcome.result.compiledText,
      variables: outcome.result.variables as Record<string, unknown>[],
      visualEditable: true,
      engineIssues: [],
      libraryImports: outcome.libraryImports,
      bundleHash: outcome.bundleHash,
      variableSchema: outcome.result.variableSchema ?? null,
    };
  }
  return {
    ...fallback,
    visualEditable: false,
    engineIssues: outcome.issues,
    libraryImports: outcome.libraryImports,
    bundleHash: null,
    variableSchema: null,
  };
}

/**
 * The template's newest version. Reads through a join on the org-scoped
 * template (store rule 1), even though every caller has just resolved the
 * id under the org.
 */
export async function latestVersion(
  db: DbOrTx,
  organizationId: string,
  templateId: string
) {
  const [row] = await db
    .select({
      version: templateVersion.version,
      source: templateVersion.source,
    })
    .from(templateVersion)
    .innerJoin(template, eq(template.id, templateVersion.templateId))
    .where(
      and(
        eq(templateVersion.templateId, templateId),
        eq(template.organizationId, organizationId)
      )
    )
    .orderBy(desc(templateVersion.version))
    .limit(1);
  return row ?? null;
}

/**
 * The `maybeWriteTemplateVersion` rule: add a version row unless the latest
 * one already holds this source. Call only with a template already resolved
 * under the org.
 */
export async function writeVersionIfSourceChanged(
  db: DbOrTx,
  v: {
    organizationId: string;
    templateId: string;
    source: string;
    content: Record<string, unknown>;
    compiledHtml: string | null;
    userId: string | null;
    origin: TemplateOrigin;
    libraryHashes: Record<string, string> | null;
    /** The schema of the row just written, beside its compiledHtml. */
    variableSchema: TemplateVariableSchemaEntry[] | null;
  }
): Promise<void> {
  const latest = await latestVersion(db, v.organizationId, v.templateId);
  if (latest && latest.source === v.source) {
    return;
  }
  await db.insert(templateVersion).values({
    templateId: v.templateId,
    content: v.content,
    source: v.source,
    compiledHtml: v.compiledHtml,
    version: latest ? latest.version + 1 : 1,
    createdBy: v.userId,
    changeNote: null,
    sourceHash: sourceHash(v.source),
    libraryHashes: v.libraryHashes,
    lastEditedFrom: v.origin,
    variableSchema: v.variableSchema,
  });
}

export function libraryHashesOf(outcome: EngineOutcome) {
  return outcome.ran ? outcome.libraryHashes : null;
}
