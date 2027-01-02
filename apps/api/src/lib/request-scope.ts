import { orgInRollout } from "@wraps/auth/rollout";
import { ownScope, type Tenant, type TenantScope } from "@wraps/db";
import { getAuth } from "../middleware/auth";
import { getTenantParam } from "../middleware/tenant-param";
import { getTenantForOrg } from "../services/tenants";
import { nameSchema } from "./tenant-name";

export type RequestScope =
  | {
      ok: true;
      scope: TenantScope;
      /** The tenant the request names, or null for the organization's own rows. */
      tenant: Tenant | null;
      /** Whether the organization is in the `tenants` rollout. */
      inRollout: boolean;
    }
  | { ok: false; body: { error: string } };

/**
 * Whose rows a request works on: those of the tenant in `?tenant=<name>`, or
 * the organization's own. Needs the `tenantParam` plugin on the route group.
 *
 * Call it right after `requirePermission`, and use its scope for everything
 * after. A `tenant` that can't be used is refused and never ignored, so a
 * tenant's data can't end up in the organization's own list. On a refusal it
 * sets the status on `ctx.set`; the caller returns `body`.
 */
export async function requestScope(ctx: unknown): Promise<RequestScope> {
  const { query, inBody, inRows } = getTenantParam(ctx);
  const { organizationId } = getAuth(ctx);
  const inRollout = orgInRollout(organizationId, "tenants");

  // Outside the rollout a row may have any key, and an unknown one is ignored.
  if (query.length === 0 && !inBody && !(inRollout && inRows)) {
    return {
      ok: true,
      scope: ownScope(organizationId),
      tenant: null,
      inRollout,
    };
  }

  const refuse = (status: number, error: string): RequestScope => {
    (ctx as { set: { status?: number | string } }).set.status = status;
    return { ok: false, body: { error } };
  };
  if (!inRollout) {
    return refuse(
      400,
      `Tenants aren't enabled for this organization, so "tenant" can't be used.`
    );
  }
  if (inBody) {
    return refuse(400, `Pass "tenant" in the query string, not in the body.`);
  }
  if (inRows) {
    return refuse(
      400,
      `Pass "tenant" in the query string, once for the whole request, not in a row.`
    );
  }
  const name = nameSchema.safeParse(query[0]);
  if (query.length > 1 || !name.success) {
    return refuse(
      400,
      `"tenant" must be one tenant's name: 1 to 64 letters, digits, hyphens or underscores.`
    );
  }
  const found = await getTenantForOrg(organizationId, name.data);
  if (!found.ok) {
    return refuse(found.status, found.error);
  }
  return {
    ok: true,
    scope: { organizationId, tenantId: found.tenant.id },
    tenant: found.tenant,
    inRollout,
  };
}

/**
 * The text of a 404 for an id that isn't in the scope. A caller that has
 * tenants and named none may have forgotten to. The text is the same whether
 * the id is a tenant's or nobody's.
 */
export function notInScope(
  requested: Extract<RequestScope, { ok: true }>,
  error: string
): string {
  return requested.inRollout && !requested.tenant
    ? `${error}. If it belongs to a tenant, pass "tenant".`
    : error;
}
