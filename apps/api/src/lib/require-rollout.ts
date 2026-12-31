import { orgInRollout, type Rollout } from "@wraps/auth/rollout";
import { getAuth } from "../middleware/auth";
import { type ApiErrorBody, notFoundBody } from "./error-handler";

export type RolloutGate = { ok: true } | { ok: false; body: ApiErrorBody };

/**
 * Gate a route on a rollout (`@wraps/auth/rollout`): the org-ID allowlist for
 * unreleased work, not the plan gate in `org-features.ts`.
 *
 * The org comes from the auth context (session or API key), never from the
 * request. When the org is not in the rollout this sets 404 on `ctx.set` and
 * returns `{ ok: false, body }`; the caller returns `body`.
 *
 * The body is the one an unmatched route gets: `handleApiError` builds it with
 * `notFoundBody(requestId)`, and on an unmatched path the app's root derive
 * never runs, so that `requestId` is undefined. Passing the request's own
 * `requestId` here would add a field the unknown-route body lacks and reveal
 * the route. `require-rollout-app.test.ts` checks both answers are
 * byte-identical against the real app, so it fails if either side changes.
 *
 * Call it first in the handler, before `requirePermission`, or a disallowed
 * caller gets a 403 that reveals the route. Schema validation (422) and
 * authentication (401) run before any handler, so the 404 hides the route
 * only from authenticated callers that send valid input; a refused org can
 * still see those statuses where an unknown path gives 404. Other
 * differences (`templates-ops-db.test.ts` pins the first two):
 * - a malformed JSON body gets Elysia's 400 `MALFORMED_REQUEST` on a real
 *   route, where an unknown path gets 404;
 * - on a route group that uses `rateLimitMiddleware`, a refused 404 carries
 *   the `x-ratelimit-*` headers whenever the DynamoDB limiter answers; an
 *   unknown path has none;
 * - the same middleware answers 429 (`middleware/rate-limit.ts`, the minute
 *   and daily checks) to a refused org over its plan limit, before the
 *   handler runs, where an unknown path is still 404;
 * - a `HEAD` request on a hidden `GET` route gets a `content-length` header,
 *   which an unknown path doesn't;
 * - `GET /v1/templates/library` used to fall to `GET /v1/templates/:id` and
 *   answer `Template not found`; a refused org now gets the unknown-route
 *   `Not found`, so it can tell the route exists (a route name, no data;
 *   `templates-library-db.test.ts` pins it).
 */
export function requireRollout(ctx: unknown, rollout: Rollout): RolloutGate {
  if (orgInRollout(getAuth(ctx).organizationId, rollout)) {
    return { ok: true };
  }
  (ctx as { set: { status: number } }).set.status = 404;
  return { ok: false, body: notFoundBody(undefined) };
}
