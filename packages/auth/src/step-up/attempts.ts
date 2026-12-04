/**
 * Step-up attempt lock. Every password or passkey re-verify inserts one
 * `verification` row `step-up-attempt:<userId>` before any credential is
 * checked, then counts the live rows. More than five in 15 minutes locks the
 * user out of step-up; a success deletes them all.
 *
 * Plain autocommit statements, never a transaction: the limit holds under
 * concurrency only because each insert commits before its own count runs, so
 * the n-th committed attempt always sees at least n rows.
 */
import { randomUUID } from "node:crypto";
import { and, db, eq, verification } from "@wraps/db";
import { count, gt, lte } from "drizzle-orm";

export const MAX_STEP_UP_ATTEMPTS = 5;
export const STEP_UP_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;

function identifierFor(userId: string): string {
  return `step-up-attempt:${userId}`;
}

/**
 * Record an attempt. `locked: true` means the caller must refuse without
 * checking the credential; the row it inserted is already gone again.
 */
export async function beginStepUpAttempt(
  userId: string,
  now: Date = new Date()
): Promise<{ locked: boolean }> {
  const identifier = identifierFor(userId);
  const id = randomUUID();
  await db.insert(verification).values({
    id,
    identifier,
    value: "attempt",
    expiresAt: new Date(now.getTime() + STEP_UP_ATTEMPT_WINDOW_MS),
    createdAt: now,
    updatedAt: now,
  });
  const [live] = await db
    .select({ n: count() })
    .from(verification)
    .where(
      and(
        eq(verification.identifier, identifier),
        gt(verification.expiresAt, now)
      )
    );
  if ((live?.n ?? 0) > MAX_STEP_UP_ATTEMPTS) {
    await db.delete(verification).where(eq(verification.id, id));
    return { locked: true };
  }
  // Expired rows no longer count; drop them so they don't pile up.
  await db
    .delete(verification)
    .where(
      and(
        eq(verification.identifier, identifier),
        lte(verification.expiresAt, now)
      )
    );
  return { locked: false };
}

/** A successful step-up resets the count. */
export async function clearStepUpAttempts(userId: string): Promise<void> {
  await db
    .delete(verification)
    .where(eq(verification.identifier, identifierFor(userId)));
}
