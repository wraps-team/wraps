/**
 * Reaps abandoned dashboard canvas drafts. The canvas keeps its draft after a
 * few seconds idle, on tab hide, on view switch and on pagehide; when none of
 * those land (a crash, a lost keepalive) the draft stays open and counts
 * against the template's open-draft cap. After an hour idle the reaper does
 * what the auto-keep would have done: keep the draft if it can be kept, else
 * discard it. A draft that a broken library file leaves unparseable is left
 * open: a later run keeps it once the file is fixed. MCP and API-key drafts
 * are never touched: an agent may stage one on purpose.
 */
import { captureException } from "@sentry/aws-serverless";
import { and, db, eq, member, template, templateDraft } from "@wraps/db";
import { discardDraft } from "@wraps/template-store";
import { asc, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { log } from "../lib/logger";
import { roleAllows } from "../lib/require-permission";
import { templateStoreContext } from "../lib/template-compiler";
import { keepDraftWithAudit } from "./template-ops";

/** A canvas draft idle this long is kept or discarded. */
export const IDLE_WINDOW_MS = 60 * 60 * 1000;

/** At most this many drafts per run. */
export const MAX_DRAFTS_PER_RUN = 50;

/** What reaping one draft needs. */
export type DraftRef = {
  organizationId: string;
  templateId: string;
  turnId: string;
  createdBy: string | null;
};

/** Where the next page starts: after this `(updated_at, id)`. */
export type IdleCursor = {
  /** `updated_at` as Postgres text: full microsecond precision, unlike a JS `Date`. */
  updatedAt: string;
  id: string;
};

export type IdleDraft = DraftRef & IdleCursor;

export type ReapOutcome = "kept" | "discarded" | "skipped" | "left" | "failed";

export type ReapCounts = {
  kept: number;
  discarded: number;
  skipped: number;
  /** Left open on purpose: unparseable against the library, or unsupported. */
  left: number;
  failed: number;
};

/**
 * Open dashboard canvas drafts last updated before `idleBefore`, oldest
 * first by `(updated_at, id)`, on templates the ops path can edit. With
 * `after`, only rows past that cursor (keyset paging: drafts the reaper
 * leaves open stay in the result, so an offset-free cursor is what moves
 * past them). The cursor is compared as `timestamptz` in SQL because a
 * draft's `updated_at` has microseconds and a JS `Date` would truncate it.
 *
 * This is the one cross-org read: it finds candidates across every org, and
 * each later query (the member check, the keep, the discard) is scoped by the
 * row's own `organizationId`.
 *
 * `client = 'canvas'` is what excludes MCP clients on a login session; it is
 * caller-supplied, which is fine for a selector (a caller can only put its
 * own org's drafts in scope).
 */
export function findIdleCanvasDrafts(
  idleBefore: Date,
  limit: number,
  after?: IdleCursor
): Promise<IdleDraft[]> {
  // biome-ignore lint/plugin: a job for all organizations; each draft it finds is then handled with the row's own organizationId.
  return db
    .select({
      id: templateDraft.id,
      updatedAt: sql<string>`${templateDraft.updatedAt}::text`,
      organizationId: templateDraft.organizationId,
      templateId: templateDraft.templateId,
      turnId: templateDraft.turnId,
      createdBy: templateDraft.createdBy,
    })
    .from(templateDraft)
    .innerJoin(
      template,
      and(
        eq(template.id, templateDraft.templateId),
        eq(template.organizationId, templateDraft.organizationId)
      )
    )
    .where(
      and(
        eq(templateDraft.status, "open"),
        eq(templateDraft.source, "dashboard"),
        isNull(templateDraft.apiKeyId),
        eq(templateDraft.client, "canvas"),
        lt(templateDraft.updatedAt, idleBefore),
        eq(template.channel, "email"),
        eq(template.sourceFormat, "react-email"),
        isNotNull(template.source),
        after === undefined
          ? undefined
          : sql`(${templateDraft.updatedAt}, ${templateDraft.id}) > (${after.updatedAt}::timestamptz, ${after.id})`
      )
    )
    .orderBy(asc(templateDraft.updatedAt), asc(templateDraft.id))
    .limit(limit);
}

/** True when the draft's creator is still a member who may write templates. */
async function creatorMayKeep(row: DraftRef): Promise<boolean> {
  if (row.createdBy === null) {
    return false;
  }
  const [m] = await db
    .select({ role: member.role })
    .from(member)
    .where(
      and(
        eq(member.userId, row.createdBy),
        eq(member.organizationId, row.organizationId)
      )
    )
    .limit(1);
  return m !== undefined && roleAllows(m.role, "templates", ["write"]);
}

async function discard(row: DraftRef, idleBefore: Date): Promise<ReapOutcome> {
  const r = await discardDraft(
    templateStoreContext(
      {
        organizationId: row.organizationId,
        userId: row.createdBy,
        apiKeyId: null,
      },
      "dashboard"
    ),
    { id: row.templateId, turnId: row.turnId, idleBefore }
  );
  switch (r.kind) {
    case "ok":
      return "discarded";
    case "not_found":
    case "not_idle":
      return "skipped";
    case "unsupported":
      return "left";
    default:
      return r satisfies never;
  }
}

async function reapOnce(row: DraftRef, idleBefore: Date): Promise<ReapOutcome> {
  if (!(await creatorMayKeep(row))) {
    return discard(row, idleBefore);
  }
  const kept = await keepDraftWithAudit(
    {
      auth: {
        organizationId: row.organizationId,
        userId: row.createdBy,
        apiKeyId: null,
      },
      ipAddress: null,
      userAgent: null,
    },
    { id: row.templateId, turnId: row.turnId, idleBefore, via: "reaper" }
  );
  switch (kept.kind) {
    case "ok":
      return "kept";
    case "conflict":
    case "invalid":
      return discard(row, idleBefore);
    case "not_found":
    case "not_idle":
      return "skipped";
    case "unsupported":
    // A library file breaks the draft's entry: a later run keeps it once
    // the file is fixed.
    case "unparseable":
      return "left";
    default:
      return kept satisfies never;
  }
}

/**
 * Keep one idle draft as its creator, or discard it when it can't be kept
 * (the template moved on, nothing left to keep, or the creator is gone or
 * may no longer write templates). A draft whose entry no longer parses
 * against the library is left open. Both store calls re-check `idleBefore`
 * under the template lock, so a draft edited since it was selected is
 * skipped. A thrown error leaves the draft for the next run.
 */
export async function reapDraft(
  row: DraftRef,
  idleBefore: Date
): Promise<ReapOutcome> {
  try {
    return await reapOnce(row, idleBefore);
  } catch (err) {
    const ids = {
      organizationId: row.organizationId,
      templateId: row.templateId,
      turnId: row.turnId,
    };
    // The log sink gets ids and the error's class only: a failed query's
    // message carries its parameters, which include template source.
    log.warn("[canvas-draft-reaper] Draft reap failed", {
      ...ids,
      errorName: err instanceof Error ? err.name : typeof err,
    });
    captureException(err, { extra: ids });
    return "failed";
  }
}

/**
 * Reap up to `MAX_DRAFTS_PER_RUN` canvas drafts idle since before
 * `now - IDLE_WINDOW_MS`, one at a time, a page of `MAX_DRAFTS_PER_RUN` rows
 * at a time. Drafts left open (`left`) don't count toward the limit, so a
 * pile of them can't stall the drafts behind it; the run pages on until it
 * has handled the limit, a page comes back short, or `Date.now()` passes
 * `deadline`.
 */
export async function reapIdleCanvasDrafts(opts: {
  now: Date;
  deadline: number;
}): Promise<ReapCounts> {
  const idleBefore = new Date(opts.now.getTime() - IDLE_WINDOW_MS);
  const counts: ReapCounts = {
    kept: 0,
    discarded: 0,
    skipped: 0,
    left: 0,
    failed: 0,
  };
  let handled = 0;
  let after: IdleCursor | undefined;
  while (handled < MAX_DRAFTS_PER_RUN && Date.now() < opts.deadline) {
    const rows = await findIdleCanvasDrafts(
      idleBefore,
      MAX_DRAFTS_PER_RUN,
      after
    );
    for (const row of rows) {
      if (handled >= MAX_DRAFTS_PER_RUN || Date.now() >= opts.deadline) {
        return counts;
      }
      const outcome = await reapDraft(row, idleBefore);
      counts[outcome] += 1;
      if (outcome !== "left") {
        handled += 1;
      }
      after = { updatedAt: row.updatedAt, id: row.id };
    }
    if (rows.length < MAX_DRAFTS_PER_RUN) {
      break;
    }
  }
  return counts;
}
