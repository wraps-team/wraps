import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { db } from "../index";
import { contact, contactTopic, topic } from "../schema/contacts";
import { inScope, type TenantScope } from "../tenant-scope";
import type { DbClient } from "./contacts";

// `contact_topic` has no organization or tenant column, so every read and
// write here checks both the contact and the topic in the scope.

export type ContactTopicLink = {
  topicId: string;
  topicName: string;
  status: string;
  subscribedAt: Date | null;
  confirmedAt: Date | null;
};

/** A contact's subscriptions, whatever their status unless `filters` says so. */
export async function listContactTopics(
  contactId: string,
  scope: TenantScope,
  filters: { status?: string; topicIds?: string[] } = {}
): Promise<ContactTopicLink[]> {
  const conditions = [eq(contactTopic.contactId, contactId)];
  if (filters.status) {
    conditions.push(eq(contactTopic.status, filters.status));
  }
  if (filters.topicIds) {
    conditions.push(inArray(contactTopic.topicId, filters.topicIds));
  }

  return db
    .select({
      topicId: contactTopic.topicId,
      topicName: topic.name,
      status: contactTopic.status,
      subscribedAt: contactTopic.subscribedAt,
      confirmedAt: contactTopic.confirmedAt,
    })
    .from(contactTopic)
    .innerJoin(
      contact,
      and(eq(contact.id, contactTopic.contactId), inScope(contact, scope))
    )
    .innerJoin(
      topic,
      and(eq(topic.id, contactTopic.topicId), inScope(topic, scope))
    )
    .where(and(...conditions));
}

export type ContactTopicStatuses = {
  contactId: string;
  topics: { topicId: string; status: string }[];
};

/**
 * Which of the contacts the scope has, each with its topics of the scope and
 * the status of each. A contact without topics has an empty list.
 */
export async function listTopicStatuses(
  scope: TenantScope,
  contactIds: string[],
  dbClient: DbClient = db
): Promise<ContactTopicStatuses[]> {
  if (contactIds.length === 0) return [];
  const rows = await dbClient
    .select({
      contactId: contact.id,
      topicId: topic.id,
      status: contactTopic.status,
    })
    .from(contact)
    .leftJoin(contactTopic, eq(contactTopic.contactId, contact.id))
    .leftJoin(
      topic,
      and(eq(topic.id, contactTopic.topicId), inScope(topic, scope))
    )
    .where(and(inScope(contact, scope), inArray(contact.id, contactIds)));

  const topicsByContact = new Map<string, ContactTopicStatuses["topics"]>();
  for (const { contactId, topicId, status } of rows) {
    const topics = topicsByContact.get(contactId) ?? [];
    topicsByContact.set(contactId, topics);
    // Without a topic id, the contact has no topics or this one is another scope's.
    if (topicId !== null && status !== null) {
      topics.push({ topicId, status });
    }
  }
  return [...topicsByContact].map(([contactId, topics]) => ({
    contactId,
    topics,
  }));
}

export type TopicSubscriber = {
  contactId: string;
  email: string | null;
  status: string;
  subscribedAt: Date | null;
  unsubscribedAt: Date | null;
};

/**
 * One page of a topic's subscribers, and how many there are in all.
 *
 * The topic's condition names no column of the link, so Postgres evaluates it
 * once. The contact is joined by id alone, and the `case` around its condition
 * keeps Postgres from starting at all contacts of the scope: with old
 * statistics it read them again for each link, and a topic with 100,000
 * subscribers took more than a minute.
 */
export async function listTopicSubscribers(
  topicId: string,
  scope: TenantScope,
  options: { page: number; pageSize: number; status?: string }
): Promise<{ subscribers: TopicSubscriber[]; total: number }> {
  const { page, pageSize, status } = options;

  const contactJoin = eq(contact.id, contactTopic.contactId);
  const where = and(
    eq(contactTopic.topicId, topicId),
    status ? eq(contactTopic.status, status) : undefined,
    sql`exists (select 1 from ${topic} where ${topic.id} = ${topicId} and ${inScope(topic, scope)})`,
    sql`case when ${inScope(contact, scope)} then true else false end`
  );

  const [totalResult] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(contactTopic)
    .innerJoin(contact, contactJoin)
    .where(where);

  const subscribers = await db
    .select({
      contactId: contact.id,
      email: contact.email,
      status: contactTopic.status,
      subscribedAt: contactTopic.subscribedAt,
      unsubscribedAt: contactTopic.unsubscribedAt,
    })
    .from(contactTopic)
    .innerJoin(contact, contactJoin)
    .where(where)
    // Deterministic page order: subscribe time, then contact id as the
    // tie-break (the (contactId, topicId) primary key makes contactId unique
    // within one topic). Without this, rows can repeat or be skipped across pages.
    .orderBy(asc(contactTopic.subscribedAt), asc(contactTopic.contactId))
    .limit(pageSize)
    .offset((page - 1) * pageSize);

  return { subscribers, total: totalResult?.count ?? 0 };
}

/** How many of the contacts are `subscribed` to at least one of the topics. */
export async function countSubscribedContacts(
  scope: TenantScope,
  contactIds: string[],
  topicIds: string[]
): Promise<number> {
  if (contactIds.length === 0 || topicIds.length === 0) return 0;
  const [result] = await db
    .select({
      count: sql<number>`count(distinct ${contactTopic.contactId})::int`,
    })
    .from(contactTopic)
    .innerJoin(
      contact,
      and(eq(contact.id, contactTopic.contactId), inScope(contact, scope))
    )
    .innerJoin(
      topic,
      and(eq(topic.id, contactTopic.topicId), inScope(topic, scope))
    )
    .where(
      and(
        inArray(contact.id, contactIds),
        inArray(topic.id, topicIds),
        eq(contactTopic.status, "subscribed")
      )
    );
  return result?.count ?? 0;
}

/** One row of `contact_topic`, by its key. */
export type ContactTopicKey = { contactId: string; topicId: string };

export type ContactTopicInsert = ContactTopicKey & {
  status: string;
  /** Missing: now. `null` stays `null`. */
  subscribedAt?: Date | null;
  confirmedAt?: Date | null;
};

/**
 * What an insert does with a contact that already has the topic:
 * - `throw`: fails with the primary key's error, see `isContactTopicConflict`.
 * - `ignore`: leaves the existing row as it is.
 * - `resubscribe`: makes it `subscribed`, also when it was `unsubscribed`.
 */
export type ContactTopicConflict = "throw" | "ignore" | "resubscribe";

/**
 * Links contacts to topics and returns the links it wrote. A row whose contact
 * or topic is outside the scope is left out, except with `throw`, which writes
 * every row or none.
 */
export async function insertContactTopics(
  scope: TenantScope,
  rows: ContactTopicInsert[],
  onConflict: ContactTopicConflict,
  dbClient: DbClient = db
): Promise<ContactTopicKey[]> {
  if (rows.length === 0) return [];

  const given = rows.map((row, position) => {
    const subscribedAt =
      row.subscribedAt === undefined
        ? sql`now()`
        : sql.param(row.subscribedAt, contactTopic.subscribedAt);
    const confirmedAt = sql.param(
      row.confirmedAt ?? null,
      contactTopic.confirmedAt
    );
    return sql`(${row.contactId}::text, ${row.topicId}::text, ${row.status}::text, ${subscribedAt}::timestamp, ${confirmedAt}::timestamp, ${sql.raw(String(position))})`;
  });
  const allOrNone =
    onConflict === "throw"
      ? sql`where (select count(*) from allowed) = ${rows.length}`
      : sql``;

  // The insert names every column in the order of the schema, so the select
  // has the same order: `unsubscribed_at` comes before `confirmed_at`.
  const insert = dbClient.insert(contactTopic).select(sql`
    with given (contact_id, topic_id, status, subscribed_at, confirmed_at, position) as (
      values ${sql.join(given, sql`, `)}
    ), allowed as (
      select given.* from given
      join ${contact} on ${contact.id} = given.contact_id and ${inScope(contact, scope)}
      join ${topic} on ${topic.id} = given.topic_id and ${inScope(topic, scope)}
    )
    select contact_id, topic_id, status, subscribed_at, null::timestamp, confirmed_at
    from allowed
    ${allOrNone}
    order by position
  `);

  const target = [contactTopic.contactId, contactTopic.topicId];
  const resolved = {
    throw: () => insert,
    ignore: () => insert.onConflictDoNothing({ target }),
    resubscribe: () =>
      insert.onConflictDoUpdate({
        target,
        set: {
          status: "subscribed",
          subscribedAt: sql`excluded.subscribed_at`,
          unsubscribedAt: null,
        },
      }),
  }[onConflict]();

  const written = await resolved.returning({
    contactId: contactTopic.contactId,
    topicId: contactTopic.topicId,
  });
  if (onConflict === "throw" && written.length === 0) {
    throw new Error("A contact or topic is outside the scope");
  }
  return written;
}

export type ContactTopicTarget = {
  contactIds: string[];
  /** `all`: every topic of the scope that these contacts have. */
  topicIds: string[] | "all";
  /** Only the links whose status is, or is not, this one. */
  status?: { is: string } | { isNot: string };
};

/** A key that is missing leaves its column as it is; `null` clears it. */
export type ContactTopicUpdate = {
  status: string;
  subscribedAt?: Date | null;
  confirmedAt?: Date | null;
  unsubscribedAt?: Date | null;
};

/** Changes the links of the contacts and returns the ones it changed. */
export async function updateContactTopics(
  scope: TenantScope,
  target: ContactTopicTarget,
  values: ContactTopicUpdate,
  dbClient: DbClient = db
): Promise<ContactTopicKey[]> {
  const { contactIds, topicIds, status } = target;
  if (contactIds.length === 0 || topicIds.length === 0) return [];

  return dbClient
    .update(contactTopic)
    .set(values)
    .where(
      and(
        sql`${contactTopic.contactId} in (select ${contact.id} from ${contact} where ${and(inArray(contact.id, contactIds), inScope(contact, scope))})`,
        sql`${contactTopic.topicId} in (select ${topic.id} from ${topic} where ${and(topicIds === "all" ? undefined : inArray(topic.id, topicIds), inScope(topic, scope))})`,
        status && "is" in status
          ? eq(contactTopic.status, status.is)
          : undefined,
        status && "isNot" in status
          ? ne(contactTopic.status, status.isNot)
          : undefined
      )
    )
    .returning({
      contactId: contactTopic.contactId,
      topicId: contactTopic.topicId,
    });
}

/** Deletes every link of the contact and returns the ones it deleted. */
export async function deleteContactTopics(
  scope: TenantScope,
  contactId: string,
  dbClient: DbClient = db
): Promise<ContactTopicKey[]> {
  return dbClient
    .delete(contactTopic)
    .where(
      and(
        sql`${contactTopic.contactId} in (select ${contact.id} from ${contact} where ${and(eq(contact.id, contactId), inScope(contact, scope))})`,
        sql`${contactTopic.topicId} in (select ${topic.id} from ${topic} where ${inScope(topic, scope)})`
      )
    )
    .returning({
      contactId: contactTopic.contactId,
      topicId: contactTopic.topicId,
    });
}
