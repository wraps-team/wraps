import { type AnyColumn, and, eq, type SQL, sql } from "drizzle-orm";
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
 * A tenant's rows use `=`. The organization's own rows use `case when
 * tenant_id is null then true else false end`, which has the same result as
 * `IS NULL`. Without statistics for `tenant_id`, Postgres guesses that `IS NULL`
 * keeps almost no rows and picks a plan that takes minutes on a large table;
 * the `case` makes it guess a half, which avoids those plans. A partial index
 * serves it only when its `WHERE` holds the same expression: the four
 * `*_unique_own_*` indexes (email, phone, external id, topic slug) do, so a
 * change to the `case` here needs the same change in each of them. An index
 * `WHERE tenant_id IS NULL` can't serve it.
 * Don't simplify it back to `IS NULL`, and don't use `IS NOT DISTINCT FROM`.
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
    tenantId === null
      ? sql`case when ${table.tenantId} is null then true else false end`
      : eq(table.tenantId, tenantId)
  ) as SQL;
}

/**
 * The scope of a `contact_event` or `workflow_execution` row, or of a
 * `message_send` row that is read for one contact. They have no `tenant_id` of
 * their own: their scope is their contact's. The query keeps its own
 * `organization_id` condition as well.
 *
 * A query that already joins `contact` can put `inScope(contact, scope)` in the
 * join instead. `listWorkflowExecutions`, `listRecentWorkflowExecutions` and the
 * step figures of a workflow do neither: they scope their rows with a condition
 * on the workflow, and a selected contact with a column.
 *
 * Pass the id instead of the column when the query is about one contact. The
 * condition then names no column of the query, so Postgres evaluates it once.
 * With the column it looks a contact up for every row, and with statistics from
 * before the table grew, each lookup read all contacts of the scope. The `case`
 * keeps Postgres from doing that for the one lookup too: it can only use the id.
 */
export function contactInScope(
  contactId: AnyColumn | string,
  scope: TenantScope
): SQL {
  const contactScope = inScope(contact, scope);
  const condition =
    typeof contactId === "string"
      ? sql`case when ${contactScope} then true else false end`
      : contactScope;
  return sql`exists (select 1 from ${contact} where ${contact.id} = ${contactId} and ${condition})`;
}
