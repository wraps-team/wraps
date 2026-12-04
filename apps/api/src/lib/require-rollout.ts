import { orgInRollout, type Rollout } from "@wraps/auth/rollout";
import { getAuth } from "../middleware/auth";

/** The body an unmatched route gets; `normalizeErrorPayload` adds `code`. */
const NOT_FOUND_BODY = { error: "Not found" };

export type RolloutGate = { ok: true } | { ok: false; body: { error: string } };

/**
 * Gate a route on a rollout (`@wraps/auth/rollout`): the org-ID allowlist for
 * unreleased work, not the plan gate in `org-features.ts`.
 *
 * The org comes from the auth context (session or API key), never from the
 * request. When the org is not in the rollout this sets 404 on `ctx.set` and
 * returns `{ ok: false, body }`, the same answer as a route that does not
 * exist; the caller returns `body`. Call it first, before `requirePermission`,
 * or a disallowed caller gets a 403 that reveals the route.
 */
export function requireRollout(ctx: unknown, rollout: Rollout): RolloutGate {
  if (orgInRollout(getAuth(ctx).organizationId, rollout)) {
    return { ok: true };
  }
  (ctx as { set: { status: number } }).set.status = 404;
  return { ok: false, body: NOT_FOUND_BODY };
}
