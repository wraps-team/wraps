/**
 * Topic subscription changes from the preference centre
 * (POST /v1/preference-events/update).
 *
 * The API is the writer: each requested topic moves with one guarded write,
 * and `topic_subscribed` / `topic_unsubscribed` fire only for the rows that
 * write returned. A repeated request therefore changes and fires nothing,
 * also when two requests race. Topic names come from the database.
 *
 * Per topic, "subscribe" means:
 * - row `subscribed`: nothing changes (no event, no email);
 * - a double opt-in topic the contact never confirmed: the row is left
 *   `pending`; a row that was not pending yet becomes so, and only then does
 *   one confirmation email go out;
 * - otherwise (no row, `unsubscribed`, or `pending` on a topic that no longer
 *   needs confirmation): the row becomes `subscribed` and topic_subscribed
 *   fires.
 * "Unsubscribe" moves a `subscribed` or `pending` row to `unsubscribed`.
 *
 * Only topics of the given org are read or written: `contact_topic` has no
 * org column, so the org-scoped contact lookup and the org-scoped topic read
 * are the gate for every write below.
 */

import {
  contact,
  contactTopic,
  db,
  eq,
  fetchTopicsForSubscription,
} from "@wraps/db";
import { sendTopicConfirmationEmail } from "@wraps/email";
import { and, inArray, ne } from "drizzle-orm";
import { log } from "../lib/logger";
import { emitTopicSubscribed, emitTopicUnsubscribed } from "./workflow-events";

export type TopicSubscriptionResult =
  /** The contact is not in the organization (or has no email); nothing was written. */
  | { found: false }
  | {
      found: true;
      /** Topics left pending confirmation after this request, repeats included. */
      pendingTopics: string[];
      /** Rows this request moved to `subscribed`. */
      subscribed: number;
      /** Rows this request moved to `unsubscribed`. */
      unsubscribed: number;
    };

type TopicInfo = Awaited<ReturnType<typeof fetchTopicsForSubscription>>[number];

type ExistingRow = { status: string; confirmedAt: Date | null } | undefined;

/** True only when this call moved a live row to `unsubscribed`. */
async function unsubscribeRow(
  contactId: string,
  topicId: string,
  existing: ExistingRow,
  now: Date
): Promise<boolean> {
  if (!existing || existing.status === "unsubscribed") {
    return false;
  }
  // biome-ignore lint/plugin: updateTopicSubscriptions, the only caller, finds the contact and the topics by organizationId first.
  const moved = await db
    .update(contactTopic)
    .set({ status: "unsubscribed", unsubscribedAt: now })
    .where(
      and(
        eq(contactTopic.contactId, contactId),
        eq(contactTopic.topicId, topicId),
        ne(contactTopic.status, "unsubscribed")
      )
    )
    .returning({ topicId: contactTopic.topicId });
  return moved.length > 0;
}

/**
 * `pending`: the topic is left awaiting confirmation (also when it already
 * was). `moved`: this call wrote the row, so it alone sends the email or
 * fires the event.
 */
async function subscribeRow(
  contactId: string,
  topicInfo: TopicInfo,
  existing: ExistingRow,
  now: Date
): Promise<{ pending: boolean; moved: boolean }> {
  if (existing?.status === "subscribed") {
    return { pending: false, moved: false };
  }

  const confirmedAt = existing?.confirmedAt ?? null;
  const pending = topicInfo.doubleOptIn && !confirmedAt;
  if (existing?.status === "pending" && pending) {
    return { pending: true, moved: false };
  }
  const values = pending
    ? ({ status: "pending", subscribedAt: null, confirmedAt: null } as const)
    : ({
        status: "subscribed",
        subscribedAt: now,
        confirmedAt: confirmedAt ?? now,
      } as const);

  const moved = existing
    ? // biome-ignore lint/plugin: updateTopicSubscriptions, the only caller, finds the contact and the topics by organizationId first.
      await db
        .update(contactTopic)
        .set({ ...values, unsubscribedAt: null })
        .where(
          and(
            eq(contactTopic.contactId, contactId),
            eq(contactTopic.topicId, topicInfo.id),
            // The status read above (`unsubscribed`, or `pending` moving to
            // `subscribed`): a request that lost the race moves nothing.
            eq(contactTopic.status, existing.status)
          )
        )
        .returning({ topicId: contactTopic.topicId })
    : await db
        .insert(contactTopic)
        .values({ contactId, topicId: topicInfo.id, ...values })
        .onConflictDoNothing()
        .returning({ topicId: contactTopic.topicId });
  return { pending, moved: moved.length > 0 };
}

async function announce(params: {
  organizationId: string;
  contactId: string;
  contactEmail: string;
  nowPending: TopicInfo[];
  nowSubscribed: TopicInfo[];
  nowUnsubscribed: TopicInfo[];
}): Promise<void> {
  const {
    organizationId,
    contactId,
    contactEmail,
    nowPending,
    nowSubscribed,
    nowUnsubscribed,
  } = params;
  // One confirmation email per row that entered pending in this request, sent
  // together so a save that turns several topics pending stays well inside
  // the preference center's timeout.
  const sends = await Promise.allSettled(
    nowPending.map((topicInfo) =>
      sendTopicConfirmationEmail({
        contactId,
        contactEmail,
        topicId: topicInfo.id,
        topicName: topicInfo.name,
        topicDescription: topicInfo.description,
        organizationId,
      })
    )
  );
  sends.forEach((send, i) => {
    if (send.status === "rejected") {
      log.error("Failed to send confirmation email", send.reason, {
        topicId: nowPending[i]?.id,
        organizationId,
      });
    }
  });

  await Promise.all([
    ...nowSubscribed.map((t) =>
      emitTopicSubscribed({
        contactId,
        organizationId,
        topicId: t.id,
        topicName: t.name,
      }).catch((err) => {
        log.error(
          "Failed to emit topic_subscribed from preference center",
          err,
          {
            contactId,
            topicId: t.id,
          }
        );
      })
    ),
    ...nowUnsubscribed.map((t) =>
      emitTopicUnsubscribed({
        contactId,
        organizationId,
        topicId: t.id,
        topicName: t.name,
      }).catch((err) => {
        log.error(
          "Failed to emit topic_unsubscribed from preference center",
          err,
          { contactId, topicId: t.id }
        );
      })
    ),
  ]);
}

export async function updateTopicSubscriptions(params: {
  organizationId: string;
  contactId: string;
  subscriptions: Record<string, boolean>;
}): Promise<TopicSubscriptionResult> {
  const { organizationId, contactId, subscriptions } = params;

  const [contactRecord] = await db
    .select({ email: contact.email, tenantId: contact.tenantId })
    .from(contact)
    .where(
      and(eq(contact.id, contactId), eq(contact.organizationId, organizationId))
    )
    .limit(1);
  if (!contactRecord?.email) {
    return { found: false };
  }

  // Topics outside the org are dropped here, so nothing below can name them.
  const topics = await fetchTopicsForSubscription(Object.keys(subscriptions), {
    organizationId,
    tenantId: contactRecord.tenantId,
  });
  if (topics.length === 0) {
    return { found: true, pendingTopics: [], subscribed: 0, unsubscribed: 0 };
  }

  const existingRows = await db
    .select({
      topicId: contactTopic.topicId,
      status: contactTopic.status,
      confirmedAt: contactTopic.confirmedAt,
    })
    .from(contactTopic)
    .where(
      and(
        eq(contactTopic.contactId, contactId),
        inArray(
          contactTopic.topicId,
          topics.map((t) => t.id)
        )
      )
    );
  const existingByTopic = new Map(existingRows.map((r) => [r.topicId, r]));

  const now = new Date();
  const pendingTopics: string[] = [];
  const nowPending: TopicInfo[] = [];
  const nowSubscribed: TopicInfo[] = [];
  const nowUnsubscribed: TopicInfo[] = [];

  for (const topicInfo of topics) {
    const existing = existingByTopic.get(topicInfo.id);

    if (subscriptions[topicInfo.id] === false) {
      if (await unsubscribeRow(contactId, topicInfo.id, existing, now)) {
        nowUnsubscribed.push(topicInfo);
      }
      continue;
    }

    const outcome = await subscribeRow(contactId, topicInfo, existing, now);
    if (outcome.pending) {
      pendingTopics.push(topicInfo.id);
    }
    if (outcome.moved) {
      (outcome.pending ? nowPending : nowSubscribed).push(topicInfo);
    }
  }

  await announce({
    organizationId,
    contactId,
    contactEmail: contactRecord.email,
    nowPending,
    nowSubscribed,
    nowUnsubscribed,
  });

  return {
    found: true,
    pendingTopics,
    subscribed: nowSubscribed.length,
    unsubscribed: nowUnsubscribed.length,
  };
}
