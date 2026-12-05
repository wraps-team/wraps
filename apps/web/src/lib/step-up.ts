/**
 * Client-side half of step-up auth. Server code lives in `@wraps/auth`
 * (server-only: it imports the database), so the one string the two sides
 * share is repeated here and pinned to the server constant by a test.
 */

/** Same value as `REAUTH_REQUIRED` in `@wraps/auth/step-up/session`. */
export const REAUTH_REQUIRED = "REAUTH_REQUIRED" as const;

/**
 * True when a gated action refused because the session is stale. Two shapes
 * carry it: a server action's `{ success: false, error }` and a better-auth
 * client result's `{ error: { code } }`.
 */
export function isReauthRequired(result: unknown): boolean {
  if (!result || typeof result !== "object") {
    return false;
  }
  const { success, error } = result as { success?: unknown; error?: unknown };
  if (success === false && error === REAUTH_REQUIRED) {
    return true;
  }
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === REAUTH_REQUIRED
  );
}
