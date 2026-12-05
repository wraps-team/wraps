/**
 * Step-up auth: "has this session proved who the user is in the last 10
 * minutes?" Every gated action calls `requireRecentAuth`.
 *
 * Imports only `@wraps/db`, never `../index` or `better-auth`, so `apps/api`
 * can use it without pulling in the auth instance.
 *
 * Session ids are not org data, so these queries are not scoped by
 * organizationId (invariant 4 does not apply).
 */
import { db, eq, session } from "@wraps/db";

export const REAUTH_REQUIRED = "REAUTH_REQUIRED" as const;
export const STEP_UP_WINDOW_MS = 10 * 60 * 1000;
/** A `verified_at` further ahead than this is not clock skew; refuse it. */
const MAX_FUTURE_SKEW_MS = 60 * 1000;

/**
 * better-auth route templates (the hook context's `path`, which is the
 * endpoint's template, not the request URL) whose new session is a real
 * sign-in, so `databaseHooks.session.create.after` stamps `verified_at`.
 * Every other session creation stays stale: `/change-password` with
 * `revokeOtherSessions`, the 2FA enable and disable re-issues, passkey
 * `verify-registration` with `createSession`. Paths of plugins we don't load
 * (magic link, email OTP, username, phone, one-tap, ...) are left out.
 */
export const SIGN_IN_PATHS: readonly string[] = [
  "/sign-in/email", // password sign-in
  "/sign-in/social", // social sign-in with an ID token (no redirect)
  "/sign-up/email", // sign-up creates the first session
  "/callback/:id", // OAuth redirect callback (Google, GitHub)
  "/sso/callback/:providerId", // SSO OIDC callback
  "/sso/callback", // SSO OIDC callback, shared redirect URI
  "/sso/saml2/sp/acs/:providerId", // SSO SAML assertion consumer service
  "/passkey/verify-authentication", // passkey sign-in
  "/device/token", // CLI device-flow login
  // Second-factor completion. Sign-in mode only: see TWO_FACTOR_SIGN_IN_PATHS.
  "/two-factor/verify-totp",
  "/two-factor/verify-backup-code",
];

/**
 * These two also create a session outside sign-in: verify-totp rotates the
 * session when it finishes 2FA enrolment. They count only in sign-in mode,
 * which is better-auth's signed two-factor cookie with no session cookie
 * (better-auth `plugins/two-factor/verify-two-factor.mjs:14-17`).
 *
 * better-auth decides sign-in mode by "no valid session", and we only see
 * whether the session cookie is present. A 2FA sign-in that still carries a
 * dead session cookie therefore stays unstamped. That fails safe (stale, so the
 * user re-verifies) and is rare: the password step expires the session cookie
 * (better-auth `plugins/two-factor/index.mjs:337`).
 */
const TWO_FACTOR_SIGN_IN_PATHS: ReadonlySet<string> = new Set([
  "/two-factor/verify-totp",
  "/two-factor/verify-backup-code",
]);

/** Which better-auth cookies the creating request carried. */
export type SignInCookies = {
  twoFactor: boolean;
  sessionToken: boolean;
};

/**
 * Whether a session created by a request to `path` is a sign-in. No path
 * (an internal call outside an endpoint) is not.
 */
export function isSignInPath(
  path: string | undefined,
  cookies?: SignInCookies
): boolean {
  if (!(path && SIGN_IN_PATHS.includes(path))) {
    return false;
  }
  if (TWO_FACTOR_SIGN_IN_PATHS.has(path)) {
    return cookies?.twoFactor === true && cookies.sessionToken === false;
  }
  return true;
}

export type StepUpResult =
  | { ok: true }
  | { ok: false; error: typeof REAUTH_REQUIRED };

const REAUTH: StepUpResult = { ok: false, error: REAUTH_REQUIRED };

/**
 * Fails closed: a missing id, no row, an expired session, a null
 * `verified_at`, one older than the window, or one more than 60 s in the
 * future all return REAUTH_REQUIRED. Reads the row from the database, never a
 * cookie-cached session.
 */
export async function requireRecentAuth(
  sessionId: string | null | undefined,
  now: Date = new Date()
): Promise<StepUpResult> {
  if (!sessionId) {
    return REAUTH;
  }
  const [row] = await db
    .select({ verifiedAt: session.verifiedAt, expiresAt: session.expiresAt })
    .from(session)
    .where(eq(session.id, sessionId))
    .limit(1);
  if (!row?.verifiedAt || row.expiresAt.getTime() <= now.getTime()) {
    return REAUTH;
  }
  const age = now.getTime() - row.verifiedAt.getTime();
  if (age >= STEP_UP_WINDOW_MS || age < -MAX_FUTURE_SKEW_MS) {
    return REAUTH;
  }
  return { ok: true };
}

/** Record that this session just proved who the user is. */
export async function markSessionVerified(
  sessionId: string,
  at: Date = new Date()
): Promise<void> {
  await db
    .update(session)
    .set({ verifiedAt: at })
    .where(eq(session.id, sessionId));
}
