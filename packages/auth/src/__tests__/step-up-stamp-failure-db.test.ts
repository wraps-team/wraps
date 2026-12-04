/**
 * A failure while stamping `verified_at` must never fail the sign-in
 * (packages/auth/CLAUDE.md rule 3): the session just starts stale, and the
 * failure is reported.
 */

import { db, user } from "@wraps/db";
import { like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { newestSession } from "./step-up-flows";

const captureException = vi.fn();
vi.mock("@sentry/nextjs", () => ({ captureException }));
vi.mock("@wraps/email", () => ({ getWrapsClient: vi.fn() }));
vi.mock("posthog-node", () => ({ PostHog: vi.fn() }));
vi.mock("../step-up/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../step-up/session")>()),
  markSessionVerified: vi
    .fn()
    .mockRejectedValue(new Error("connection terminated")),
}));

const PREFIX = "step-up-stamp-failure-test";
const email = `${PREFIX}-${Date.now()}@example.com`;
const password = "a-long-unbreached-test-passphrase-31f7";

describe("a failed verified_at stamp", () => {
  let auth: typeof import("../index").auth;

  beforeAll(async () => {
    ({ auth } = await import("../index"));
    await db.delete(user).where(like(user.email, `${PREFIX}-%`));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  }, 60_000);

  afterAll(async () => {
    await db.delete(user).where(like(user.email, `${PREFIX}-%`));
  });

  it("still signs the user up, leaves the session stale and reports it", async () => {
    const result = await auth.api.signUpEmail({
      body: { email, password, name: "Step-up Stamp Failure Test" },
    });

    expect(result.token).toEqual(expect.any(String));
    expect((await newestSession(result.user.id)).verifiedAt).toBeNull();
    expect(captureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: "connection terminated" }),
      expect.objectContaining({
        tags: expect.objectContaining({ operation: "step-up-stamp" }),
      })
    );
  });
});
