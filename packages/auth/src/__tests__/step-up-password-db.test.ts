/**
 * `GET /step-up/methods` and `POST /step-up/password`, driven through the real
 * auth instance and test database.
 */

import { auditLog, db, session } from "@wraps/db";
import { account, passkey, twoFactor } from "@wraps/db/schema/auth";
import { ssoProvider } from "@wraps/db/schema/sso-provider";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { requireRecentAuth } from "../step-up/session";
import { fixtures, rejection, stepUpApi } from "./step-up-fixtures";
import { CookieJar, currentCode, signUp, twoFactorApi } from "./step-up-flows";

vi.mock("@wraps/email", () => ({ getWrapsClient: vi.fn() }));
vi.mock("posthog-node", () => ({ PostHog: vi.fn() }));

const f = fixtures("step-up-password-test");
const password = "a-long-unbreached-test-passphrase-7d41";
const wrong = "not-the-password-at-all-0000";

let auth: typeof import("../index").auth;
let api: ReturnType<typeof stepUpApi>;

beforeAll(async () => {
  ({ auth } = await import("../index"));
  api = stepUpApi(auth);
  await f.cleanup();
}, 60_000);

afterAll(() => f.cleanup());

async function sessionIdOf(jar: CookieJar): Promise<string> {
  const s = await auth.api.getSession({ headers: jar.headers() });
  if (!s) {
    throw new Error("jar has no session");
  }
  return s.session.id;
}

async function makeStale(sessionId: string) {
  await db
    .update(session)
    .set({ verifiedAt: null })
    .where(eq(session.id, sessionId));
}

/** Enrol TOTP and keep the backup codes `enable` returns. */
async function enrol(jar: CookieJar) {
  const { totpURI, backupCodes } = await api.enableTwoFactor({
    body: { password },
    headers: jar.headers(),
  });
  const { headers } = await twoFactorApi(auth).verifyTOTP({
    body: { code: await currentCode(totpURI) },
    headers: jar.headers(),
    returnHeaders: true,
  });
  jar.absorb(headers);
  return { totpURI, backupCodes };
}

describe("GET /step-up/methods", () => {
  it("reports a password-only user", async () => {
    const { jar } = await signUp(auth, f.email(), password);

    const methods = await api.stepUpMethods({ headers: jar.headers() });

    expect(methods).toMatchObject({
      password: true,
      passkey: false,
      social: [],
      ssoProviderId: null,
      twoFactor: false,
    });
    // Sign-up stamps the session, and methods reports it.
    expect(Date.now() - Date.parse(methods.verifiedAt ?? "")).toBeLessThan(
      60_000
    );
  });

  it("reports linked social, SSO and passkey methods, and 2FA", async () => {
    const { userId, jar } = await signUp(auth, f.email(), password);
    const orgId = await f.createOrg();
    const ssoId = f.id("sso");
    const now = new Date();
    await db.insert(ssoProvider).values({
      providerId: ssoId,
      issuer: "https://idp.example.com",
      domain: "example.com",
      organizationId: orgId,
    });
    await db.insert(account).values([
      {
        id: f.id("acct"),
        userId,
        providerId: "google",
        accountId: f.id("google"),
        createdAt: now,
        updatedAt: now,
      },
      {
        id: f.id("acct"),
        userId,
        providerId: ssoId,
        accountId: f.id("sso-sub"),
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await db.insert(passkey).values({
      id: f.id("pk"),
      userId,
      publicKey: "AAAA",
      credentialID: f.id("cred"),
      counter: 0,
      deviceType: "singleDevice",
      backedUp: false,
      createdAt: now,
    });
    await enrol(jar);

    const methods = await api.stepUpMethods({ headers: jar.headers() });

    expect(methods).toMatchObject({
      password: true,
      passkey: true,
      social: ["google"],
      ssoProviderId: ssoId,
      twoFactor: true,
    });
    await db.delete(ssoProvider).where(eq(ssoProvider.providerId, ssoId));
  });

  it("refuses without a session", async () => {
    expect(
      await rejection(api.stepUpMethods({ headers: new Headers() }))
    ).toMatchObject({ status: 401 });
  });
});

describe("POST /step-up/password", () => {
  it("re-verifies with the password and stamps only this session", async () => {
    const email = f.email();
    const { jar } = await signUp(auth, email, password);
    const second = new CookieJar().absorb(
      (
        await auth.api.signInEmail({
          body: { email, password },
          returnHeaders: true,
        })
      ).headers
    );
    const [mine, other] = [await sessionIdOf(jar), await sessionIdOf(second)];
    await makeStale(mine);
    await makeStale(other);
    expect(await requireRecentAuth(mine)).toEqual({
      ok: false,
      error: "REAUTH_REQUIRED",
    });

    const result = await api.stepUpPassword({
      body: { password },
      headers: jar.headers(),
    });

    expect(result).toEqual({ verified: true });
    expect(await requireRecentAuth(mine)).toEqual({ ok: true });
    expect(await requireRecentAuth(other)).toEqual({
      ok: false,
      error: "REAUTH_REQUIRED",
    });
  });

  it("answers a wrong password with STEP_UP_FAILED and counts it", async () => {
    const { jar } = await signUp(auth, f.email(), password);
    await makeStale(await sessionIdOf(jar));

    for (let i = 0; i < 5; i++) {
      expect(
        await rejection(
          api.stepUpPassword({
            body: { password: wrong },
            headers: jar.headers(),
          })
        )
      ).toEqual({ code: "STEP_UP_FAILED", status: 400 });
    }
    // Five failures used the window: the right password is now locked out too.
    expect(
      await rejection(
        api.stepUpPassword({ body: { password }, headers: jar.headers() })
      )
    ).toEqual({ code: "STEP_UP_LOCKED", status: 429 });
    expect(await requireRecentAuth(await sessionIdOf(jar))).toMatchObject({
      ok: false,
    });
  });

  it("lets at most five of twenty concurrent wrong passwords be checked", async () => {
    const { jar } = await signUp(auth, f.email(), password);

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        rejection(
          api.stepUpPassword({
            body: { password: wrong },
            headers: jar.headers(),
          })
        )
      )
    );

    const checked = results.filter((r) => r.code === "STEP_UP_FAILED").length;
    const locked = results.filter((r) => r.code === "STEP_UP_LOCKED").length;
    expect(checked).toBeLessThanOrEqual(5);
    expect(checked + locked).toBe(20);
  });

  it("fails with no credential account, the same way", async () => {
    const { userId, jar } = await signUp(auth, f.email(), password);
    await db
      .delete(account)
      .where(
        and(eq(account.userId, userId), eq(account.providerId, "credential"))
      );

    expect(
      await rejection(
        api.stepUpPassword({ body: { password }, headers: jar.headers() })
      )
    ).toEqual({ code: "STEP_UP_FAILED", status: 400 });
  });

  it("audits failures and the success to the active org", async () => {
    const email = f.email();
    const { userId } = await signUp(auth, email, password);
    const orgId = await f.createOrg();
    await f.addMember(orgId, userId);
    // A session created after joining gets the org as its active org.
    const jar = new CookieJar().absorb(
      (
        await auth.api.signInEmail({
          body: { email, password },
          returnHeaders: true,
        })
      ).headers
    );
    const sessionId = await sessionIdOf(jar);

    await rejection(
      api.stepUpPassword({ body: { password: wrong }, headers: jar.headers() })
    );
    await api.stepUpPassword({ body: { password }, headers: jar.headers() });

    const rows = await db
      .select({
        action: auditLog.action,
        organizationId: auditLog.organizationId,
        metadata: auditLog.metadata,
      })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.resourceId, sessionId),
          eq(auditLog.resource, "session")
        )
      );
    const stepUpRows = rows.filter((r) => r.action.startsWith("auth.step_up."));
    expect(stepUpRows).toEqual(
      expect.arrayContaining([
        {
          action: "auth.step_up.failed",
          organizationId: orgId,
          metadata: { method: "password" },
        },
        {
          action: "auth.step_up.verified",
          organizationId: orgId,
          metadata: { method: "password" },
        },
      ])
    );
    expect(stepUpRows).toHaveLength(2);
    // Nothing the user typed lands in the row.
    expect(JSON.stringify(rows)).not.toContain(wrong);
  });

  /** A signed-in user whose session's active org is a fresh org they belong to. */
  async function memberWithActiveOrg() {
    const email = f.email();
    const { userId } = await signUp(auth, email, password);
    await f.addMember(await f.createOrg(), userId);
    const jar = new CookieJar().absorb(
      (
        await auth.api.signInEmail({
          body: { email, password },
          returnHeaders: true,
        })
      ).headers
    );
    return { jar, userId };
  }

  async function lockedRows(userId: string): Promise<number> {
    const rows = await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(
        and(
          eq(auditLog.userId, userId),
          eq(auditLog.action, "auth.step_up.locked")
        )
      );
    return rows.length;
  }

  function wrongPasswordBurst(jar: CookieJar, size: number) {
    return Promise.all(
      Array.from({ length: size }, () =>
        rejection(
          api.stepUpPassword({
            body: { password: wrong },
            headers: jar.headers(),
          })
        )
      )
    );
  }

  it("audits a lock once for seven sequential wrong attempts", async () => {
    const { jar, userId } = await memberWithActiveOrg();
    const codes: (string | undefined)[] = [];

    for (let i = 0; i < 7; i++) {
      codes.push(
        (
          await rejection(
            api.stepUpPassword({
              body: { password: wrong },
              headers: jar.headers(),
            })
          )
        ).code
      );
    }

    expect(codes).toEqual([
      ...Array(5).fill("STEP_UP_FAILED"),
      "STEP_UP_LOCKED",
      "STEP_UP_LOCKED",
    ]);
    expect(await lockedRows(userId)).toBe(1);
  });

  it("audits one or two locks for a concurrent burst, and none for a second burst", async () => {
    const { jar, userId } = await memberWithActiveOrg();

    const first = await wrongPasswordBurst(jar, 20);
    const afterFirst = await lockedRows(userId);
    const second = await wrongPasswordBurst(jar, 20);

    // Every refused request got 429 and was a candidate to write the row.
    expect(first.some((r) => r.code === "STEP_UP_LOCKED")).toBe(true);
    expect(second.some((r) => r.code === "STEP_UP_LOCKED")).toBe(true);
    // Two overlapping statements can both see no row: at most two, never zero.
    expect(afterFirst).toBeGreaterThanOrEqual(1);
    expect(afterFirst).toBeLessThanOrEqual(2);
    expect(await lockedRows(userId)).toBe(afterFirst);
  });

  describe("with two-factor on", () => {
    it("re-verifies with the password and a TOTP code", async () => {
      const { jar } = await signUp(auth, f.email(), password);
      const { totpURI } = await enrol(jar);
      await makeStale(await sessionIdOf(jar));

      await api.stepUpPassword({
        body: { password, code: await currentCode(totpURI) },
        headers: jar.headers(),
      });

      expect(await requireRecentAuth(await sessionIdOf(jar))).toEqual({
        ok: true,
      });
    });

    it("refuses a correct code from a TOTP row that was never verified", async () => {
      const { userId, jar } = await signUp(auth, f.email(), password);
      const { totpURI } = await enrol(jar);
      await db
        .update(twoFactor)
        .set({ verified: false })
        .where(eq(twoFactor.userId, userId));

      expect(
        await rejection(
          api.stepUpPassword({
            body: { password, code: await currentCode(totpURI) },
            headers: jar.headers(),
          })
        )
      ).toEqual({ code: "STEP_UP_FAILED", status: 400 });
    });

    it("needs exactly one of code and backupCode, and doesn't count asking wrong", async () => {
      const { jar } = await signUp(auth, f.email(), password);
      const { totpURI, backupCodes } = await enrol(jar);

      for (let i = 0; i < 6; i++) {
        expect(
          await rejection(
            api.stepUpPassword({ body: { password }, headers: jar.headers() })
          )
        ).toEqual({ code: "STEP_UP_SECOND_FACTOR_REQUIRED", status: 400 });
      }
      expect(
        await rejection(
          api.stepUpPassword({
            body: {
              password,
              code: await currentCode(totpURI),
              backupCode: backupCodes[0],
            },
            headers: jar.headers(),
          })
        )
      ).toEqual({ code: "STEP_UP_SECOND_FACTOR_REQUIRED", status: 400 });

      // None of those were attempts, so the user isn't locked.
      await expect(
        api.stepUpPassword({
          body: { password, code: await currentCode(totpURI) },
          headers: jar.headers(),
        })
      ).resolves.toEqual({ verified: true });
    });

    it("fails a wrong code with the right password, and the reverse", async () => {
      const { jar } = await signUp(auth, f.email(), password);
      const { totpURI } = await enrol(jar);
      const good = await currentCode(totpURI);
      const bad = good === "000000" ? "111111" : "000000";

      expect(
        await rejection(
          api.stepUpPassword({
            body: { password, code: bad },
            headers: jar.headers(),
          })
        )
      ).toEqual({ code: "STEP_UP_FAILED", status: 400 });
      expect(
        await rejection(
          api.stepUpPassword({
            body: { password: wrong, code: good },
            headers: jar.headers(),
          })
        )
      ).toEqual({ code: "STEP_UP_FAILED", status: 400 });
    });

    it("spends a backup code once, and not on a wrong password", async () => {
      const { userId, jar } = await signUp(auth, f.email(), password);
      const { backupCodes } = await enrol(jar);
      const code = backupCodes[0] ?? "";
      const storedBefore = await backupCodesRow(userId);

      expect(
        await rejection(
          api.stepUpPassword({
            body: { password: wrong, backupCode: code },
            headers: jar.headers(),
          })
        )
      ).toEqual({ code: "STEP_UP_FAILED", status: 400 });
      expect(await backupCodesRow(userId)).toBe(storedBefore);

      await expect(
        api.stepUpPassword({
          body: { password, backupCode: code },
          headers: jar.headers(),
        })
      ).resolves.toEqual({ verified: true });
      expect(await backupCodesRow(userId)).not.toBe(storedBefore);

      expect(
        await rejection(
          api.stepUpPassword({
            body: { password, backupCode: code },
            headers: jar.headers(),
          })
        )
      ).toEqual({ code: "STEP_UP_FAILED", status: 400 });
    });

    it("lets the same backup code succeed once when sent twice at once", async () => {
      const { jar } = await signUp(auth, f.email(), password);
      const { backupCodes } = await enrol(jar);
      const code = backupCodes[1] ?? "";

      const results = await Promise.allSettled([
        api.stepUpPassword({
          body: { password, backupCode: code },
          headers: jar.headers(),
        }),
        api.stepUpPassword({
          body: { password, backupCode: code },
          headers: jar.headers(),
        }),
      ]);

      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    });
  });
});

async function backupCodesRow(userId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ backupCodes: twoFactor.backupCodes })
    .from(twoFactor)
    .where(eq(twoFactor.userId, userId));
  return row?.backupCodes;
}
