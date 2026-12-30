import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../index";
import { contact, contactTopic, topic } from "../schema/contacts";
import { inScope, type TenantScope } from "../tenant-scope";

// `contact_topic` has no organization or tenant column, so every read here
// joins both the contact and the topic in the scope.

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

export type TopicSubscriber = {
  contactId: string;
  email: string | null;
  status: string;
  subscribedAt: Date | null;
  unsubscribedAt: Date | null;
};

/** One page of a topic's subscribers, and how many there are in all. */
export async function listTopicSubscribers(
  topicId: string,
  scope: TenantScope,
  options: { page: number; pageSize: number; status?: string }
): Promise<{ subscribers: TopicSubscriber[]; total: number }> {
  const { page, pageSize, status } = options;

  const contactJoin = and(
    eq(contact.id, contactTopic.contactId),
    inScope(contact, scope)
  );
  const topicJoin = and(
    eq(topic.id, contactTopic.topicId),
    inScope(topic, scope)
  );
  const where = and(
    eq(contactTopic.topicId, topicId),
    status ? eq(contactTopic.status, status) : undefined
  );

  const [totalResult] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(contactTopic)
    .innerJoin(contact, contactJoin)
    .innerJoin(topic, topicJoin)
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
    .innerJoin(topic, topicJoin)
    .where(where)
    // Deterministic page order: subscribe time, then contact id as the
    // tie-break (the (contactId, topicId) primary key makes contactId unique
    // within one topic). Without this, rows can repeat or be skipped across pages.
    .orderBy(asc(contactTopic.subscribedAt), asc(contactTopic.contactId))
    .limit(pageSize)
    .offset((page - 1) * pageSize);

  return { subscribers, total: totalResult?.count ?? 0 };
}
