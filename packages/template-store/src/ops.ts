/**
 * The template editor's ops path (plan 089a, design §2.1-2.2, §3.1): apply
 * the engine's JSON ops to a template against a known `bundleHash`, either
 * straight to the template (commit) or into a per-turn draft a person later
 * keeps, undoes or discards. Every apply writes one `template_op` row.
 *
 * Locking: every mutating function starts with `SELECT ... FOR UPDATE` on the
 * template row, then reads the draft and assigns `seq`. `saveTemplateSource`
 * joins the same transaction, so a commit holds the lock across one compile.
 *
 * "Current bundleHash" is always computed from the entry and the org library,
 * never read from `template.bundle_hash` (null when not compiled).
 */
import {
  and,
  type DbOrTx,
  desc,
  eq,
  sqlExpr,
  type Template,
  type TemplateDraft,
  template,
  templateDraft,
  templateOp,
} from "@wraps/db";
import {
  apply,
  bundleHash,
  type FileDiff,
  type ModuleSet,
  OpError,
  StaleOpError,
  sourceHash,
  TemplateParseError,
} from "@wraps/template-engine";
import { asc, count, gt, inArray } from "drizzle-orm";
import type { StoreContext } from "./context";
import {
  entryPathFor,
  type LibraryFiles,
  loadLibraryFiles,
  skipsEngine,
} from "./engine";
import { saveTemplateSource } from "./templates";
import { findOrgTemplate, inTransaction } from "./write-helpers";

/** Open drafts per template (decision 15). */
export const MAX_OPEN_DRAFTS = 20;
/** Changes (`template_op` rows) per draft (decision 15). */
export const MAX_DRAFT_CHANGES = 100;
/** Page size cap for `listTemplateOps`. */
export const MAX_OPS_PAGE = 200;
/** Drafts listed beside an op-log page, most recently updated first. */
export const OPS_PAGE_DRAFTS = 100;

export type OpsConflict = {
  kind: "conflict";
  reason: "bundleHash" | "id";
  opIndex: number | null;
  /** Null when the module set no longer parses. */
  currentBundleHash: string | null;
};

export type OpsInvalid = {
  kind: "invalid";
  message: string;
  opIndex: number | null;
};

type NotFound = { kind: "not_found" };
type Unsupported = { kind: "unsupported" };
/** The draft changed at or after the caller's `idleBefore`: left as it is. */
type NotIdle = { kind: "not_idle" };

/** A `replaceSource` op as listed: its size, never its text. */
export type ReplaceSourceSummary = {
  op: "replaceSource";
  path: string;
  chars: number;
};

// ── module sets ─────────────────────────────────────────────────────────

function moduleSetOf(
  entryPath: string,
  library: LibraryFiles,
  entry: string
): ModuleSet {
  return { entry: entryPath, files: { ...library, [entryPath]: entry } };
}

type HashResult = { ok: true; hash: string } | { ok: false; message: string };

/**
 * `bundleHash` parses the import closure, so an unparseable entry or library
 * file, or a closure over the limits, throws `TemplateParseError`.
 */
function tryBundleHash(moduleSet: ModuleSet): HashResult {
  try {
    return { ok: true, hash: bundleHash(moduleSet) };
  } catch (err) {
    if (err instanceof TemplateParseError) {
      return { ok: false, message: err.message };
    }
    throw err;
  }
}

function applyFailure(
  err: unknown,
  currentBundleHash: string | null
): OpsConflict | OpsInvalid {
  if (err instanceof StaleOpError) {
    return {
      kind: "conflict",
      reason: err.reason,
      opIndex: err.opIndex,
      currentBundleHash,
    };
  }
  if (err instanceof OpError) {
    return { kind: "invalid", message: err.message, opIndex: err.opIndex };
  }
  if (err instanceof TemplateParseError) {
    return { kind: "invalid", message: err.message, opIndex: null };
  }
  throw err;
}

function lockTemplate(
  tx: DbOrTx,
  organizationId: string,
  id: string
): Promise<Template | null> {
  return tx
    .select()
    .from(template)
    .where(
      and(eq(template.id, id), eq(template.organizationId, organizationId))
    )
    .for("update")
    .limit(1)
    .then((rows) => rows[0] ?? null);
}

function findOpenDraft(
  db: DbOrTx,
  organizationId: string,
  templateId: string,
  turnId: string
): Promise<TemplateDraft | null> {
  return db
    .select()
    .from(templateDraft)
    .where(
      and(
        eq(templateDraft.organizationId, organizationId),
        eq(templateDraft.templateId, templateId),
        eq(templateDraft.turnId, turnId),
        eq(templateDraft.status, "open")
      )
    )
    .limit(1)
    .then((rows) => rows[0] ?? null);
}

export type LoadedTemplate =
  | {
      kind: "ok";
      row: Template;
      moduleSet: ModuleSet;
      bundleHash: string;
      entryPath: string;
      draft: TemplateDraft | null;
    }
  | NotFound
  | Unsupported
  | {
      kind: "unparseable";
      message: string;
      row: Template;
      moduleSet: ModuleSet;
      entryPath: string;
      draft: TemplateDraft | null;
    };

/**
 * The template's module set (the org library plus its entry) and computed
 * bundleHash. With `turnId`, the entry is that open draft's; a `turnId` that
 * names no open draft is `not_found`.
 */
export async function loadTemplateModuleSet(
  ctx: StoreContext,
  id: string,
  opts: { turnId?: string } = {}
): Promise<LoadedTemplate> {
  const row = await findOrgTemplate(ctx.db, ctx.organizationId, id);
  if (!row) {
    return { kind: "not_found" };
  }
  if (skipsEngine(row)) {
    return { kind: "unsupported" };
  }
  let draft: TemplateDraft | null = null;
  if (opts.turnId !== undefined) {
    draft = await findOpenDraft(
      ctx.db,
      ctx.organizationId,
      row.id,
      opts.turnId
    );
    if (!draft) {
      return { kind: "not_found" };
    }
  }
  const library = await loadLibraryFiles(ctx.db, ctx.organizationId);
  return withHash(row, draft, library);
}

function withHash(
  row: Template,
  draft: TemplateDraft | null,
  library: LibraryFiles
): LoadedTemplate {
  const entryPath = entryPathFor(row);
  const moduleSet = moduleSetOf(
    entryPath,
    library,
    draft ? draft.entry : (row.source as string)
  );
  const hash = tryBundleHash(moduleSet);
  if (!hash.ok) {
    return {
      kind: "unparseable",
      message: hash.message,
      row,
      moduleSet,
      entryPath,
      draft,
    };
  }
  return {
    kind: "ok",
    row,
    moduleSet,
    bundleHash: hash.hash,
    entryPath,
    draft,
  };
}

/** The template's own (not a draft's) computed bundleHash, or null when it doesn't parse. */
function templateHash(
  row: Pick<Template, "id" | "slug" | "cliProjectPath" | "source">,
  library: LibraryFiles
): string | null {
  const hash = tryBundleHash(
    moduleSetOf(entryPathFor(row), library, row.source as string)
  );
  return hash.ok ? hash.hash : null;
}

async function nextSeq(
  tx: DbOrTx,
  organizationId: string,
  templateId: string
): Promise<number> {
  const [row] = await tx
    .select({
      next: sqlExpr<number>`coalesce(max(${templateOp.seq}), 0) + 1`.mapWith(
        Number
      ),
    })
    .from(templateOp)
    .where(
      and(
        eq(templateOp.organizationId, organizationId),
        eq(templateOp.templateId, templateId)
      )
    );
  return row?.next ?? 1;
}

function storeCtxIn(ctx: StoreContext, tx: DbOrTx): StoreContext {
  return { ...ctx, db: tx };
}

// ── apply ───────────────────────────────────────────────────────────────

export type ApplyTemplateOpsInput = {
  id: string;
  /** Public ops, already validated against the engine's `opSchema`. */
  ops: unknown[];
  bundleHash: string;
  turnId?: string;
  commit: boolean;
  /** "api" for API-key callers, "dashboard" for sessions. */
  source: string;
  client?: string | null;
};

export type ApplyTemplateOpsResult =
  | {
      kind: "ok";
      seq: number;
      /** Null only for a direct commit sent without one. */
      turnId: string | null;
      committed: boolean;
      bundleHash: string;
      diffs: FileDiff[];
      /** The draft's base entry is no longer the template's source, or the template doesn't parse. */
      stale: boolean;
      opCount: number;
    }
  | NotFound
  | Unsupported
  | OpsConflict
  | OpsInvalid
  | { kind: "library_edit_unsupported"; paths: string[] }
  | { kind: "draft_limit"; message: string }
  /** `commit: true` with a `turnId` that names an open draft: keep it instead. */
  | { kind: "draft_open"; turnId: string };

export function applyTemplateOps(
  ctx: StoreContext,
  input: ApplyTemplateOpsInput
): Promise<ApplyTemplateOpsResult> {
  return inTransaction(ctx.db, async (tx) => {
    const org = ctx.organizationId;
    const row = await lockTemplate(tx, org, input.id);
    if (!row) {
      return { kind: "not_found" };
    }
    if (skipsEngine(row)) {
      return { kind: "unsupported" };
    }
    const gate = await draftGate(tx, {
      organizationId: org,
      templateId: row.id,
      turnId: input.turnId,
      commit: input.commit,
    });
    if (gate.kind !== "ok") {
      return gate;
    }
    const { draft } = gate;
    const library = await loadLibraryFiles(tx, org);
    const applied = applyToLoaded(
      withHash(row, draft, library),
      input.ops,
      input.bundleHash
    );
    if (applied.kind !== "ok") {
      return applied;
    }
    const target = await writeTarget(tx, ctx, input, {
      row,
      draft,
      library,
      applied,
    });
    if (target.kind !== "ok") {
      return target;
    }
    const seq = await nextSeq(tx, org, row.id);
    await tx.insert(templateOp).values({
      organizationId: org,
      templateId: row.id,
      seq,
      draftId: target.draftId,
      source: input.source,
      client: input.client ?? null,
      turnId: target.turnId,
      userId: ctx.userId,
      apiKeyId: ctx.apiKeyId,
      ops: input.ops,
      inverse: applied.result.inverse,
      baseBundleHash: applied.baseBundleHash,
      resultBundleHash: applied.resultBundleHash,
      status: input.commit ? "committed" : "staged",
    });
    return {
      kind: "ok",
      seq,
      turnId: target.turnId,
      committed: input.commit,
      bundleHash: applied.resultBundleHash,
      diffs: applied.result.diffs,
      stale: target.stale,
      opCount: input.ops.length,
    };
  });
}

/**
 * The open draft `turnId` names, if any. A turnId with no open draft opens
 * one (a stage) or is only recorded (a commit); keep, undo, discard and reads
 * are what require an open draft. Enforces decision 15: the open-draft cap
 * for a new draft, the change cap for an existing one.
 */
async function draftGate(
  tx: DbOrTx,
  q: {
    organizationId: string;
    templateId: string;
    turnId: string | undefined;
    commit: boolean;
  }
): Promise<
  | { kind: "ok"; draft: TemplateDraft | null }
  | { kind: "draft_open"; turnId: string }
  | { kind: "draft_limit"; message: string }
> {
  const draft =
    q.turnId === undefined
      ? null
      : await findOpenDraft(tx, q.organizationId, q.templateId, q.turnId);
  if (draft && q.commit) {
    return { kind: "draft_open", turnId: draft.turnId };
  }
  if (draft) {
    const [changes] = await tx
      .select({ n: count() })
      .from(templateOp)
      .where(
        and(
          eq(templateOp.organizationId, q.organizationId),
          eq(templateOp.draftId, draft.id)
        )
      );
    return (changes?.n ?? 0) >= MAX_DRAFT_CHANGES
      ? {
          kind: "draft_limit",
          message: `at most ${MAX_DRAFT_CHANGES} changes per draft; keep or discard it`,
        }
      : { kind: "ok", draft };
  }
  if (q.commit) {
    return { kind: "ok", draft: null };
  }
  const [open] = await tx
    .select({ n: count() })
    .from(templateDraft)
    .where(
      and(
        eq(templateDraft.organizationId, q.organizationId),
        eq(templateDraft.templateId, q.templateId),
        eq(templateDraft.status, "open")
      )
    );
  return (open?.n ?? 0) >= MAX_OPEN_DRAFTS
    ? {
        kind: "draft_limit",
        message: `at most ${MAX_OPEN_DRAFTS} open drafts per template; keep or discard one`,
      }
    : { kind: "ok", draft: null };
}

type Applied = {
  kind: "ok";
  result: ReturnType<typeof apply>;
  entryPath: string;
  newEntry: string;
  baseBundleHash: string;
  resultBundleHash: string;
};

/** Run `apply` and decision 4's entry-only check, without writing anything. */
function applyToLoaded(
  loaded: LoadedTemplate,
  ops: unknown[],
  sentBundleHash: string
):
  | Applied
  | OpsConflict
  | OpsInvalid
  | { kind: "library_edit_unsupported"; paths: string[] } {
  if (loaded.kind === "unparseable") {
    return { kind: "invalid", message: loaded.message, opIndex: null };
  }
  if (loaded.kind !== "ok") {
    // withHash never returns these.
    return { kind: "invalid", message: loaded.kind, opIndex: null };
  }
  let result: ReturnType<typeof apply>;
  try {
    result = apply(loaded.moduleSet, ops, { bundleHash: sentBundleHash });
  } catch (err) {
    return applyFailure(err, loaded.bundleHash);
  }
  const libraryPaths = result.diffs
    .map((d) => d.path)
    .filter((p) => p !== loaded.entryPath);
  if (libraryPaths.length > 0) {
    return { kind: "library_edit_unsupported", paths: libraryPaths };
  }
  const resultHash = tryBundleHash(result.moduleSet);
  if (!resultHash.ok) {
    return { kind: "invalid", message: resultHash.message, opIndex: null };
  }
  return {
    kind: "ok",
    result,
    entryPath: loaded.entryPath,
    newEntry: result.moduleSet.files[loaded.entryPath] as string,
    baseBundleHash: loaded.bundleHash,
    resultBundleHash: resultHash.hash,
  };
}

/** Commit to the template, or stage into the open draft (or a new one). */
async function writeTarget(
  tx: DbOrTx,
  ctx: StoreContext,
  input: ApplyTemplateOpsInput,
  state: {
    row: Template;
    draft: TemplateDraft | null;
    library: LibraryFiles;
    applied: Applied;
  }
): Promise<
  | {
      kind: "ok";
      draftId: string | null;
      turnId: string | null;
      stale: boolean;
    }
  | NotFound
  | OpsConflict
> {
  const { row, draft, library, applied } = state;
  const org = ctx.organizationId;
  if (input.commit) {
    const saved = await saveTemplateSource(storeCtxIn(ctx, tx), {
      id: row.id,
      source: applied.newEntry,
      ifMatch: sourceHash(row.source as string),
    });
    if (saved.kind === "not_found") {
      return saved;
    }
    if (saved.kind === "conflict") {
      return {
        kind: "conflict",
        reason: "bundleHash",
        opIndex: null,
        // The row lock should make this unreachable; if it fires, the
        // template is at a hash this transaction never computed.
        currentBundleHash: null,
      };
    }
    return {
      kind: "ok",
      draftId: null,
      turnId: input.turnId ?? null,
      stale: false,
    };
  }
  if (draft) {
    await tx
      .update(templateDraft)
      .set({
        entry: applied.newEntry,
        bundleHash: applied.resultBundleHash,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(templateDraft.id, draft.id),
          eq(templateDraft.organizationId, org)
        )
      );
    return {
      kind: "ok",
      draftId: draft.id,
      turnId: draft.turnId,
      stale:
        templateHash(row, library) === null ||
        draft.baseEntry !== (row.source as string),
    };
  }
  const turnId = input.turnId ?? crypto.randomUUID();
  const [created] = await tx
    .insert(templateDraft)
    .values({
      organizationId: org,
      templateId: row.id,
      turnId,
      source: input.source,
      client: input.client ?? null,
      // No draft yet: the module set applied to was the template's own.
      baseBundleHash: applied.baseBundleHash,
      baseEntry: row.source as string,
      entry: applied.newEntry,
      bundleHash: applied.resultBundleHash,
      status: "open",
      createdBy: ctx.userId,
      apiKeyId: ctx.apiKeyId,
    })
    .returning({ id: templateDraft.id });
  return { kind: "ok", draftId: created?.id ?? null, turnId, stale: false };
}

// ── drafts ──────────────────────────────────────────────────────────────

type LockedDraft =
  | {
      kind: "ok";
      row: Template;
      draft: TemplateDraft;
      library: LibraryFiles;
    }
  | NotFound
  | Unsupported;

async function lockDraft(
  tx: DbOrTx,
  organizationId: string,
  id: string,
  turnId: string
): Promise<LockedDraft> {
  const row = await lockTemplate(tx, organizationId, id);
  if (!row) {
    return { kind: "not_found" };
  }
  if (skipsEngine(row)) {
    return { kind: "unsupported" };
  }
  const draft = await findOpenDraft(tx, organizationId, row.id, turnId);
  if (!draft) {
    return { kind: "not_found" };
  }
  const library = await loadLibraryFiles(tx, organizationId);
  return { kind: "ok", row, draft, library };
}

function isNotIdle(draft: TemplateDraft, idleBefore: Date | undefined) {
  return idleBefore !== undefined && draft.updatedAt >= idleBefore;
}

function stagedOf(organizationId: string, draftId: string) {
  return and(
    eq(templateOp.organizationId, organizationId),
    eq(templateOp.draftId, draftId),
    eq(templateOp.status, "staged")
  );
}

/**
 * Keep found the template's entry where the draft started, but the draft's
 * entry no longer parses against the current library (a library file broke
 * it). Not the same shape as `LoadedTemplate`'s `unparseable`.
 */
export type KeepUnparseable = { kind: "unparseable"; message: string };

export type KeepDraftResult =
  | {
      kind: "ok";
      turnId: string;
      bundleHash: string;
      keptSeqs: number[];
      opCount: number;
      template: Template;
    }
  | NotFound
  | Unsupported
  | OpsConflict
  | OpsInvalid
  | NotIdle
  | KeepUnparseable;

/**
 * Save the draft's entry to the template and mark its staged changes kept.
 * Refused as a `bundleHash` conflict when the draft's base entry is no longer
 * the template's source (`currentBundleHash` is the template's hash, or null
 * when it doesn't parse), as `invalid` when it has no staged change left (all
 * undone), and as `unparseable` when the draft's entry no longer parses
 * against the current library. Entries are compared, not stored hashes, so a
 * library write alone never makes a draft unkeepable. v1 keeps the whole
 * draft: `through` is reserved and refused. With `idleBefore`, a draft
 * updated at or after it is `not_idle`, checked under the template lock.
 */
export function keepDraft(
  ctx: StoreContext,
  input: { id: string; turnId: string; through?: number; idleBefore?: Date }
): Promise<KeepDraftResult> {
  if (input.through !== undefined) {
    return Promise.resolve({
      kind: "invalid",
      message: "through is not supported yet; keep keeps the whole draft",
      opIndex: null,
    });
  }
  return inTransaction(ctx.db, async (tx) => {
    const org = ctx.organizationId;
    const locked = await lockDraft(tx, org, input.id, input.turnId);
    if (locked.kind !== "ok") {
      return locked;
    }
    const { row, draft, library } = locked;
    if (isNotIdle(draft, input.idleBefore)) {
      return { kind: "not_idle" };
    }
    // Every change undone: keeping would compile, rewrite identical source
    // and audit a change that never happened.
    if ((await lastStagedSeq(tx, org, draft.id)) === null) {
      return {
        kind: "invalid",
        message: "draft has no staged changes; discard it instead",
        opIndex: null,
      };
    }
    // The template's own parse only feeds `currentBundleHash`.
    const current = templateHash(row, library);
    if (draft.baseEntry !== (row.source as string)) {
      return {
        kind: "conflict",
        reason: "bundleHash",
        opIndex: null,
        currentBundleHash: current,
      };
    }
    // The entry didn't move and parsed when it was written, so only the
    // library can break it now.
    const draftHash = tryBundleHash(
      moduleSetOf(entryPathFor(row), library, draft.entry)
    );
    if (!draftHash.ok) {
      return { kind: "unparseable", message: draftHash.message };
    }
    const saved = await saveTemplateSource(storeCtxIn(ctx, tx), {
      id: row.id,
      source: draft.entry,
      ifMatch: sourceHash(row.source as string),
    });
    if (saved.kind === "not_found") {
      return saved;
    }
    if (saved.kind === "conflict") {
      return {
        kind: "conflict",
        reason: "bundleHash",
        opIndex: null,
        // As in a commit: unreachable under the lock, and the hash is unknown.
        currentBundleHash: null,
      };
    }
    // biome-ignore lint/plugin: stagedOf() adds eq(templateOp.organizationId, org).
    const kept = await tx
      .update(templateOp)
      .set({ status: "kept" })
      .where(stagedOf(org, draft.id))
      .returning({ seq: templateOp.seq, ops: templateOp.ops });
    await tx
      .update(templateDraft)
      .set({ status: "kept", updatedAt: new Date() })
      .where(
        and(
          eq(templateDraft.id, draft.id),
          eq(templateDraft.organizationId, org)
        )
      );
    return {
      kind: "ok",
      turnId: draft.turnId,
      bundleHash: draftHash.hash,
      keptSeqs: kept.map((k) => k.seq).sort((a, b) => a - b),
      opCount: kept.reduce((n, k) => n + k.ops.length, 0),
      template: saved.template,
    };
  });
}

export type UndoDraftChangeResult =
  | { kind: "ok"; seq: number; bundleHash: string; lastSeq: number | null }
  | NotFound
  | Unsupported
  | OpsConflict
  | OpsInvalid
  | { kind: "not_last"; lastSeq: number | null };

/**
 * Undo the draft's most recent staged change by applying its stored inverse
 * (decision 3: last in, first out) against the draft's current hash. Any
 * other `seq` of the draft is `not_last`; a `seq` the draft doesn't hold is
 * `not_found`. Stored hashes are not compared: after a library write they
 * differ from the live ones while the inverse still applies. An undo that
 * leaves no staged change logs a warning (ids only) when the entry isn't the
 * draft's base entry, and still answers.
 */
export function undoDraftChange(
  ctx: StoreContext,
  input: { id: string; turnId: string; seq: number }
): Promise<UndoDraftChangeResult> {
  return inTransaction(ctx.db, async (tx) => {
    const org = ctx.organizationId;
    const locked = await lockDraft(tx, org, input.id, input.turnId);
    if (locked.kind !== "ok") {
      return locked;
    }
    const { row, draft, library } = locked;
    const [change] = await tx
      .select()
      .from(templateOp)
      .where(
        and(
          eq(templateOp.organizationId, org),
          eq(templateOp.draftId, draft.id),
          eq(templateOp.seq, input.seq)
        )
      )
      .limit(1);
    if (!change) {
      return { kind: "not_found" };
    }
    const lastSeq = await lastStagedSeq(tx, org, draft.id);
    if (change.status !== "staged" || change.seq !== lastSeq) {
      return { kind: "not_last", lastSeq };
    }
    const entryPath = entryPathFor(row);
    const draftSet = moduleSetOf(entryPath, library, draft.entry);
    const hash = tryBundleHash(draftSet);
    if (!hash.ok) {
      return { kind: "invalid", message: hash.message, opIndex: null };
    }
    let undone: ReturnType<typeof apply>;
    try {
      undone = apply(draftSet, change.inverse, {
        bundleHash: hash.hash,
        allowInternal: true,
      });
    } catch (err) {
      return applyFailure(err, hash.hash);
    }
    const newHash = tryBundleHash(undone.moduleSet);
    if (!newHash.ok) {
      return { kind: "invalid", message: newHash.message, opIndex: null };
    }
    const newEntry = undone.moduleSet.files[entryPath] as string;
    await tx
      .update(templateDraft)
      .set({
        entry: newEntry,
        bundleHash: newHash.hash,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(templateDraft.id, draft.id),
          eq(templateDraft.organizationId, org)
        )
      );
    await tx
      .update(templateOp)
      .set({ status: "undone" })
      .where(
        and(eq(templateOp.id, change.id), eq(templateOp.organizationId, org))
      );
    const remaining = await lastStagedSeq(tx, org, draft.id);
    if (remaining === null) {
      checkBackAtBase(ctx, draft, newEntry, change.seq);
    }
    return {
      kind: "ok",
      seq: change.seq,
      bundleHash: newHash.hash,
      lastSeq: remaining,
    };
  });
}

/**
 * With no staged change left, the entry must be the draft's base: it is
 * always the base plus the staged changes. Detection only (ids, never
 * source): keep refuses an all-undone draft, and the canvas treats an undo
 * 409 as a no-op, so refusing the undo would help nobody.
 */
function checkBackAtBase(
  ctx: StoreContext,
  draft: TemplateDraft,
  entry: string,
  seq: number
): void {
  if (entry === draft.baseEntry) {
    return;
  }
  ctx.log?.warn(
    "template-store: an undo left no staged change but the entry is not the draft's base",
    {
      organizationId: draft.organizationId,
      templateId: draft.templateId,
      draftId: draft.id,
      turnId: draft.turnId,
      seq,
    }
  );
}

async function lastStagedSeq(
  tx: DbOrTx,
  organizationId: string,
  draftId: string
): Promise<number | null> {
  const [row] = await tx
    .select({ seq: templateOp.seq })
    .from(templateOp)
    .where(stagedOf(organizationId, draftId))
    .orderBy(desc(templateOp.seq))
    .limit(1);
  return row?.seq ?? null;
}

export type DiscardDraftResult =
  | { kind: "ok"; turnId: string }
  | NotFound
  | Unsupported
  | NotIdle;

/**
 * Drop an open draft; its staged changes become `discarded`. Always allowed,
 * except that with `idleBefore` a draft updated at or after it is `not_idle`.
 */
export function discardDraft(
  ctx: StoreContext,
  input: { id: string; turnId: string; idleBefore?: Date }
): Promise<DiscardDraftResult> {
  return inTransaction(ctx.db, async (tx) => {
    const org = ctx.organizationId;
    const row = await lockTemplate(tx, org, input.id);
    if (!row) {
      return { kind: "not_found" };
    }
    if (skipsEngine(row)) {
      return { kind: "unsupported" };
    }
    const draft = await findOpenDraft(tx, org, row.id, input.turnId);
    if (!draft) {
      return { kind: "not_found" };
    }
    if (isNotIdle(draft, input.idleBefore)) {
      return { kind: "not_idle" };
    }
    // biome-ignore lint/plugin: stagedOf() adds eq(templateOp.organizationId, org).
    await tx
      .update(templateOp)
      .set({ status: "discarded" })
      .where(stagedOf(org, draft.id));
    await tx
      .update(templateDraft)
      .set({ status: "discarded", updatedAt: new Date() })
      .where(
        and(
          eq(templateDraft.id, draft.id),
          eq(templateDraft.organizationId, org)
        )
      );
    return { kind: "ok", turnId: draft.turnId };
  });
}

// ── reads ───────────────────────────────────────────────────────────────

function isReplaceSource(
  op: unknown
): op is { op: "replaceSource"; path: string; text: string } {
  return (
    typeof op === "object" &&
    op !== null &&
    (op as { op?: unknown }).op === "replaceSource" &&
    typeof (op as { text?: unknown }).text === "string"
  );
}

/** Ops as listed: a `replaceSource` shows its path and size, never its text. */
export function projectOps(ops: readonly unknown[]): unknown[] {
  return ops.map((op) =>
    isReplaceSource(op)
      ? ({
          op: "replaceSource",
          path: op.path,
          chars: op.text.length,
        } satisfies ReplaceSourceSummary)
      : op
  );
}

export type ListedOp = {
  seq: number;
  status: string;
  source: string;
  client: string | null;
  turnId: string | null;
  userId: string | null;
  apiKeyId: string | null;
  ops: unknown[];
  baseBundleHash: string;
  resultBundleHash: string;
  createdAt: Date;
};

export type ListTemplateOpsResult =
  | {
      kind: "ok";
      ops: ListedOp[];
      lastSeq: number;
      /** Null when the template doesn't parse. */
      currentBundleHash: string | null;
      drafts: Array<{
        turnId: string;
        status: string;
        bundleHash: string;
        updatedAt: Date;
      }>;
    }
  | NotFound
  | Unsupported;

// A function, not a const: reading a column at import time breaks every
// test that mocks @wraps/db without these tables.
function listedOpColumns() {
  return {
    seq: templateOp.seq,
    status: templateOp.status,
    source: templateOp.source,
    client: templateOp.client,
    turnId: templateOp.turnId,
    userId: templateOp.userId,
    apiKeyId: templateOp.apiKeyId,
    ops: templateOp.ops,
    baseBundleHash: templateOp.baseBundleHash,
    resultBundleHash: templateOp.resultBundleHash,
    createdAt: templateOp.createdAt,
  };
}

/**
 * The op log after `after`, oldest first, without `inverse`. Keep, undo and
 * discard change a row's `status` without a new `seq`, so the result also
 * lists the template's drafts (most recently updated first) for a poller.
 */
export async function listTemplateOps(
  ctx: StoreContext,
  input: { id: string; after?: number; limit?: number }
): Promise<ListTemplateOpsResult> {
  const org = ctx.organizationId;
  const row = await findOrgTemplate(ctx.db, org, input.id);
  if (!row) {
    return { kind: "not_found" };
  }
  if (skipsEngine(row)) {
    return { kind: "unsupported" };
  }
  const limit = Math.min(Math.max(input.limit ?? 100, 1), MAX_OPS_PAGE);
  const scope = and(
    eq(templateOp.organizationId, org),
    eq(templateOp.templateId, row.id)
  );
  // Sequential: ctx.db may be a transaction, which takes one query at a time.
  // biome-ignore lint/plugin: `scope`, built above, has eq(templateOp.organizationId, org).
  const rows = await ctx.db
    .select(listedOpColumns())
    .from(templateOp)
    .where(and(scope, gt(templateOp.seq, input.after ?? 0)))
    .orderBy(asc(templateOp.seq))
    .limit(limit);
  // biome-ignore lint/plugin: `scope`, built above, has eq(templateOp.organizationId, org).
  const [last] = await ctx.db
    .select({
      seq: sqlExpr<number>`coalesce(max(${templateOp.seq}), 0)`.mapWith(Number),
    })
    .from(templateOp)
    .where(scope);
  const drafts = await ctx.db
    .select({
      turnId: templateDraft.turnId,
      status: templateDraft.status,
      bundleHash: templateDraft.bundleHash,
      updatedAt: templateDraft.updatedAt,
    })
    .from(templateDraft)
    .where(
      and(
        eq(templateDraft.organizationId, org),
        eq(templateDraft.templateId, row.id)
      )
    )
    .orderBy(desc(templateDraft.updatedAt))
    .limit(OPS_PAGE_DRAFTS);
  const library = await loadLibraryFiles(ctx.db, org);
  return {
    kind: "ok",
    ops: rows.map((r) => ({ ...r, ops: projectOps(r.ops) })),
    lastSeq: last?.seq ?? 0,
    currentBundleHash: templateHash(row, library),
    drafts,
  };
}

export type TemplateOpsHeadResult =
  | {
      kind: "ok";
      lastSeq: number;
      /** Null when the template doesn't parse. */
      currentBundleHash: string | null;
      /** The template row's `updatedAt`: moves on a save even while the hash stays null. */
      updatedAt: Date;
      /** Newest `updatedAt` across all of the template's drafts, null with none. */
      draftsUpdatedAt: Date | null;
      /** Open drafts only. */
      drafts: Array<{ turnId: string; status: string; updatedAt: Date }>;
    }
  | NotFound
  | Unsupported;

/**
 * What a poller compares to know whether anything changed, without the op
 * rows `listTemplateOps` loads: the newest `seq`, the computed bundleHash,
 * the template's `updatedAt`, and the open drafts. Keep, undo and discard
 * each set the draft's `updatedAt`, so `draftsUpdatedAt` moves for them even
 * though `lastSeq` does not.
 */
export async function templateOpsHead(
  ctx: StoreContext,
  id: string
): Promise<TemplateOpsHeadResult> {
  const org = ctx.organizationId;
  // Only what `skipsEngine`, `entryPathFor` and the bundleHash need.
  const [row] = await ctx.db
    .select({
      id: template.id,
      slug: template.slug,
      cliProjectPath: template.cliProjectPath,
      source: template.source,
      channel: template.channel,
      sourceFormat: template.sourceFormat,
      updatedAt: template.updatedAt,
    })
    .from(template)
    .where(and(eq(template.id, id), eq(template.organizationId, org)))
    .limit(1);
  if (!row) {
    return { kind: "not_found" };
  }
  if (skipsEngine(row)) {
    return { kind: "unsupported" };
  }
  const [last] = await ctx.db
    .select({
      seq: sqlExpr<number>`coalesce(max(${templateOp.seq}), 0)`.mapWith(Number),
    })
    .from(templateOp)
    .where(
      and(eq(templateOp.organizationId, org), eq(templateOp.templateId, row.id))
    );
  // One read for both: the window max covers every draft before LIMIT, and
  // open drafts (at most MAX_OPEN_DRAFTS) sort first so none is cut off.
  const draftRows = await ctx.db
    .select({
      turnId: templateDraft.turnId,
      status: templateDraft.status,
      updatedAt: templateDraft.updatedAt,
      newest: sqlExpr<Date>`max(${templateDraft.updatedAt}) over ()`.mapWith(
        templateDraft.updatedAt
      ),
    })
    .from(templateDraft)
    .where(
      and(
        eq(templateDraft.organizationId, org),
        eq(templateDraft.templateId, row.id)
      )
    )
    .orderBy(
      sqlExpr`(${templateDraft.status} = 'open') desc`,
      desc(templateDraft.updatedAt)
    )
    .limit(OPS_PAGE_DRAFTS);
  const library = await loadLibraryFiles(ctx.db, org);
  return {
    kind: "ok",
    lastSeq: last?.seq ?? 0,
    currentBundleHash: templateHash(row, library),
    updatedAt: row.updatedAt,
    draftsUpdatedAt: draftRows[0]?.newest ?? null,
    drafts: draftRows
      .filter((d) => d.status === "open")
      .map(({ turnId, status, updatedAt }) => ({ turnId, status, updatedAt })),
  };
}

export type OpenDraft = {
  turnId: string;
  source: string;
  client: string | null;
  baseBundleHash: string;
  bundleHash: string;
  /** The draft's base entry is no longer the template's source, or the template doesn't parse. */
  stale: boolean;
  createdAt: Date;
  updatedAt: Date;
  changes: Array<{
    seq: number;
    status: string;
    source: string;
    client: string | null;
    ops: unknown[];
    createdAt: Date;
  }>;
  /** base entry → current entry; null when the base doesn't parse. */
  diffs: FileDiff[] | null;
};

export type ListOpenDraftsResult =
  | { kind: "ok"; drafts: OpenDraft[] }
  | NotFound
  | Unsupported;

/** The template's open drafts with their changes and the diff each would keep. */
export async function listOpenDrafts(
  ctx: StoreContext,
  input: { id: string }
): Promise<ListOpenDraftsResult> {
  const org = ctx.organizationId;
  const row = await findOrgTemplate(ctx.db, org, input.id);
  if (!row) {
    return { kind: "not_found" };
  }
  if (skipsEngine(row)) {
    return { kind: "unsupported" };
  }
  const drafts = await ctx.db
    .select()
    .from(templateDraft)
    .where(
      and(
        eq(templateDraft.organizationId, org),
        eq(templateDraft.templateId, row.id),
        eq(templateDraft.status, "open")
      )
    )
    .orderBy(asc(templateDraft.createdAt));
  const library = await loadLibraryFiles(ctx.db, org);
  const draftIds = drafts.map((d) => d.id);
  const changes =
    draftIds.length === 0
      ? []
      : await ctx.db
          .select({
            draftId: templateOp.draftId,
            seq: templateOp.seq,
            status: templateOp.status,
            source: templateOp.source,
            client: templateOp.client,
            ops: templateOp.ops,
            createdAt: templateOp.createdAt,
          })
          .from(templateOp)
          .where(
            and(
              eq(templateOp.organizationId, org),
              inArray(templateOp.draftId, draftIds)
            )
          )
          .orderBy(asc(templateOp.seq));
  const current = templateHash(row, library);
  const entryPath = entryPathFor(row);
  return {
    kind: "ok",
    drafts: drafts.map((d) => ({
      turnId: d.turnId,
      source: d.source,
      client: d.client,
      baseBundleHash: d.baseBundleHash,
      bundleHash: d.bundleHash,
      stale: current === null || d.baseEntry !== (row.source as string),
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
      changes: changes
        .filter((c) => c.draftId === d.id)
        .map(({ draftId: _draftId, ...c }) => ({
          ...c,
          ops: projectOps(c.ops),
        })),
      diffs: draftDiff(entryPath, library, d),
    })),
  };
}

/** The engine exports no diff helper, so diff with a replaceSource apply. */
function draftDiff(
  entryPath: string,
  library: LibraryFiles,
  draft: TemplateDraft
): FileDiff[] | null {
  const baseSet = moduleSetOf(entryPath, library, draft.baseEntry);
  try {
    return apply(
      baseSet,
      [{ op: "replaceSource", path: entryPath, text: draft.entry }],
      { bundleHash: bundleHash(baseSet) }
    ).diffs;
  } catch (err) {
    if (
      err instanceof TemplateParseError ||
      err instanceof OpError ||
      err instanceof StaleOpError
    ) {
      return null;
    }
    throw err;
  }
}
