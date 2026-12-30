import { type AnyColumn, and, eq, isNull, type SQL, sql } from "drizzle-orm";
import { contact } from "./schema/contacts";

/**
 * Whose rows a query means. `tenantId: null` is the organization's own rows,
 * the ones no tenant owns. It never means "every tenant".
 */
export type TenantScope = {
  organizationId: string;
  tenantId: string | null;
};

/** The organization's own rows. */
export function ownScope(organizationId: string): TenantScope {
  return { organizationId, tenantId: null };
}

/**
 * Same value as `ownScope`, for a caller that doesn't know the row's tenant
 * yet. Replace each use before an organization can have tenants.
 */
export function ownScopeForNow(organizationId: string): TenantScope {
  return ownScope(organizationId);
}

/**
 * The condition that keeps a query inside one scope.
 *
 * Uses `IS NULL` or `=`, never `IS NOT DISTINCT FROM`, which can't use the
 * partial indexes on `tenant_id`.
 */
export function inScope(
  table: { organizationId: AnyColumn; tenantId: AnyColumn },
  scope: TenantScope
): SQL {
  const { organizationId, tenantId } = scope;
  if (!organizationId) {
    throw new Error("A tenant scope needs an organization id");
  }
  if (tenantId !== null && !tenantId) {
    throw new Error(
      "A tenant scope needs a tenant id, or null for the organization's own rows"
    );
  }
  return and(
    eq(table.organizationId, organizationId),
    tenantId === null ? isNull(table.tenantId) : eq(table.tenantId, tenantId)
  ) as SQL;
}

/**
 * The scope of a `contact_event` or `workflow_execution` row, which has no
 * `tenant_id` of its own: the scope of its contact. The query keeps its own
 * `organization_id` condition as well.
 *
 * A query that already joins `contact`, and starts from the contact or from a few
 * rows, can put `inScope(contact, scope)` in the join instead. A list that may
 * read many rows joins the contact by id alone and checks `inScope(contact, scope)`
 * in the selected columns, as `listWorkflowExecutions` does.
 */
export function contactInScope(
  contactIdColumn: AnyColumn,
  scope: TenantScope
): SQL {
  return sql`exists (select 1 from ${contact} where ${contact.id} = ${contactIdColumn} and ${inScope(contact, scope)})`;
}
