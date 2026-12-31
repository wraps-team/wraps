import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "../index";
import { batchSend } from "../schema/batch";
import { contact, topic } from "../schema/contacts";
import { segment } from "../schema/segments";
import { type NewTenant, type Tenant, tenant } from "../schema/tenants";
import { workflow } from "../schema/workflows";
import { inScope, type TenantScope } from "../tenant-scope";
import type { DbClient } from "./contacts";

/** The columns a caller sets. The rest say which tenant it is, or when. */
export type TenantFields = Partial<
  Pick<
    NewTenant,
    | "displayName"
    | "logo"
    | "brandColor"
    | "defaultFrom"
    | "defaultFromName"
    | "defaultReplyTo"
    | "defaultAwsAccountId"
  >
>;

/** Null when the organization has a tenant with this name, deleted or not. */
export async function insertTenant(
  values: TenantFields & { organizationId: string; name: string },
  dbClient: DbClient = db
): Promise<Tenant | null> {
  const [row] = await dbClient
    .insert(tenant)
    .values(values)
    .onConflictDoNothing({ target: [tenant.organizationId, tenant.name] })
    .returning();
  return row ?? null;
}

export async function findTenantByName(
  organizationId: string,
  name: string,
  dbClient: DbClient = db
): Promise<Tenant | null> {
  const [row] = await dbClient
    .select()
    .from(tenant)
    .where(
      and(
        eq(tenant.organizationId, organizationId),
        eq(tenant.name, name),
        isNull(tenant.deletedAt)
      )
    )
    .limit(1);
  return row ?? null;
}

/** For creating and restoring: everywhere else a deleted tenant is unknown. */
export async function findTenantByNameIncludingDeleted(
  organizationId: string,
  name: string,
  dbClient: DbClient = db
): Promise<Tenant | null> {
  const [row] = await dbClient
    .select()
    .from(tenant)
    .where(
      and(eq(tenant.organizationId, organizationId), eq(tenant.name, name))
    )
    .limit(1);
  return row ?? null;
}

/**
 * The live tenant, locked `FOR UPDATE` until `tx` ends.
 *
 * A row that joins a tenant takes a key-share lock on it through the foreign
 * key. So this waits for a row that is being written, and a count after it
 * sees that row.
 *
 * It doesn't stop a later one. An insert that waited for the delete still
 * succeeds, because the foreign key doesn't look at `deleted_at`. So every
 * insert of a tenant's row must call `holdLiveTenant` first, in its own
 * transaction.
 */
export async function lockTenantByName(
  organizationId: string,
  name: string,
  tx: DbClient
): Promise<Tenant | null> {
  const [row] = await tx
    .select()
    .from(tenant)
    .where(
      and(
        eq(tenant.organizationId, organizationId),
        eq(tenant.name, name),
        isNull(tenant.deletedAt)
      )
    )
    .limit(1)
    .for("update");
  return row ?? null;
}

/**
 * Whether the scope's tenant is live, and if so keeps it live until `tx` ends.
 * Call it first in the transaction that inserts a tenant's row, and insert
 * nothing when it is false. Always true for the organization's own scope.
 *
 * It takes `FOR KEY SHARE`. That works only because a delete takes `FOR UPDATE`
 * first (`lockTenantByName`): the update of `deleted_at` alone takes a weaker
 * lock, which this one doesn't wait for.
 */
export async function holdLiveTenant(
  scope: TenantScope,
  tx: DbClient
): Promise<boolean> {
  if (scope.tenantId === null) {
    return true;
  }
  const rows = await tx
    .select({ id: tenant.id })
    .from(tenant)
    .where(
      and(
        eq(tenant.organizationId, scope.organizationId),
        eq(tenant.id, scope.tenantId),
        isNull(tenant.deletedAt)
      )
    )
    .limit(1)
    .for("key share");
  return rows.length > 0;
}

/**
 * The organization's live tenants, newest first. Fetches one row more than
 * `limit`, so the caller can see whether there is a next page.
 *
 * A cursor (`encodeCursor`) holds milliseconds and Postgres stores
 * microseconds. Comparing the stored value would skip the other rows of the
 * cursor's millisecond, so this orders and compares by the millisecond.
 */
export async function listTenants(
  options: {
    organizationId: string;
    limit: number;
    cursor: { createdAt: Date; id: string } | null;
  },
  dbClient: DbClient = db
): Promise<Tenant[]> {
  const { organizationId, limit, cursor } = options;
  const createdAt = sql`date_trunc('milliseconds', ${tenant.createdAt})`;
  return dbClient
    .select()
    .from(tenant)
    .where(
      and(
        eq(tenant.organizationId, organizationId),
        isNull(tenant.deletedAt),
        cursor
          ? sql`(${createdAt}, ${tenant.id}) < (${cursor.createdAt.toISOString()}::timestamp, ${cursor.id})`
          : undefined
      )
    )
    .orderBy(desc(createdAt), desc(tenant.id))
    .limit(limit + 1);
}

/** Null when the tenant is unknown or deleted. */
export async function updateTenantFields(
  organizationId: string,
  id: string,
  fields: TenantFields,
  dbClient: DbClient = db
): Promise<Tenant | null> {
  const [row] = await dbClient
    .update(tenant)
    .set({ ...fields, updatedAt: new Date() })
    .where(
      and(
        eq(tenant.organizationId, organizationId),
        eq(tenant.id, id),
        isNull(tenant.deletedAt)
      )
    )
    .returning();
  return row ?? null;
}

/** False when the tenant is unknown or already deleted. */
export async function softDeleteTenant(
  organizationId: string,
  id: string,
  tx: DbClient
): Promise<boolean> {
  const now = new Date();
  const rows = await tx
    .update(tenant)
    .set({ deletedAt: now, updatedAt: now })
    .where(
      and(
        eq(tenant.organizationId, organizationId),
        eq(tenant.id, id),
        isNull(tenant.deletedAt)
      )
    )
    .returning({ id: tenant.id });
  return rows.length > 0;
}

/** False when the tenant is unknown or live. */
export async function restoreTenant(
  organizationId: string,
  id: string,
  tx: DbClient
): Promise<boolean> {
  const rows = await tx
    .update(tenant)
    .set({ deletedAt: null, updatedAt: new Date() })
    .where(
      and(
        eq(tenant.organizationId, organizationId),
        eq(tenant.id, id),
        isNotNull(tenant.deletedAt)
      )
    )
    .returning({ id: tenant.id });
  return rows.length > 0;
}

export type TenantRowCounts = {
  contacts: number;
  topics: number;
  segments: number;
  workflows: number;
  draftBroadcasts: number;
  scheduledOrSendingBroadcasts: number;
};

/**
 * The rows that keep a tenant from being deleted. Broadcasts that are
 * completed, failed or cancelled are history and don't count.
 */
export async function countTenantRows(
  organizationId: string,
  tenantId: string,
  tx: DbClient
): Promise<TenantRowCounts> {
  const scope = { organizationId, tenantId };
  const contacts = await tx.$count(contact, inScope(contact, scope));
  const topics = await tx.$count(topic, inScope(topic, scope));
  const segments = await tx.$count(segment, inScope(segment, scope));
  const workflows = await tx.$count(workflow, inScope(workflow, scope));
  const [broadcasts] = await tx
    .select({
      draft: sql<number>`count(*) filter (where ${batchSend.status} = 'draft')::int`,
      scheduledOrSending: sql<number>`count(*) filter (where ${batchSend.status} in ('scheduled', 'queued', 'processing'))::int`,
    })
    .from(batchSend)
    .where(inScope(batchSend, scope));
  return {
    contacts,
    topics,
    segments,
    workflows,
    draftBroadcasts: broadcasts?.draft ?? 0,
    scheduledOrSendingBroadcasts: broadcasts?.scheduledOrSending ?? 0,
  };
}
