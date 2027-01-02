import { and, asc, desc, eq, ilike, inArray, ne, or } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { db, escapeIlike } from "../index";
import { topic } from "../schema/contacts";
import type { FilterCondition } from "../schema/segments";
import { listTopicFilters, type TopicFilter } from "../segment-condition";
import { inScope, type TenantScope } from "../tenant-scope";
import type { DbClient } from "./contacts";

export type TopicRecord = typeof topic.$inferSelect;
export type TopicInsert = typeof topic.$inferInsert & {
  tenantId: string | null;
};
export type TopicUpdate = Omit<
  PgUpdateSetSource<typeof topic>,
  "id" | "organizationId" | "tenantId"
> & {
  /** An update never moves a row to another tenant. */
  tenantId?: never;
};

const WITH_CREATOR = {
  createdByUser: { columns: { id: true, name: true, email: true } },
} as const;

/** The scope's topics with who created each, newest first. */
export async function listTopicsWithCreator(scope: TenantScope) {
  return db.query.topic.findMany({
    where: inScope(topic, scope),
    with: WITH_CREATOR,
    orderBy: [desc(topic.createdAt)],
  });
}

/**
 * What a picker shows of the scope's topics, by name: at most `limit` of them,
 * or all without it.
 */
export async function listTopicNames(
  scope: TenantScope,
  limit?: number,
  dbClient: DbClient = db
) {
  const topics = dbClient
    .select({
      id: topic.id,
      name: topic.name,
      description: topic.description,
    })
    .from(topic)
    .where(inScope(topic, scope))
    .orderBy(asc(topic.name));
  return limit === undefined ? topics : topics.limit(limit);
}

export type PublicTopic = Pick<
  TopicRecord,
  "id" | "name" | "description" | "doubleOptIn"
>;

/** The scope's topics that the preference page shows, in no particular order. */
export async function listPublicTopics(
  scope: TenantScope
): Promise<PublicTopic[]> {
  return db
    .select({
      id: topic.id,
      name: topic.name,
      description: topic.description,
      doubleOptIn: topic.doubleOptIn,
    })
    .from(topic)
    .where(and(inScope(topic, scope), eq(topic.public, true)));
}

/** The scope's topics whose name or description contains the term, at most `limit`, in no order. */
export async function searchTopics(
  scope: TenantScope,
  term: string,
  limit: number,
  dbClient: DbClient = db
) {
  const pattern = `%${escapeIlike(term)}%`;
  return dbClient
    .select({
      id: topic.id,
      name: topic.name,
      description: topic.description,
    })
    .from(topic)
    .where(
      and(
        inScope(topic, scope),
        or(ilike(topic.name, pattern), ilike(topic.description, pattern))
      )
    )
    .limit(limit);
}

export async function findTopicWithCreator(id: string, scope: TenantScope) {
  return db.query.topic.findFirst({
    where: and(eq(topic.id, id), inScope(topic, scope)),
    with: WITH_CREATOR,
  });
}

export async function findTopic(
  id: string,
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<TopicRecord | null> {
  const [row] = await dbClient
    .select()
    .from(topic)
    .where(and(eq(topic.id, id), inScope(topic, scope)))
    .limit(1);
  return row ?? null;
}

/** The ids of `ids` that aren't topics of the scope, in the order given. */
export async function listMissingTopicIds(
  scope: TenantScope,
  ids: string[],
  dbClient: DbClient = db
): Promise<string[]> {
  if (ids.length === 0) {
    return [];
  }
  const found = await dbClient
    .select({ id: topic.id })
    .from(topic)
    .where(and(inScope(topic, scope), inArray(topic.id, ids)));
  const known = new Set(found.map(({ id }) => id));
  return ids.filter((id) => !known.has(id));
}

/**
 * What to tell the caller when a segment's condition names a topic that isn't
 * in the scope, or null. Run `validateCondition` first.
 *
 * `stored` is the condition that is being replaced. A topic that is gone may
 * stay where it is, so the segment can still be edited. It may not change its
 * operator: `notHasTopic` with a topic that is gone matches everyone.
 */
export async function findConditionTopicError(
  scope: TenantScope,
  condition: FilterCondition,
  stored?: FilterCondition
): Promise<string | null> {
  const key = ({ operator, topicId }: TopicFilter) => `${operator}:${topicId}`;
  const kept = new Set(stored ? listTopicFilters(stored).map(key) : []);
  const ids = new Set<string>();
  for (const filter of listTopicFilters(condition)) {
    if (typeof filter.topicId !== "string") {
      return "A topic filter needs the id of a topic";
    }
    if (!kept.has(key(filter))) {
      ids.add(filter.topicId);
    }
  }
  const [missing] = await listMissingTopicIds(scope, [...ids]);
  return missing === undefined
    ? null
    : `This filter names a topic that doesn't exist: ${missing}`;
}

/** `exceptId` leaves out the topic that is being given the slug. */
export async function findTopicBySlug(
  slug: string,
  scope: TenantScope,
  exceptId?: string
): Promise<TopicRecord | null> {
  const [row] = await db
    .select()
    .from(topic)
    .where(
      and(
        inScope(topic, scope),
        eq(topic.slug, slug),
        exceptId === undefined ? undefined : ne(topic.id, exceptId)
      )
    )
    .limit(1);
  return row ?? null;
}

export async function insertTopic(
  data: TopicInsert,
  dbClient: DbClient = db
): Promise<TopicRecord> {
  const [row] = await dbClient.insert(topic).values(data).returning();
  if (!row) {
    throw new Error("Failed to insert topic");
  }
  return row;
}

export async function updateTopicFields(
  id: string,
  scope: TenantScope,
  fields: TopicUpdate,
  dbClient: DbClient = db
): Promise<void> {
  await dbClient
    .update(topic)
    .set(fields)
    .where(and(eq(topic.id, id), inScope(topic, scope)));
}

/** Its subscriptions go with it (`contact_topic` cascades). */
export async function deleteTopic(
  id: string,
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<void> {
  await dbClient
    .delete(topic)
    .where(and(eq(topic.id, id), inScope(topic, scope)));
}
