import { Elysia } from "elysia";

/** What a request says about `tenant`, before the route's schemas strip it. */
export type TenantParam = {
  /** Every `tenant` in the query string. Another spelling is an empty string. */
  query: string[];
  /** The body is an object with a key that matches `LOOKS_LIKE_TENANT` at its top level. */
  inBody: boolean;
  /** A row of a list at the body's top level has such a key itself. */
  inRows: boolean;
};

/** `tenant` in another spelling: `Tenant`, `tenant[]`, `tenant[0]`. */
const LOOKS_LIKE_TENANT = /^tenant(\[.*\])?$/i;

const namesTenant = (value: unknown): boolean =>
  typeof value === "object" &&
  value !== null &&
  Object.keys(value).some((key) => LOOKS_LIKE_TENANT.test(key));

/**
 * Records `tenant` for `requestScope` (`lib/request-scope.ts`), which decides
 * what it means. Elysia drops a field that a route's schema doesn't name, so a
 * handler alone can't tell that the caller sent one.
 *
 * Use it on every route group whose handlers call `requestScope`. It runs
 * before the 401 check, and in a group without a plan gate also for a request
 * that then gets a 401, so it looks nothing up.
 */
export const tenantParam = new Elysia({ name: "tenant-param" }).derive(
  { as: "scoped" },
  ({ request, body }): { tenantParam: TenantParam } => ({
    tenantParam: {
      // Another spelling counts as an empty name, which `requestScope` refuses.
      query: [...new URL(request.url).searchParams]
        .filter(([key]) => LOOKS_LIKE_TENANT.test(key))
        .map(([key, value]) => (key === "tenant" ? value : "")),
      inBody: namesTenant(body),
      inRows:
        typeof body === "object" &&
        body !== null &&
        Object.values(body).some(
          (rows) => Array.isArray(rows) && rows.some(namesTenant)
        ),
    },
  })
);

/** Throws in a route group without the plugin: never assume no `tenant`. */
export function getTenantParam(ctx: unknown): TenantParam {
  const param = (ctx as { tenantParam?: TenantParam }).tenantParam;
  if (!param) {
    throw new Error(
      "getTenantParam() called in a route group that doesn't use tenantParam"
    );
  }
  return param;
}
