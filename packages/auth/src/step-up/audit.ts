/**
 * Audit rows for step-up attempts. `audit_log.organization_id` is NOT NULL,
 * so a row goes to the session's active org, and only while the user is still
 * a member of it; otherwise nothing is written. Never throws: a failed audit
 * must not change the outcome of a re-verify.
 */
import { randomUUID } from "node:crypto";
import { captureException } from "@sentry/nextjs";
import { and, auditLog, db, eq, member } from "@wraps/db";
import { sql } from "drizzle-orm";

export type StepUpAuditAction =
  | "auth.step_up.verified"
  | "auth.step_up.failed"
  | "auth.step_up.locked";

export type StepUpMethod = "password" | "passkey" | "redirect";

export type StepUpAuditEntry = {
  action: StepUpAuditAction;
  method: StepUpMethod;
  reason?: string;
  userId: string;
  actorEmail: string | null;
  organizationId: string | null | undefined;
  sessionId: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  /**
   * Write nothing if this org already has a row with this user and action
   * newer than this many ms. One statement, so only truly overlapping
   * requests can both write.
   */
  onceWithinMs?: number;
};

/** Whether `userId` is (still) a member of `organizationId`. */
export async function isMember(
  userId: string,
  organizationId: string | null | undefined
): Promise<boolean> {
  if (!organizationId) {
    return false;
  }
  const [row] = await db
    .select({ id: member.id })
    .from(member)
    .where(
      and(eq(member.userId, userId), eq(member.organizationId, organizationId))
    )
    .limit(1);
  return Boolean(row);
}

export async function writeStepUpAudit(entry: StepUpAuditEntry): Promise<void> {
  try {
    const { organizationId } = entry;
    if (!(organizationId && (await isMember(entry.userId, organizationId)))) {
      return;
    }
    const metadata: Record<string, string> = entry.reason
      ? { method: entry.method, reason: entry.reason }
      : { method: entry.method };
    if (entry.onceWithinMs !== undefined) {
      await insertUnlessRecent(organizationId, entry, metadata);
      return;
    }
    await db.insert(auditLog).values({
      organizationId,
      userId: entry.userId,
      actorEmail: entry.actorEmail,
      action: entry.action,
      resource: "session",
      resourceId: entry.sessionId,
      metadata,
      ipAddress: entry.ipAddress ?? null,
      userAgent: entry.userAgent ?? null,
    });
  } catch (error) {
    console.error("[auth] step-up audit failed:", error);
    captureException(
      error instanceof Error ? error : new Error(String(error)),
      {
        tags: { feature: "better-auth", operation: "step-up-audit" },
      }
    );
  }
}

/**
 * `INSERT ... SELECT ... WHERE NOT EXISTS` on (organization_id, user_id,
 * action, created_at): the lookup rides `audit_log_org_created_idx`.
 */
async function insertUnlessRecent(
  organizationId: string,
  entry: StepUpAuditEntry,
  metadata: Record<string, string>
): Promise<void> {
  const seconds = (entry.onceWithinMs ?? 0) / 1000;
  await db.execute(sql`
    insert into ${auditLog} (
      id, organization_id, user_id, actor_email, action, resource,
      resource_id, metadata, ip_address, user_agent
    )
    select ${randomUUID()}, ${organizationId}, ${entry.userId},
      ${entry.actorEmail}, ${entry.action}, 'session', ${entry.sessionId},
      ${JSON.stringify(metadata)}::jsonb, ${entry.ipAddress ?? null},
      ${entry.userAgent ?? null}
    where not exists (
      select 1 from ${auditLog}
      where ${auditLog.organizationId} = ${organizationId}
        and ${auditLog.userId} = ${entry.userId}
        and ${auditLog.action} = ${entry.action}
        and ${auditLog.createdAt} > now() - make_interval(secs => ${seconds})
    )
  `);
}
