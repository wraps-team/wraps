import { orgInRollout, type Rollout } from "@wraps/auth/rollout";
import { notFound } from "next/navigation";

/**
 * Gate a page, layout or route handler on a rollout (`@wraps/auth/rollout`):
 * renders the 404 page, or serves a 404 from a route handler, when the org is
 * not in it, so a gated route looks like one that does not exist.
 *
 * `notFound()` works by throwing, and a `try/catch` around it swallows the
 * 404. Call this outside any `try/catch`, or make `unstable_rethrow(error)`
 * the first line of the `catch`. That rules out `orgAction` handlers, whose
 * wrapper catches every throw: there, check
 * `orgInRollout(ctx.organizationId, rollout)` and return a failure instead.
 *
 * `organizationId` must come from the session's org, resolved server-side
 * (`getOrganizationWithDashboardData` for a slug, or `verifyOrgAccess`), never
 * from the request body, search params or a client prop. Server-only: the
 * allowlist variable has no `NEXT_PUBLIC_` twin, so the client cannot read it.
 */
export function requireRollout(organizationId: string, rollout: Rollout): void {
  if (!orgInRollout(organizationId, rollout)) {
    notFound();
  }
}
