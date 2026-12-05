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
  /**
   * What a fresh session gets: the endpoint's own answer once the gate lets it
   * through. `code` is the body's `code`, or `error` for device approve.
   */
  fresh: { status: number; code?: string };
};

// Every gated endpoint. Bodies carry a wrong password or an unknown id, so a
// request that gets through the gate fails harmlessly inside the endpoint.
const GATED: Gated[] = [
  {
    method: "POST",
    path: "/device/approve",
    body: { userCode: "NOPE1234" },
    fresh: { status: 400, code: "invalid_request" },
  },
  {
    method: "GET",
    path: "/passkey/generate-register-options",
    fresh: { status: 200 },
  },
  {
    method: "POST",
    path: "/passkey/verify-registration",
    body: { response: {} },
    fresh: { status: 400, code: "CHALLENGE_NOT_FOUND" },
  },
  {
    method: "POST",
    path: "/two-factor/enable",
    body: { password: "wrong" },
    fresh: { status: 400, code: "INVALID_PASSWORD" },
  },
  {
    method: "POST",
    path: "/two-factor/disable",
    body: { password: "wrong" },
    fresh: { status: 400, code: "INVALID_PASSWORD" },
  },
  {
    method: "POST",
    path: "/two-factor/get-totp-uri",
    body: { password: "wrong" },
    fresh: { status: 400, code: "TOTP_NOT_ENABLED" },
  },
  {
    method: "POST",
    path: "/two-factor/generate-backup-codes",
    body: { password: "wrong" },
    fresh: { status: 400, code: "TWO_FACTOR_NOT_ENABLED" },
  },
  {
    method: "POST",
    path: "/change-email",
    body: { newEmail: "not-an-email" },
    fresh: { status: 400, code: "VALIDATION_ERROR" },
  },
  {
    method: "POST",
    path: "/link-social",
    body: { provider: "nope" },
    fresh: { status: 404, code: "PROVIDER_NOT_FOUND" },
  },
  {
    method: "POST",
    path: "/unlink-account",
    body: { providerId: "credential", accountId: "no-such-account" },
    fresh: { status: 400, code: "FAILED_TO_UNLINK_LAST_ACCOUNT" },
  },
  {
    method: "POST",
    path: "/delete-user",
    body: { password: "wrong" },
    fresh: { status: 400, code: "INVALID_PASSWORD" },
  },
  {
    method: "POST",
    path: "/sso/register",
    body: {},
    fresh: { status: 400, code: "VALIDATION_ERROR" },
  },
  { method: "GET", path: "/list-sessions", fresh: { status: 200 } },
];

describe("step-up gate on better-auth endpoints", () => {
  let auth: typeof import("../index").auth;
  let sessionCookieName: string;
  let signedToken: string;
  let sessionId: string;

  function call(
    { method, path, body }: Omit<Gated, "fresh">,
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
      const body = JSON.parse(text) as { code?: string; error?: string };
      return body.code ?? body.error;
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
      "$method $path → the endpoint's own answer ($fresh.status $fresh.code)",
      async (gated) => {
        const res = await call(gated, cookie());
        expect(res.status).toBe(gated.fresh.status);
        expect(await code(res)).toBe(gated.fresh.code);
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

  it.each(GATED)(
    "no session: $method $path → 401 UNAUTHORIZED",
    async (gated) => {
      const res = await call(gated, {});
      expect(res.status).toBe(401);
      expect(await code(res)).toBe("UNAUTHORIZED");
    }
  );

  describe("/list-sessions and a fresh sibling session", () => {
    let siblingToken: string;

    beforeAll(async () => {
      // A second sign-in: its session is stamped fresh, like a CLI login.
      const { token } = await auth.api.signInEmail({
        body: { email: `${PREFIX}-${stamp}@example.com`, password },
      });
      siblingToken = token;
    });

    it("a stale session is refused and never sees the sibling's token", async () => {
      await setSession({ verifiedAt: new Date(Date.now() - 11 * MINUTE) });
      const res = await call(
        { method: "GET", path: "/list-sessions" },
        cookie()
      );
      const text = await res.text();
      expect(res.status).toBe(403);
      expect(JSON.parse(text)).toMatchObject({ code: "REAUTH_REQUIRED" });
      expect(text).not.toContain(siblingToken);
    });

    it("a fresh session still lists both sessions", async () => {
      await setSession({ verifiedAt: new Date() });
      const res = await call(
        { method: "GET", path: "/list-sessions" },
        cookie()
      );
      expect(res.status).toBe(200);
      const sessions = (await res.json()) as { id: string; token: string }[];
      expect(sessions.map((s) => s.id)).toContain(sessionId);
      expect(sessions.map((s) => s.token)).toContain(siblingToken);
    });
  });

  describe("disabled endpoints", () => {
    it.each([
      "/organization/invite-member",
      "/sso/update-provider",
      "/verify-password",
    ])("POST %s → 404 even with a fresh session", async (path) => {
      await setSession({ verifiedAt: new Date() });
      const res = await call(
        {
          method: "POST",
          path,
          body: { email: "x@example.com", role: "member", password },
        },
        cookie()
      );
      expect(res.status).toBe(404);
    });
  });
});
