/**
 * The org's template library (design §1.2): the write and the reads.
 *
 * A library write changes no `template`, `template_draft` or `template_op`
 * row. Template rows keep describing their last compile, and the ops path
 * compares entries, not stored hashes, so open drafts stay keepable and
 * undoable across library writes (store rule 7).
 *
 * `putLibraryFile` takes an org-wide advisory lock that serialises the org's
 * library writes. It may join a caller's transaction, but keep it out of one
 * that holds a template row lock, so the org-wide lock is never held across a
 * compile (a template write holds its row lock across one).
 */
import {
  and,
  type DbOrTx,
  eq,
  sqlExpr,
  template,
  templateLibraryFile,
  templateLibraryFileVersion,
} from "@wraps/db";
import { LIMITS, sourceHash } from "@wraps/template-engine";
import { asc } from "drizzle-orm";
import type { StoreContext, TemplateOrigin } from "./context";
import { IF_MATCH_EMPTY } from "./if-match";
import { validateLibraryPath } from "./library-path";
import { inTransaction } from "./write-helpers";

/** Files per org. */
export const LIBRARY_MAX_FILES = 200;
/**
 * Total `source` characters per org. Every op, keep, render and head poll
 * loads the whole library, so an unbounded library is a per-request cost.
 * An initial value: tune it once real libraries are measured.
 */
export const LIBRARY_MAX_BYTES = 2_000_000;

export type PutLibraryFileInput = {
  path: string;
  source: string;
  /**
   * A 64-hex `sourceHash` (write only over that content), `"empty"` (create
   * only), or absent (last write wins).
   */
  ifMatch?: string | null;
};

export type LibraryFileCurrent = { sourceHash: string; version: number };

export type PutLibraryFileResult =
  | {
      kind: "ok";
      path: string;
      sourceHash: string;
      version: number;
      created: boolean;
      /** The stored source was already this: no version row, no timestamps changed. */
      unchanged: boolean;
    }
  /** `current` is null when no such file exists. */
  | { kind: "conflict"; current: LibraryFileCurrent | null }
  | { kind: "invalid_path"; reason: string }
  | { kind: "path_case_collision"; existingPath: string }
  | { kind: "library_full"; reason: "files" | "bytes" }
  | { kind: "source_too_large"; limit: number };

export type LibraryFile = {
  path: string;
  source: string;
  sourceHash: string;
  version: number;
  updatedAt: Date;
  lastEditedFrom: TemplateOrigin | null;
};

export type ListedLibraryFile = Omit<LibraryFile, "source"> & {
  /**
   * Org templates whose stored `libraryImports` contains the path. That
   * column describes each template's last compile, not the current library.
   */
  usedBy: number;
};

/** Max version of a library file, read through its org-scoped file row. */
// Table names are spelled out: drizzle leaves a single-table query's columns
// unqualified, so `id` here would bind to the version table's own column.
// Built per query, not at import: tests that mock `@wraps/db` import the store.
const maxVersion = () => sqlExpr<number>`(
  select coalesce(max(v.version), 0)::int
  from template_library_file_version v
  where v.library_file_id = "template_library_file"."id"
)`;

async function currentOf(
  tx: DbOrTx,
  organizationId: string,
  path: string
): Promise<LibraryFileCurrent | null> {
  const [row] = await tx
    .select({
      sourceHash: templateLibraryFile.sourceHash,
      version: maxVersion(),
    })
    .from(templateLibraryFile)
    .where(
      and(
        eq(templateLibraryFile.organizationId, organizationId),
        eq(templateLibraryFile.path, path)
      )
    )
    .limit(1);
  return row ?? null;
}

async function insertVersion(
  tx: DbOrTx,
  v: { fileId: string; source: string; hash: string; userId: string | null }
): Promise<number> {
  // Race-free under the org's library lock.
  const [row] = await tx
    .insert(templateLibraryFileVersion)
    .values({
      libraryFileId: v.fileId,
      source: v.source,
      sourceHash: v.hash,
      version: sqlExpr`(
        select coalesce(max(${templateLibraryFileVersion.version}), 0) + 1
        from ${templateLibraryFileVersion}
        where ${templateLibraryFileVersion.libraryFileId} = ${v.fileId}
      )`,
      createdBy: v.userId,
    })
    .returning({ version: templateLibraryFileVersion.version });
  if (!row) {
    throw new Error("template-store: library version insert returned no row");
  }
  return row.version;
}

/** What the caps and the case check need, read under the lock. */
async function libraryShape(tx: DbOrTx, organizationId: string, path: string) {
  const [row] = await tx
    .select({
      files: sqlExpr<number>`count(*)::int`,
      otherChars: sqlExpr<number>`coalesce(sum(char_length(${templateLibraryFile.source})) filter (where ${templateLibraryFile.path} <> ${path}), 0)::bigint`,
      exists: sqlExpr<boolean>`bool_or(${templateLibraryFile.path} = ${path})`,
      caseTwin: sqlExpr<
        string | null
      >`min(${templateLibraryFile.path}) filter (where lower(${templateLibraryFile.path}) = lower(${path}) and ${templateLibraryFile.path} <> ${path})`,
    })
    .from(templateLibraryFile)
    .where(eq(templateLibraryFile.organizationId, organizationId));
  return {
    files: row?.files ?? 0,
    otherChars: Number(row?.otherChars ?? 0),
    exists: row?.exists === true,
    caseTwin: row?.caseTwin ?? null,
  };
}

type Shape = Awaited<ReturnType<typeof libraryShape>>;
type Refusal = Extract<
  PutLibraryFileResult,
  { kind: "path_case_collision" | "library_full" }
>;

/** The caps and the case check, against the shape read under the lock. */
function refusalFor(
  shape: Shape,
  ifMatch: string | null,
  sourceChars: number
): Refusal | null {
  // A hash ifMatch never creates: its UPDATE answers the conflict.
  const creates =
    !shape.exists && (ifMatch === null || ifMatch === IF_MATCH_EMPTY);
  if (creates && shape.caseTwin !== null) {
    return { kind: "path_case_collision", existingPath: shape.caseTwin };
  }
  if (creates && shape.files >= LIBRARY_MAX_FILES) {
    return { kind: "library_full", reason: "files" };
  }
  if (shape.otherChars + sourceChars > LIBRARY_MAX_BYTES) {
    return { kind: "library_full", reason: "bytes" };
  }
  return null;
}

/**
 * The write itself, with `ifMatch` in the statement. Returns the file's id,
 * or null when it wrote nothing (unchanged, or a conflict).
 */
async function writeFile(
  tx: DbOrTx,
  ctx: StoreContext,
  input: { path: string; source: string; hash: string; ifMatch: string | null }
): Promise<string | null> {
  const { path, hash, ifMatch } = input;
  const written = {
    source: input.source,
    sourceHash: hash,
    lastEditedFrom: ctx.origin,
    lastEditedBy: ctx.userId,
    updatedAt: new Date(),
  };
  const target = [templateLibraryFile.organizationId, templateLibraryFile.path];
  const inserted = { organizationId: ctx.organizationId, path, ...written };
  if (ifMatch === null) {
    // Last write wins; an identical source updates nothing (the WHERE).
    const [upserted] = await tx
      .insert(templateLibraryFile)
      .values(inserted)
      .onConflictDoUpdate({
        target,
        set: written,
        setWhere: sqlExpr`${templateLibraryFile.sourceHash} <> ${hash}`,
      })
      .returning({ id: templateLibraryFile.id });
    return upserted?.id ?? null;
  }
  if (ifMatch === IF_MATCH_EMPTY) {
    const [created] = await tx
      .insert(templateLibraryFile)
      .values(inserted)
      .onConflictDoNothing({ target })
      .returning({ id: templateLibraryFile.id });
    return created?.id ?? null;
  }
  const [row] = await tx
    .update(templateLibraryFile)
    .set(written)
    .where(
      and(
        eq(templateLibraryFile.organizationId, ctx.organizationId),
        eq(templateLibraryFile.path, path),
        eq(templateLibraryFile.sourceHash, ifMatch),
        sqlExpr`${templateLibraryFile.sourceHash} <> ${hash}`
      )
    )
    .returning({ id: templateLibraryFile.id });
  return row?.id ?? null;
}

/**
 * Write one library file. One transaction under the org's library advisory
 * lock: the caps and the case check are read under it, and `ifMatch` is
 * decided by the write statement's own WHERE (store rule 5), never by a
 * pre-check. No step relies on catching a unique violation.
 */
export function putLibraryFile(
  ctx: StoreContext,
  input: PutLibraryFileInput
): Promise<PutLibraryFileResult> {
  const valid = validateLibraryPath(input.path);
  if (!valid.ok) {
    return Promise.resolve({ kind: "invalid_path", reason: valid.reason });
  }
  if (input.source.length > LIMITS.sourceBytes) {
    return Promise.resolve({
      kind: "source_too_large",
      limit: LIMITS.sourceBytes,
    });
  }
  const org = ctx.organizationId;
  const { path, source } = input;
  const hash = sourceHash(source);
  const ifMatch = input.ifMatch ?? null;

  return inTransaction(ctx.db, async (tx): Promise<PutLibraryFileResult> => {
    await tx.execute(
      sqlExpr`select pg_advisory_xact_lock(hashtext(${`wraps-library:${org}`}))`
    );
    const shape = await libraryShape(tx, org, path);
    const refusal = refusalFor(shape, ifMatch, source.length);
    if (refusal) {
      return refusal;
    }
    const fileId = await writeFile(tx, ctx, { path, source, hash, ifMatch });
    if (fileId === null) {
      // Wrote nothing: unchanged, or a conflict. Read under the lock.
      const current = await currentOf(tx, org, path);
      const unchanged =
        current !== null &&
        current.sourceHash === hash &&
        (ifMatch === null || ifMatch === hash);
      if (unchanged) {
        return {
          kind: "ok",
          path,
          sourceHash: hash,
          version: current.version,
          created: false,
          unchanged: true,
        };
      }
      return { kind: "conflict", current };
    }
    const version = await insertVersion(tx, {
      fileId,
      source,
      hash,
      userId: ctx.userId,
    });
    return {
      kind: "ok",
      path,
      sourceHash: hash,
      version,
      created: !shape.exists,
      unchanged: false,
    };
  });
}

/** One library file of the org, or null. */
export async function getLibraryFile(
  ctx: Pick<StoreContext, "db" | "organizationId">,
  path: string
): Promise<LibraryFile | null> {
  const [row] = await ctx.db
    .select({
      path: templateLibraryFile.path,
      source: templateLibraryFile.source,
      sourceHash: templateLibraryFile.sourceHash,
      version: maxVersion(),
      updatedAt: templateLibraryFile.updatedAt,
      lastEditedFrom: templateLibraryFile.lastEditedFrom,
    })
    .from(templateLibraryFile)
    .where(
      and(
        eq(templateLibraryFile.organizationId, ctx.organizationId),
        eq(templateLibraryFile.path, path)
      )
    )
    .limit(1);
  return row ?? null;
}

/** The org's library files, by path, without their source. */
export function listLibraryFiles(
  ctx: Pick<StoreContext, "db" | "organizationId">
): Promise<ListedLibraryFile[]> {
  return ctx.db
    .select({
      path: templateLibraryFile.path,
      sourceHash: templateLibraryFile.sourceHash,
      version: maxVersion(),
      updatedAt: templateLibraryFile.updatedAt,
      lastEditedFrom: templateLibraryFile.lastEditedFrom,
      usedBy: sqlExpr<number>`(
        select count(*)::int from ${template}
        where ${template.organizationId} = "template_library_file"."organization_id"
          and "template_library_file"."path" = any(${template.libraryImports})
      )`,
    })
    .from(templateLibraryFile)
    .where(eq(templateLibraryFile.organizationId, ctx.organizationId))
    .orderBy(asc(templateLibraryFile.path));
}
