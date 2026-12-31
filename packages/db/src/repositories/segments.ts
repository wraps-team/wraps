import { and, asc, desc, eq, ilike, or, sql } from "drizzle-orm";
import { db, escapeIlike } from "../index";
import { contact } from "../schema/contacts";
import { segment } from "../schema/segments";
import { inScope, type TenantScope } from "../tenant-scope";

type DrizzleTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type DbClient = typeof db | DrizzleTransaction;

export type SegmentRecord = typeof segment.$inferSelect;
export type SegmentInsert = typeof segment.$inferInsert & {
  tenantId: string | null;
};
export type SegmentUpdate = Partial<typeof segment.$inferInsert> & {
  /** An update never moves a row to another tenant. */
  tenantId?: never;
};

export type ListSegmentsOptions = {
  limit?: number;
  offset?: number;
  search?: string;
};

export type ListSegmentsResult = {
  segments: SegmentRecord[];
  total: number;
};

/**
 * All of the org's segments, newest first. With no options this reproduces
 * the dashboard's original unpaginated query exactly — callers that never
 * pass `limit`/`offset` get every row, in the same order, with no LIMIT
 * clause added.
 *
 * Returns rows only — `memberCount` on each row is the cached column, never
 * the live sendable count. Callers must overlay `countRecipientsBySegment`
 * themselves; see the header comment in `apps/web/src/actions/segments.ts`
 * for why the cached column must never reach a response unmodified.
 */
export async function listSegmentsForOrg(
  scope: TenantScope,
  options?: ListSegmentsOptions,
  dbClient: DbClient = db
): Promise<ListSegmentsResult> {
  const conditions = [inScope(segment, scope)];

  if (options?.search) {
    const search = `%${escapeIlike(options.search)}%`;
    conditions.push(sql`${segment.name} ILIKE ${search}`);
  }

  // biome-ignore lint/plugin: the org predicate built above is always the first entry in `conditions` — the plugin can't trace `inScope` through the `...conditions` spread.
  const [countResult] = await dbClient
    .select({ count: sql<number>`count(*)::int` })
    .from(segment)
    .where(and(...conditions));

  const total = countResult?.count ?? 0;

  // biome-ignore lint/plugin: the org predicate built above is always the first entry in `conditions` — the plugin can't trace `inScope` through the `...conditions` spread.
  const baseQuery = dbClient
    .select()
    .from(segment)
    .where(and(...conditions))
    .orderBy(desc(segment.createdAt));

  const segments =
    options?.limit === undefined && options?.offset === undefined
      ? await baseQuery
      : await baseQuery
          .limit(options?.limit ?? total)
          .offset(options?.offset ?? 0);

  return { segments, total };
}

/**
 * What a picker shows of the scope's segments, by name: at most `limit` of
 * them, or all without it. `memberCount` is the stored number, not a live count.
 */
export async function listSegmentNames(
  scope: TenantScope,
  limit?: number,
  dbClient: DbClient = db
) {
  const segments = dbClient
    .select({
      id: segment.id,
      name: segment.name,
      description: segment.description,
      memberCount: segment.memberCount,
    })
    .from(segment)
    .where(inScope(segment, scope))
    .orderBy(asc(segment.name));
  return limit === undefined ? segments : segments.limit(limit);
}

/** The scope's segments whose name or description contains the term, at most `limit`, in no order. */
export async function searchSegments(
  scope: TenantScope,
  term: string,
  limit: number,
  dbClient: DbClient = db
) {
  const pattern = `%${escapeIlike(term)}%`;
  return dbClient
    .select({
      id: segment.id,
      name: segment.name,
      description: segment.description,
      memberCount: segment.memberCount,
    })
    .from(segment)
    .where(
      and(
        inScope(segment, scope),
        or(ilike(segment.name, pattern), ilike(segment.description, pattern))
      )
    )
    .limit(limit);
}

export async function findSegment(
  id: string,
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<SegmentRecord | null> {
  const [row] = await dbClient
    .select()
    .from(segment)
    .where(and(eq(segment.id, id), inScope(segment, scope)))
    .limit(1);

  return row ?? null;
}

export async function insertSegment(
  data: SegmentInsert,
  dbClient: DbClient = db
): Promise<SegmentRecord> {
  const [row] = await dbClient.insert(segment).values(data).returning();

  if (!row) {
    throw new Error("Failed to insert segment");
  }

  return row;
}

/** Inserts every row or none, and returns them in the order given. */
export async function insertSegments(
  rows: SegmentInsert[],
  dbClient: DbClient = db
): Promise<SegmentRecord[]> {
  return dbClient.insert(segment).values(rows).returning();
}

export async function updateSegmentFields(
  id: string,
  scope: TenantScope,
  fields: Partial<SegmentUpdate>,
  dbClient: DbClient = db
): Promise<SegmentRecord | null> {
  const [row] = await dbClient
    .update(segment)
    .set(fields)
    .where(and(eq(segment.id, id), inScope(segment, scope)))
    .returning();

  return row ?? null;
}

export async function deleteSegmentRow(
  id: string,
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<boolean> {
  const result = await dbClient
    .delete(segment)
    .where(and(eq(segment.id, id), inScope(segment, scope)))
    .returning({ id: segment.id });

  return result.length > 0;
}

/**
 * Distinct top-level keys across every contact's `properties` JSON for this
 * org — how the segment builder offers "Custom Property" filters without a
 * property registry.
 */
export async function listContactPropertyKeys(
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<string[]> {
  const rows = await dbClient.execute<{ key: string }>(
    sql`SELECT DISTINCT json_object_keys(${contact.properties}) AS key
        FROM ${contact}
        WHERE ${inScope(contact, scope)}
          AND ${contact.properties} IS NOT NULL`
  );

  return rows.rows.map((r) => r.key).sort();
}
