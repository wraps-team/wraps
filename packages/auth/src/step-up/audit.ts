/**
 * Audit rows for step-up attempts. `audit_log.organization_id` is NOT NULL,
 * so a row goes to the session's active org, and only while the user is still
 * a member of it; otherwise nothing is written. Never throws: a failed audit
 * must not change the outcome of a re-verify.
 */
import { captureException } from "@sentry/nextjs";
import { and, auditLog, db, eq, member } from "@wraps/db";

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
    await db.insert(auditLog).values({
      organizationId,
      userId: entry.userId,
      actorEmail: entry.actorEmail,
      action: entry.action,
      resource: "session",
      resourceId: entry.sessionId,
      metadata: entry.reason
        ? { method: entry.method, reason: entry.reason }
        : { method: entry.method },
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
