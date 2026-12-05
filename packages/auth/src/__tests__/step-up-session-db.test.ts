/**
 * `requireRecentAuth` and `markSessionVerified` against the real `session`
 * table. The helper must fail closed on every shape of stale or missing
 * session, since every step-up gate trusts its answer.
 */

import { db, session, user } from "@wraps/db";
import { eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  isSignInPath,
  markSessionVerified,
  REAUTH_REQUIRED,
  requireRecentAuth,
  SIGN_IN_PATHS,
  STEP_UP_WINDOW_MS,
} from "../step-up/session";

const PREFIX = "step-up-session-test";
const stamp = Date.now();
const userId = `${PREFIX}-user-${stamp}`;
const NOW = new Date("2026-12-04T12:00:00.000Z");
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const REAUTH = { ok: false, error: REAUTH_REQUIRED };

let counter = 0;
async function insertSession(fields: {
  verifiedAt: Date | null;
  expiresAt?: Date;
}): Promise<string> {
  counter += 1;
  const id = `${PREFIX}-session-${stamp}-${counter}`;
  await db.insert(session).values({
    id,
    token: id,
    userId,
    createdAt: new Date(NOW.getTime() - DAY),
    updatedAt: new Date(NOW.getTime() - DAY),
    expiresAt: fields.expiresAt ?? new Date(NOW.getTime() + DAY),
    verifiedAt: fields.verifiedAt,
  });
  return id;
}

async function verifiedAtOf(id: string): Promise<Date | null> {
  const [row] = await db
    .select({ verifiedAt: session.verifiedAt })
    .from(session)
    .where(eq(session.id, id));
  return row?.verifiedAt ?? null;
}

describe("requireRecentAuth", () => {
  beforeAll(async () => {
    await db.delete(user).where(like(user.id, `${PREFIX}-%`));
    await db.insert(user).values({
      id: userId,
      name: "Step-up Session Test",
      email: `${PREFIX}-${stamp}@example.com`,
      emailVerified: true,
      createdAt: NOW,
      updatedAt: NOW,
    });
  });

  afterAll(async () => {
    await db.delete(user).where(like(user.id, `${PREFIX}-%`));
  });

  it("is ok for a session verified just now", async () => {
    const id = await insertSession({ verifiedAt: NOW });
    expect(await requireRecentAuth(id, NOW)).toEqual({ ok: true });
  });

  it("is ok for a session verified 9:59 ago", async () => {
    const id = await insertSession({
      verifiedAt: new Date(NOW.getTime() - STEP_UP_WINDOW_MS + 1000),
    });
    expect(await requireRecentAuth(id, NOW)).toEqual({ ok: true });
  });

  it("refuses a session verified exactly 10:00 ago", async () => {
    const id = await insertSession({
      verifiedAt: new Date(NOW.getTime() - STEP_UP_WINDOW_MS),
    });
    expect(await requireRecentAuth(id, NOW)).toEqual(REAUTH);
  });

  it("refuses a session that was never verified", async () => {
    const id = await insertSession({ verifiedAt: null });
    expect(await requireRecentAuth(id, NOW)).toEqual(REAUTH);
  });

  it("refuses an unknown session id", async () => {
    expect(
      await requireRecentAuth(`${PREFIX}-no-such-session-${stamp}`, NOW)
    ).toEqual(REAUTH);
  });

  it("refuses a null or undefined session id", async () => {
    expect(await requireRecentAuth(null, NOW)).toEqual(REAUTH);
    expect(await requireRecentAuth(undefined, NOW)).toEqual(REAUTH);
    expect(await requireRecentAuth("", NOW)).toEqual(REAUTH);
  });

  it("refuses an expired session even if it was just verified", async () => {
    const id = await insertSession({
      verifiedAt: new Date(NOW.getTime() - MIN),
      expiresAt: new Date(NOW.getTime() - 1000),
    });
    expect(await requireRecentAuth(id, NOW)).toEqual(REAUTH);
  });

  it("refuses a verified_at 5 minutes in the future", async () => {
    const id = await insertSession({
      verifiedAt: new Date(NOW.getTime() + 5 * MIN),
    });
    expect(await requireRecentAuth(id, NOW)).toEqual(REAUTH);
  });

  it("markSessionVerified makes one session ok and leaves the user's other session stale", async () => {
    const marked = await insertSession({ verifiedAt: null });
    const other = await insertSession({ verifiedAt: null });

    await markSessionVerified(marked, NOW);

    expect(await requireRecentAuth(marked, NOW)).toEqual({ ok: true });
    expect(await requireRecentAuth(other, NOW)).toEqual(REAUTH);
    expect(await verifiedAtOf(marked)).toEqual(NOW);
    expect(await verifiedAtOf(other)).toBeNull();
  });
});

describe("isSignInPath", () => {
  const signInMode = { twoFactor: true, sessionToken: false };
  const enableMode = { twoFactor: false, sessionToken: true };

  it.each([
    "/sign-in/email",
    "/sign-in/social",
    "/sign-up/email",
    "/callback/:id",
    "/sso/callback/:providerId",
    "/sso/callback",
    "/sso/saml2/sp/acs/:providerId",
    "/passkey/verify-authentication",
    "/device/token",
  ])("%s is a sign-in", (path) => {
    expect(isSignInPath(path)).toBe(true);
  });

  it.each([
    // Rotations of an existing session.
    "/change-password",
    "/two-factor/enable",
    "/two-factor/disable",
    "/passkey/verify-registration",
    // Not loaded or not reachable in our config.
    "/admin/impersonate-user",
    "/verify-email",
    "/two-factor/verify-otp",
    // Concrete URLs never reach the hook: it sees the route template.
    "/callback/google",
    "/sso/callback/acme",
  ])("%s is not a sign-in", (path) => {
    expect(isSignInPath(path)).toBe(false);
  });

  it("is not a sign-in without a path (internal calls)", () => {
    expect(isSignInPath(undefined)).toBe(false);
    expect(isSignInPath("")).toBe(false);
  });

  it.each(["/two-factor/verify-totp", "/two-factor/verify-backup-code"])(
    "%s is a sign-in only with the two-factor cookie and no session cookie",
    (path) => {
      expect(isSignInPath(path, signInMode)).toBe(true);
      expect(isSignInPath(path, enableMode)).toBe(false);
      // A forged two-factor cookie next to a real session is enable mode.
      expect(isSignInPath(path, { twoFactor: true, sessionToken: true })).toBe(
        false
      );
      expect(
        isSignInPath(path, { twoFactor: false, sessionToken: false })
      ).toBe(false);
      expect(isSignInPath(path)).toBe(false);
    }
  );

  it("covers every SIGN_IN_PATHS entry in the tables above", () => {
    expect([...SIGN_IN_PATHS].sort()).toEqual(
      [
        "/sign-in/email",
        "/sign-in/social",
        "/sign-up/email",
        "/callback/:id",
        "/sso/callback/:providerId",
        "/sso/callback",
        "/sso/saml2/sp/acs/:providerId",
        "/passkey/verify-authentication",
        "/device/token",
        "/two-factor/verify-totp",
        "/two-factor/verify-backup-code",
      ].sort()
    );
  });
});
