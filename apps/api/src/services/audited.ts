import { auditLog, db, user } from "@wraps/db";
import { eq } from "drizzle-orm";

/** The person behind the request. Mutations are audited against this. */
export type AuditActor = {
  /** For an API key, its creator (null once gone). */
  userId: string | null;
  ipAddress: string | null;
  userAgent: string | null;
};

export type AuditEntry = {
  action: string;
  resource: string;
  resourceId: string | null;
  metadata: Record<string, unknown>;
};

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function actorEmail(userId: string | null): Promise<string | null> {
  if (!userId) {
    return null;
  }
  const [row] = await db
    .select({ email: user.email })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  return row?.email ?? null;
}

/**
 * Runs `fn` and the audit-log insert in one transaction, the same as the
 * dashboard's `ctx.audited`. A failed mutation leaves no audit row. When
 * `fields` returns null, because `fn` changed nothing, no audit row is written
 * and the transaction still commits.
 */
export async function audited<T>(
  organizationId: string,
  actor: AuditActor,
  fn: (tx: DbTransaction) => Promise<T>,
  fields: (result: T) => AuditEntry | null
): Promise<T> {
  const email = await actorEmail(actor.userId);
  return db.transaction(async (tx) => {
    const result = await fn(tx);
    const entry = fields(result);
    if (entry) {
      await tx.insert(auditLog).values({
        organizationId,
        userId: actor.userId,
        actorEmail: email,
        action: entry.action,
        resource: entry.resource,
        resourceId: entry.resourceId,
        metadata: entry.metadata,
        ipAddress: actor.ipAddress,
        userAgent: actor.userAgent,
      });
    }
    return result;
  });
}
