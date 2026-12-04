/**
 * The step-up attempt lock and audit rows, against the real test database.
 */

import { auditLog, db } from "@wraps/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  beginStepUpAttempt,
  clearStepUpAttempts,
  STEP_UP_ATTEMPT_WINDOW_MS,
} from "../step-up/attempts";
import { writeStepUpAudit } from "../step-up/audit";
import { fixtures } from "./step-up-fixtures";

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));

const f = fixtures("step-up-attempts-test");

beforeAll(() => f.cleanup());
afterAll(() => f.cleanup());

async function attempts(userId: string, times: number, now?: Date) {
  const results: boolean[] = [];
  for (let i = 0; i < times; i++) {
    results.push((await beginStepUpAttempt(userId, now)).locked);
  }
  return results;
}

describe("step-up attempt lock", () => {
  it("allows five attempts and locks the sixth", async () => {
    const userId = await f.createUser();

    expect(await attempts(userId, 6)).toEqual([
      false,
      false,
      false,
      false,
      false,
      true,
    ]);
    // A locked attempt leaves no row behind, so it stays locked, not worse.
    expect(await attempts(userId, 2)).toEqual([true, true]);
  });

  it("lets at most five of twenty concurrent attempts through", async () => {
    const userId = await f.createUser();

    const results = await Promise.all(
      Array.from({ length: 20 }, () => beginStepUpAttempt(userId))
    );

    const allowed = results.filter((r) => !r.locked).length;
    expect(allowed).toBeLessThanOrEqual(5);
    // Locked attempts leave no row, so a burst can lock itself out entirely;
    // what holds is that the window never admits more than five in total.
    const after = await attempts(userId, 10);
    expect(allowed + after.filter((locked) => !locked).length).toBe(5);
  });

  it("unlocks once the attempts are older than the window", async () => {
    const userId = await f.createUser();
    await attempts(userId, 5);
    expect((await beginStepUpAttempt(userId)).locked).toBe(true);

    const later = new Date(Date.now() + STEP_UP_ATTEMPT_WINDOW_MS + 1000);
    expect((await beginStepUpAttempt(userId, later)).locked).toBe(false);
  });

  it("starts over after a success clears the attempts", async () => {
    const userId = await f.createUser();
    await attempts(userId, 5);

    await clearStepUpAttempts(userId);

    expect(await attempts(userId, 5)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it("counts each user separately", async () => {
    const a = await f.createUser();
    const b = await f.createUser();
    await attempts(a, 6);

    expect((await beginStepUpAttempt(b)).locked).toBe(false);
  });
});

describe("step-up audit rows", () => {
  async function rowsFor(sessionId: string) {
    return db
      .select()
      .from(auditLog)
      .where(eq(auditLog.resourceId, sessionId));
  }

  it("writes the row to the active org the user belongs to", async () => {
    const userId = await f.createUser();
    const orgId = await f.createOrg();
    await f.addMember(orgId, userId);
    const sessionId = f.id("session");

    await writeStepUpAudit({
      action: "auth.step_up.failed",
      method: "redirect",
      reason: "different_account",
      userId,
      actorEmail: "someone@example.com",
      organizationId: orgId,
      sessionId,
      ipAddress: "203.0.113.7",
      userAgent: "test-agent",
    });

    const rows = await rowsFor(sessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      organizationId: orgId,
      userId,
      actorEmail: "someone@example.com",
      action: "auth.step_up.failed",
      resource: "session",
      resourceId: sessionId,
      metadata: { method: "redirect", reason: "different_account" },
      ipAddress: "203.0.113.7",
      userAgent: "test-agent",
    });
  });

  it("writes no reason key when there is none", async () => {
    const userId = await f.createUser();
    const orgId = await f.createOrg();
    await f.addMember(orgId, userId);
    const sessionId = f.id("session");

    await writeStepUpAudit({
      action: "auth.step_up.verified",
      method: "password",
      userId,
      actorEmail: null,
      organizationId: orgId,
      sessionId,
    });

    const [row] = await rowsFor(sessionId);
    expect(row?.metadata).toEqual({ method: "password" });
  });

  it("writes nothing when the user is no longer a member of the active org", async () => {
    const userId = await f.createUser();
    const orgId = await f.createOrg();
    await f.addMember(orgId, userId);
    await f.removeMember(orgId, userId);
    const sessionId = f.id("session");

    await writeStepUpAudit({
      action: "auth.step_up.verified",
      method: "password",
      userId,
      actorEmail: null,
      organizationId: orgId,
      sessionId,
    });

    expect(await rowsFor(sessionId)).toHaveLength(0);
  });

  it("writes nothing when the session has no active org", async () => {
    const userId = await f.createUser();
    const sessionId = f.id("session");

    await writeStepUpAudit({
      action: "auth.step_up.locked",
      method: "password",
      userId,
      actorEmail: null,
      organizationId: null,
      sessionId,
    });

    expect(await rowsFor(sessionId)).toHaveLength(0);
  });

  it("swallows a failed insert", async () => {
    const userId = await f.createUser();
    const orgId = await f.createOrg();
    await f.addMember(orgId, userId);
    const insert = vi.spyOn(db, "insert").mockImplementationOnce(() => {
      throw new Error("audit_log unavailable");
    });

    await expect(
      writeStepUpAudit({
        action: "auth.step_up.verified",
        method: "password",
        userId,
        actorEmail: null,
        organizationId: orgId,
        sessionId: f.id("session"),
      })
    ).resolves.toBeUndefined();
    expect(insert).toHaveBeenCalledTimes(1);
    insert.mockRestore();
  });
});
