/**
 * `POST /step-up/redirect/start` and `GET /step-up/complete`, through the real
 * auth instance and test database. The social/SSO round trip is stood in for
 * by a password sign-in in the same cookie jar: like an OAuth callback, it
 * creates a new, stamped session and overwrites the session cookie, leaving
 * the step-up cookie in place.
 */

import { auditLog, db, session } from "@wraps/db";
import { account, verification } from "@wraps/db/schema/auth";
import { and, eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { fixtures, rejection, stepUpApi } from "./step-up-fixtures";
import { CookieJar, signUp } from "./step-up-flows";

vi.mock("@wraps/email", () => ({ getWrapsClient: vi.fn() }));
vi.mock("posthog-node", () => ({ PostHog: vi.fn() }));

const f = fixtures("step-up-redirect-test");
const password = "a-long-unbreached-test-passphrase-c03a";
const SIGN_IN = "/auth?mode=signin";

let auth: typeof import("../index").auth;
let api: ReturnType<typeof stepUpApi>;
let baseURL: string;

beforeAll(async () => {
  // Pin the base URL: `auth.api` calls have no request to infer it from, so
  // without BETTER_AUTH_URL (CI has none) `ctx.context.baseURL` is "".
  vi.stubEnv("BETTER_AUTH_URL", "https://app.wraps.test");
  ({ auth } = await import("../index"));
  api = stepUpApi(auth);
  baseURL = (await auth.$context).baseURL;
  await f.cleanup();
}, 60_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await f.cleanup();
});

async function linkGoogle(userId: string) {
  const now = new Date();
  await db.insert(account).values({
    id: f.id("acct"),
    userId,
    providerId: "google",
    accountId: f.id("google-sub"),
    createdAt: now,
    updatedAt: now,
  });
}

async function signIn(email: string): Promise<Headers> {
  return (
    await auth.api.signInEmail({
      body: { email, password },
      returnHeaders: true,
    })
  ).headers;
}

async function currentSession(jar: CookieJar) {
  const s = await auth.api.getSession({ headers: jar.headers() });
  if (!s) {
    throw new Error("jar has no session");
  }
  return s.session as typeof s.session & {
    activeOrganizationId?: string | null;
  };
}

async function sessionExists(id: string): Promise<boolean> {
  const [row] = await db
    .select({ id: session.id })
    .from(session)
    .where(eq(session.id, id));
  return Boolean(row);
}

async function start(jar: CookieJar, returnTo = "/ok?x=1") {
  const { headers, response } = await api.stepUpRedirectStart({
    body: { provider: "google", returnTo },
    headers: jar.headers(),
    returnHeaders: true,
  });
  jar.absorb(headers);
  return response;
}

/** The browser landing on `/step-up/complete`. */
async function complete(jar: CookieJar) {
  const res = await auth.handler(
    new Request(`${baseURL}/step-up/complete`, { headers: jar.headers() })
  );
  jar.absorb(res.headers);
  return { status: res.status, location: res.headers.get("location") };
}

async function stepUpAudit(sessionId: string) {
  const rows = await db
    .select({
      action: auditLog.action,
      organizationId: auditLog.organizationId,
      metadata: auditLog.metadata,
    })
    .from(auditLog)
    .where(eq(auditLog.resourceId, sessionId));
  return rows.filter((r) => r.action.startsWith("auth.step_up."));
}

describe("POST /step-up/redirect/start", () => {
  it.each([
    ["//evil.com"],
    ["/\\evil.com"],
    ["/%5Cevil.com"],
    ["https://evil.com"],
    ["evil"],
  ])("refuses returnTo %j", async (returnTo) => {
    const { userId, jar } = await signUp(auth, f.email(), password);
    await linkGoogle(userId);

    expect(
      await rejection(
        api.stepUpRedirectStart({
          body: { provider: "google", returnTo },
          headers: jar.headers(),
        })
      )
    ).toEqual({ code: "STEP_UP_INVALID_RETURN", status: 400 });
  });

  it("accepts a same-origin path and points the round trip at complete", async () => {
    const { userId, jar } = await signUp(auth, f.email(), password);
    await linkGoogle(userId);

    expect(await start(jar, "/ok?x=1")).toEqual({
      callbackURL: "/api/auth/step-up/complete",
    });
    const names = jar.names();
    expect(names.some((n) => n.endsWith("step_up"))).toBe(true);
  });

  it.each([["github"], ["sso"]])(
    "refuses %s when the user has no such account",
    async (provider) => {
      const { userId, jar } = await signUp(auth, f.email(), password);
      await linkGoogle(userId);

      expect(
        await rejection(
          api.stepUpRedirectStart({
            body: { provider, returnTo: "/ok" },
            headers: jar.headers(),
          })
        )
      ).toEqual({ code: "STEP_UP_NOT_AVAILABLE", status: 400 });
    }
  );
});

describe("GET /step-up/complete", () => {
  it("changes nothing and deletes no session when there was no round trip", async () => {
    const { userId, jar } = await signUp(auth, f.email(), password);
    await linkGoogle(userId);
    const before = await currentSession(jar);
    await start(jar);

    expect(await complete(jar)).toEqual({ status: 302, location: "/ok?x=1" });

    expect(await sessionExists(before.id)).toBe(true);
    expect((await currentSession(jar)).id).toBe(before.id);
    // The step-up cookie is single-use.
    expect(jar.names().some((n) => n.endsWith("step_up"))).toBe(false);
    expect(await complete(jar)).toEqual({ status: 302, location: SIGN_IN });
  });

  it("signs both sessions out when the round trip came back as someone else", async () => {
    const emailA = f.email();
    const { userId: userA } = await signUp(auth, emailA, password);
    await linkGoogle(userA);
    const orgId = await f.createOrg();
    await f.addMember(orgId, userA);
    const jar = new CookieJar().absorb(await signIn(emailA));
    const sessionA = await currentSession(jar);
    expect(sessionA.activeOrganizationId).toBe(orgId);
    await start(jar);

    const emailB = f.email();
    await signUp(auth, emailB, password);
    jar.absorb(await signIn(emailB));
    const sessionB = await currentSession(jar);

    expect(await complete(jar)).toEqual({
      status: 302,
      location: `${SIGN_IN}&error=step_up_different_account`,
    });
    expect(await sessionExists(sessionA.id)).toBe(false);
    expect(await sessionExists(sessionB.id)).toBe(false);
    expect(await auth.api.getSession({ headers: jar.headers() })).toBeNull();
    expect(await stepUpAudit(sessionA.id)).toEqual([
      {
        action: "auth.step_up.failed",
        organizationId: orgId,
        metadata: { method: "redirect", reason: "different_account" },
      },
    ]);
  });

  it("moves the active org onto the new session and deletes the old one", async () => {
    const email = f.email();
    const { userId } = await signUp(auth, email, password);
    await linkGoogle(userId);
    // The newer membership is the one the user is working in, so the
    // oldest-membership default on the new session can't pass for a copy.
    const older = await f.createOrg();
    const newer = await f.createOrg();
    await f.addMember(older, userId, new Date(Date.now() - 60_000));
    await f.addMember(newer, userId);
    const jar = new CookieJar().absorb(await signIn(email));
    const old = await currentSession(jar);
    await db
      .update(session)
      .set({ activeOrganizationId: newer })
      .where(eq(session.id, old.id));
    await start(jar);

    jar.absorb(await signIn(email));
    const fresh = await currentSession(jar);
    expect(fresh.activeOrganizationId).toBe(older);

    expect(await complete(jar)).toEqual({ status: 302, location: "/ok?x=1" });

    expect(await sessionExists(old.id)).toBe(false);
    const [row] = await db
      .select({ activeOrganizationId: session.activeOrganizationId })
      .from(session)
      .where(eq(session.id, fresh.id));
    expect(row?.activeOrganizationId).toBe(newer);
    // The cookie cache carries the copied org too: put the DB back and the
    // cached session still says `newer`.
    await db
      .update(session)
      .set({ activeOrganizationId: older })
      .where(eq(session.id, fresh.id));
    expect((await currentSession(jar)).activeOrganizationId).toBe(newer);
    expect(await stepUpAudit(fresh.id)).toEqual([
      {
        action: "auth.step_up.verified",
        organizationId: newer,
        metadata: { method: "redirect" },
      },
    ]);
  });

  it("audits a failure, not a verification, when the new session isn't stamped", async () => {
    const email = f.email();
    const { userId } = await signUp(auth, email, password);
    await linkGoogle(userId);
    const orgId = await f.createOrg();
    await f.addMember(orgId, userId);
    const jar = new CookieJar().absorb(await signIn(email));
    await start(jar);
    jar.absorb(await signIn(email));
    const fresh = await currentSession(jar);
    // As if a rotation, not a sign-in, had created it.
    await db
      .update(session)
      .set({ verifiedAt: null })
      .where(eq(session.id, fresh.id));

    expect(await complete(jar)).toEqual({ status: 302, location: "/ok?x=1" });

    expect(await stepUpAudit(fresh.id)).toEqual([
      {
        action: "auth.step_up.failed",
        organizationId: orgId,
        metadata: { method: "redirect", reason: "not_verified" },
      },
    ]);
  });

  it("doesn't copy an org the user has left in the meantime", async () => {
    const email = f.email();
    const { userId } = await signUp(auth, email, password);
    await linkGoogle(userId);
    const older = await f.createOrg();
    const newer = await f.createOrg();
    await f.addMember(older, userId, new Date(Date.now() - 60_000));
    await f.addMember(newer, userId);
    const jar = new CookieJar().absorb(await signIn(email));
    const old = await currentSession(jar);
    await db
      .update(session)
      .set({ activeOrganizationId: newer })
      .where(eq(session.id, old.id));
    await start(jar);
    await f.removeMember(newer, userId);

    jar.absorb(await signIn(email));
    const fresh = await currentSession(jar);

    expect(await complete(jar)).toEqual({ status: 302, location: "/ok?x=1" });

    expect(await sessionExists(old.id)).toBe(false);
    const [row] = await db
      .select({ activeOrganizationId: session.activeOrganizationId })
      .from(session)
      .where(eq(session.id, fresh.id));
    expect(row?.activeOrganizationId).toBe(older);
  });

  it("sends an expired start to sign-in and touches no session", async () => {
    const email = f.email();
    const { userId, jar } = await signUp(auth, email, password);
    await linkGoogle(userId);
    const old = await currentSession(jar);
    await start(jar);
    await db
      .update(verification)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(
        and(
          like(verification.identifier, "step-up-redirect:%"),
          like(verification.value, `%"userId":"${userId}"%`)
        )
      );
    jar.absorb(await signIn(email));
    const fresh = await currentSession(jar);

    expect(await complete(jar)).toEqual({ status: 302, location: SIGN_IN });

    expect(await sessionExists(old.id)).toBe(true);
    expect(await sessionExists(fresh.id)).toBe(true);
  });

  it("sends a request with no step-up cookie to sign-in", async () => {
    const { jar } = await signUp(auth, f.email(), password);

    expect(await complete(jar)).toEqual({ status: 302, location: SIGN_IN });
  });
});
