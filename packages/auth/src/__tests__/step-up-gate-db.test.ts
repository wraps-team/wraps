/**
 * The step-up `hooks.before` gate: the endpoints that grant lasting access or
 * take over the account need a sign-in from the last 10 minutes, refuse
 * bearer tokens, and `session.freshAge: 0` keeps better-auth's createdAt
 * check from refusing them after a step-up. Driven over HTTP through the real
 * auth instance, router and database.
 */

import { db, session, user } from "@wraps/db";
import { eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { cookieNames, newestSession, signUp } from "./step-up-flows";

vi.mock("@wraps/email", () => ({ getWrapsClient: vi.fn() }));
vi.mock("posthog-node", () => ({ PostHog: vi.fn() }));

const PREFIX = "step-up-gate-test";
const stamp = Date.now();
const password = "a-long-unbreached-test-passphrase-9e4a";
const ORIGIN = "http://localhost:3000";
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

type Gated = {
  method: "GET" | "POST";
  path: string;
  /** A body that gets past schema validation where that matters. */
  body?: Record<string, unknown>;
};

// Every gated endpoint. Bodies carry a wrong password or an unknown id, so a
// request that gets through the gate fails harmlessly inside the endpoint.
const GATED: Gated[] = [
  { method: "POST", path: "/device/approve", body: { userCode: "NOPE1234" } },
  { method: "GET", path: "/passkey/generate-register-options" },
  {
    method: "POST",
    path: "/passkey/verify-registration",
    body: { response: {} },
  },
  { method: "POST", path: "/two-factor/enable", body: { password: "wrong" } },
  { method: "POST", path: "/two-factor/disable", body: { password: "wrong" } },
  {
    method: "POST",
    path: "/two-factor/get-totp-uri",
    body: { password: "wrong" },
  },
  {
    method: "POST",
    path: "/two-factor/generate-backup-codes",
    body: { password: "wrong" },
  },
  {
    method: "POST",
    path: "/change-email",
    body: { newEmail: "not-an-email" },
  },
  { method: "POST", path: "/link-social", body: { provider: "nope" } },
  {
    method: "POST",
    path: "/unlink-account",
    body: { providerId: "credential", accountId: "no-such-account" },
  },
  { method: "POST", path: "/delete-user", body: { password: "wrong" } },
  { method: "POST", path: "/sso/register", body: {} },
];

describe("step-up gate on better-auth endpoints", () => {
  let auth: typeof import("../index").auth;
  let sessionCookieName: string;
  let signedToken: string;
  let sessionId: string;

  function call(
    { method, path, body }: Gated,
    headers: Record<string, string>
  ): Promise<Response> {
    return auth.handler(
      new Request(`${ORIGIN}/api/auth${path}`, {
        method,
        headers: {
          origin: ORIGIN,
          ...(method === "POST" ? { "content-type": "application/json" } : {}),
          ...headers,
        },
        body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
      })
    );
  }

  /** Only the session-token cookie: no cookie cache, so every read hits the DB. */
  function cookie(): Record<string, string> {
    return {
      cookie: `${sessionCookieName}=${encodeURIComponent(signedToken)}`,
    };
  }

  async function setSession(values: {
    verifiedAt: Date | null;
    createdAt?: Date;
  }) {
    await db.update(session).set(values).where(eq(session.id, sessionId));
  }

  async function code(res: Response): Promise<string | undefined> {
    const text = await res.text();
    try {
      return (JSON.parse(text) as { code?: string }).code;
    } catch {
      return undefined;
    }
  }

  beforeAll(async () => {
    ({ auth } = await import("../index"));
    await db.delete(user).where(like(user.email, `${PREFIX}-%`));
    const { userId, jar } = await signUp(
      auth,
      `${PREFIX}-${stamp}@example.com`,
      password
    );
    sessionCookieName = (await cookieNames(auth)).sessionToken;
    const raw = jar
      .headers()
      .get("cookie")
      ?.split("; ")
      .find((c) => c.startsWith(`${sessionCookieName}=`))
      ?.slice(sessionCookieName.length + 1);
    if (!raw) {
      throw new Error("sign-up set no session cookie");
    }
    signedToken = decodeURIComponent(raw);
    sessionId = (await newestSession(userId)).id;
  }, 60_000);

  afterAll(async () => {
    await db.delete(user).where(like(user.email, `${PREFIX}-%`));
  });

  describe("a session verified 11 minutes ago", () => {
    beforeAll(async () => {
      await setSession({ verifiedAt: new Date(Date.now() - 11 * MINUTE) });
    });

    it.each(GATED)("$method $path → 403 REAUTH_REQUIRED", async (gated) => {
      const res = await call(gated, cookie());
      expect(res.status).toBe(403);
      expect(await code(res)).toBe("REAUTH_REQUIRED");
    });

    it("a never-verified session (verified_at null) is refused too", async () => {
      await setSession({ verifiedAt: null });
      const res = await call(GATED[0] as Gated, cookie());
      expect(res.status).toBe(403);
      expect(await code(res)).toBe("REAUTH_REQUIRED");
      await setSession({ verifiedAt: new Date(Date.now() - 11 * MINUTE) });
    });

    it("/get-session is not gated", async () => {
      const res = await call({ method: "GET", path: "/get-session" }, cookie());
      expect(res.status).toBe(200);
      const body = (await res.json()) as { session?: { id: string } };
      expect(body.session?.id).toBe(sessionId);
    });
  });

  describe("a session created 2 days ago and verified just now", () => {
    beforeAll(async () => {
      await setSession({
        createdAt: new Date(Date.now() - 2 * DAY),
        verifiedAt: new Date(),
      });
    });

    it.each(GATED)(
      "$method $path → neither REAUTH_REQUIRED nor SESSION_NOT_FRESH",
      async (gated) => {
        const res = await call(gated, cookie());
        const errorCode = await code(res);
        expect(errorCode).not.toBe("REAUTH_REQUIRED");
        expect(errorCode).not.toBe("SESSION_NOT_FRESH");
      }
    );

    it("passkey registration options are issued (freshAge: 0)", async () => {
      const res = await call(
        { method: "GET", path: "/passkey/generate-register-options" },
        cookie()
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { challenge?: string };
      expect(body.challenge).toEqual(expect.any(String));
    });
  });

  describe("a bearer token instead of a cookie", () => {
    it("is a valid session token: /get-session accepts it", async () => {
      const res = await call(
        { method: "GET", path: "/get-session" },
        { authorization: `Bearer ${signedToken}` }
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { session?: { id: string } };
      expect(body.session?.id).toBe(sessionId);
    });

    for (const [label, verifiedAt] of [
      ["stale", () => new Date(Date.now() - 11 * MINUTE)],
      ["fresh", () => new Date()],
    ] as const) {
      it.each(GATED)(
        `${label}: $method $path → 403 BEARER_NOT_ACCEPTED`,
        async (gated) => {
          await setSession({ verifiedAt: verifiedAt() });
          const res = await call(gated, {
            authorization: `Bearer ${signedToken}`,
          });
          expect(res.status).toBe(403);
          expect(await code(res)).toBe("BEARER_NOT_ACCEPTED");
        }
      );
    }
  });

  it("no session at all: the endpoint answers 401 itself", async () => {
    const res = await call(
      { method: "POST", path: "/two-factor/enable", body: { password } },
      {}
    );
    expect(res.status).toBe(401);
  });

  describe("disabled endpoints", () => {
    it.each(["/organization/invite-member", "/sso/update-provider"])(
      "POST %s → 404 even with a fresh session",
      async (path) => {
        await setSession({ verifiedAt: new Date() });
        const res = await call(
          {
            method: "POST",
            path,
            body: { email: "x@example.com", role: "member" },
          },
          cookie()
        );
        expect(res.status).toBe(404);
      }
    );
  });
});
