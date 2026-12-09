/**
 * Reaps abandoned dashboard canvas drafts. The canvas keeps its draft after a
 * few seconds idle, on tab hide, on view switch and on pagehide; when none of
 * those land (a crash, a lost keepalive) the draft stays open and counts
 * against the template's open-draft cap. After an hour idle the reaper does
 * what the auto-keep would have done: keep the draft if it can be kept, else
 * discard it. MCP and API-key drafts are never touched: an agent may stage
 * one on purpose.
 */
import { captureException } from "@sentry/aws-serverless";
import { and, db, eq, member, template, templateDraft } from "@wraps/db";
import { discardDraft } from "@wraps/template-store";
import { asc, isNotNull, isNull, lt } from "drizzle-orm";
import { log } from "../lib/logger";
import { roleAllows } from "../lib/require-permission";
import { templateStoreContext } from "../lib/template-compiler";
import { keepDraftWithAudit } from "./template-ops";

/** A canvas draft idle this long is kept or discarded. */
export const IDLE_WINDOW_MS = 60 * 60 * 1000;

/** At most this many drafts per run. */
export const MAX_DRAFTS_PER_RUN = 50;

export type IdleDraft = {
  organizationId: string;
  templateId: string;
  turnId: string;
  createdBy: string | null;
};

export type ReapOutcome = "kept" | "discarded" | "skipped" | "left" | "failed";

export type ReapCounts = {
  kept: number;
  discarded: number;
  skipped: number;
  failed: number;
};

/**
 * Open dashboard canvas drafts last updated before `idleBefore`, oldest
 * first, on templates the ops path can edit.
 *
 * This is the one cross-org read: it finds candidates across every org, and
 * each later query (the member check, the keep, the discard) is scoped by the
 * row's own `organizationId`.
 *
 * `client = 'canvas'` is what excludes MCP clients on a login session; it is
 * caller-supplied, which is fine for a selector (a caller can only put its
 * own org's drafts in scope).
 */
function findIdleCanvasDrafts(
  idleBefore: Date,
  limit: number
): Promise<IdleDraft[]> {
  return db
    .select({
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
        isNotNull(template.source)
      )
    )
    .orderBy(asc(templateDraft.updatedAt))
    .limit(limit);
}

/** True when the draft's creator is still a member who may write templates. */
async function creatorMayKeep(row: IdleDraft): Promise<boolean> {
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

async function discard(row: IdleDraft, idleBefore: Date): Promise<ReapOutcome> {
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

async function reapOnce(
  row: IdleDraft,
  idleBefore: Date
): Promise<ReapOutcome> {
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
      return "left";
    default:
      return kept satisfies never;
  }
}

/**
 * Keep one idle draft as its creator, or discard it when it can't be kept
 * (the template moved on, nothing left to keep, or the creator is gone or
 * may no longer write templates). Both store calls re-check `idleBefore`
 * under the template lock, so a draft edited since it was selected is
 * skipped. A thrown error leaves the draft for the next run.
 */
export async function reapDraft(
  row: IdleDraft,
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
 * `now - IDLE_WINDOW_MS`, one at a time. Takes no new draft once `Date.now()`
 * passes `deadline`.
 */
export async function reapIdleCanvasDrafts(opts: {
  now: Date;
  deadline: number;
}): Promise<ReapCounts> {
  const idleBefore = new Date(opts.now.getTime() - IDLE_WINDOW_MS);
  const rows = await findIdleCanvasDrafts(idleBefore, MAX_DRAFTS_PER_RUN);
  const counts: ReapCounts = { kept: 0, discarded: 0, skipped: 0, failed: 0 };
  for (const row of rows) {
    if (Date.now() >= opts.deadline) {
      break;
    }
    const outcome = await reapDraft(row, idleBefore);
    if (outcome !== "left") {
      counts[outcome] += 1;
    }
  }
  return counts;
}
