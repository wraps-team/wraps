/**
 * `databaseHooks.session.create.after` stamps `session.verified_at` when the
 * session comes from a real sign-in, and leaves rotations of an existing
 * session stale (null). Driven through the real auth instance and adapter.
 */

import { db, user } from "@wraps/db";
import { like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  CookieJar,
  cookieNames,
  currentCode,
  enrolTotp,
  newestSession,
  type SessionRow,
  sessionByToken,
  signInWithTotp,
  signUp,
  twoFactorApi,
} from "./step-up-flows";

vi.mock("@wraps/email", () => ({ getWrapsClient: vi.fn() }));
vi.mock("posthog-node", () => ({ PostHog: vi.fn() }));

const PREFIX = "step-up-stamp-test";
const stamp = Date.now();
const password = "a-long-unbreached-test-passphrase-5b2c";
let n = 0;
const nextEmail = () => `${PREFIX}-${stamp}-${++n}@example.com`;

function expectStamped(row: SessionRow) {
  expect(row.verifiedAt).not.toBeNull();
  expect(
    Math.abs((row.verifiedAt?.getTime() ?? 0) - row.createdAt.getTime())
  ).toBeLessThan(1000);
}

describe("session.create.after stamps verified_at on sign-in only", () => {
  let auth: typeof import("../index").auth;

  beforeAll(async () => {
    ({ auth } = await import("../index"));
    await db.delete(user).where(like(user.email, `${PREFIX}-%`));
  }, 60_000);

  afterAll(async () => {
    await db.delete(user).where(like(user.email, `${PREFIX}-%`));
  });

  it("stamps the session sign-up creates", async () => {
    const { userId } = await signUp(auth, nextEmail(), password);
    expectStamped(await newestSession(userId));
  });

  it("stamps a password sign-in", async () => {
    const email = nextEmail();
    const { userId } = await signUp(auth, email, password);

    await auth.api.signInEmail({ body: { email, password } });

    expectStamped(await newestSession(userId));
  });

  it("stamps a password sign-in that arrives over HTTP through auth.handler", async () => {
    const email = nextEmail();
    const { userId } = await signUp(auth, email, password);

    const res = await auth.handler(
      new Request("http://localhost:3000/api/auth/sign-in/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({ email, password }),
      })
    );

    expect(res.status).toBe(200);
    expectStamped(await newestSession(userId));
  });

  it("leaves the session /change-password re-issues stale", async () => {
    const email = nextEmail();
    const { userId, jar } = await signUp(auth, email, password);
    const before = await newestSession(userId);

    await auth.api.changePassword({
      body: {
        currentPassword: password,
        newPassword: `${password}-changed`,
        revokeOtherSessions: true,
      },
      headers: jar.headers(),
    });

    const after = await newestSession(userId);
    expect(after.id).not.toBe(before.id);
    expect(after.verifiedAt).toBeNull();
  });

  it("leaves the session TOTP enrolment rotates stale (verify-totp, enable mode)", async () => {
    const { userId, jar } = await signUp(auth, nextEmail(), password);
    const before = await newestSession(userId);

    await enrolTotp(auth, jar, password);

    const after = await newestSession(userId);
    expect(after.id).not.toBe(before.id);
    expect(after.verifiedAt).toBeNull();
  });

  it("stamps the session a 2FA sign-in creates (verify-totp, sign-in mode)", async () => {
    const email = nextEmail();
    const { jar } = await signUp(auth, email, password);
    const totpURI = await enrolTotp(auth, jar, password);

    const { afterPassword, afterTotp, token } = await signInWithTotp(
      auth,
      email,
      password,
      totpURI
    );

    // The password step left only the two-factor cookie, as in a browser.
    const names = await cookieNames(auth);
    expect(afterPassword.names()).toContain(names.twoFactor);
    expect(afterPassword.names()).not.toContain(names.sessionToken);
    expect(afterTotp.names()).toContain(names.sessionToken);
    expectStamped(await sessionByToken(token));
  });

  it("does not stamp verify-totp when a forged two-factor cookie rides along with a real session", async () => {
    const email = nextEmail();
    const { userId, jar } = await signUp(auth, email, password);
    const { totpURI } = await twoFactorApi(auth).enableTwoFactor({
      body: { password },
      headers: jar.headers(),
    });
    const forged = jar.headers();
    forged.set(
      "cookie",
      `${forged.get("cookie")}; ${(await cookieNames(auth)).twoFactor}=forged`
    );

    await twoFactorApi(auth).verifyTOTP({
      body: { code: await currentCode(totpURI) },
      headers: forged,
    });

    expect((await newestSession(userId)).verifiedAt).toBeNull();
  });

  it("does not stamp verify-totp when the session arrives as a bearer token and a forged two-factor cookie rides along", async () => {
    const email = nextEmail();
    const { userId, jar, token } = await signUp(auth, email, password);
    const { totpURI } = await twoFactorApi(auth).enableTwoFactor({
      body: { password },
      headers: jar.headers(),
    });
    const before = await newestSession(userId);
    // No session cookie: better-auth only learns of the session from the
    // Authorization header, which the bearer plugin turns into a cookie.
    const headers = new Headers({
      authorization: `Bearer ${token}`,
      cookie: `${(await cookieNames(auth)).twoFactor}=forged`,
    });

    await twoFactorApi(auth).verifyTOTP({
      body: { code: await currentCode(totpURI) },
      headers,
    });

    // The call took the enable path: it finished enrolment and rotated the
    // session. Without this the null below would also hold for a rejected call.
    const after = await newestSession(userId);
    expect(after.id).not.toBe(before.id);
    expect(after.verifiedAt).toBeNull();
  });

  it("CookieJar drops cookies the server expires", () => {
    const jar = new CookieJar().absorb(
      new Headers([
        ["set-cookie", "a=1; Path=/"],
        ["set-cookie", "b=2; Path=/"],
        ["set-cookie", "b=; Max-Age=0; Path=/"],
      ])
    );
    expect(jar.names()).toEqual(["a"]);
  });
});
