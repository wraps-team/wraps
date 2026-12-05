/**
 * The step-up gate fails closed when its own session read fails.
 * `getSessionFromCtx` turns a failed read into null; if the hook returned on
 * null, the endpoint would read the session again and run with no step-up
 * check. Here the hook's read always comes back null (as after a transient DB
 * error) while the endpoint's own read, inside better-auth, still works.
 */

import { db, session, user } from "@wraps/db";
import { eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cookieNames, newestSession, signUp } from "./step-up-flows";

vi.mock("@wraps/email", () => ({ getWrapsClient: vi.fn() }));
vi.mock("posthog-node", () => ({ PostHog: vi.fn() }));
// Only `src/index.ts` imports `better-auth/api` through vitest; better-auth's
// own endpoints import their session helpers directly, so they are unaffected.
vi.mock("better-auth/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("better-auth/api")>()),
  getSessionFromCtx: async () => null,
}));

const PREFIX = "step-up-gate-read-failure-test";
const password = "a-long-unbreached-test-passphrase-3c7f";
const ORIGIN = "http://localhost:3000";

describe("step-up gate when its session read fails", () => {
  let auth: typeof import("../index").auth;
  let cookieHeader: string;

  beforeAll(async () => {
    ({ auth } = await import("../index"));
    await db.delete(user).where(like(user.email, `${PREFIX}-%`));
    const { userId, jar } = await signUp(
      auth,
      `${PREFIX}-${Date.now()}@example.com`,
      password
    );
    const name = (await cookieNames(auth)).sessionToken;
    const pair = jar
      .headers()
      .get("cookie")
      ?.split("; ")
      .find((c) => c.startsWith(`${name}=`));
    if (!pair) {
      throw new Error("sign-up set no session cookie");
    }
    cookieHeader = pair;
    // Fresh, so only the failed read could stop the request.
    await db
      .update(session)
      .set({ verifiedAt: new Date() })
      .where(eq(session.id, (await newestSession(userId)).id));
  }, 60_000);

  afterAll(async () => {
    await db.delete(user).where(like(user.email, `${PREFIX}-%`));
  });

  it("refuses with 401 instead of letting the endpoint run", async () => {
    const res = await auth.handler(
      new Request(`${ORIGIN}/api/auth/two-factor/enable`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
          cookie: cookieHeader,
        },
        body: JSON.stringify({ password: "wrong" }),
      })
    );
    // Had the endpoint run, it would answer 400 INVALID_PASSWORD.
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("control: the endpoint's own session read works for this cookie", async () => {
    const res = await auth.handler(
      new Request(`${ORIGIN}/api/auth/get-session`, {
        headers: { origin: ORIGIN, cookie: cookieHeader },
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ session: expect.any(Object) });
  });
});
