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
 * Only topics in the contact's scope are read or written.
 */

import {
  fetchTopicsForSubscription,
  findContactWithTenant,
  insertContactTopics,
  listContactTopics,
  type TenantScope,
  updateContactTopics,
} from "@wraps/db";
import { sendTopicConfirmationEmail } from "@wraps/email";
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
  scope: TenantScope,
  contactId: string,
  topicId: string,
  existing: ExistingRow,
  now: Date
): Promise<boolean> {
  if (!existing || existing.status === "unsubscribed") {
    return false;
  }
  const moved = await updateContactTopics(
    scope,
    {
      contactIds: [contactId],
      topicIds: [topicId],
      status: { isNot: "unsubscribed" },
    },
    { status: "unsubscribed", unsubscribedAt: now }
  );
  return moved.length > 0;
}

/**
 * `pending`: the topic is left awaiting confirmation (also when it already
 * was). `moved`: this call wrote the row, so it alone sends the email or
 * fires the event.
 */
async function subscribeRow(
  scope: TenantScope,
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
    ? await updateContactTopics(
        scope,
        {
          contactIds: [contactId],
          topicIds: [topicInfo.id],
          // The status read above (`unsubscribed`, or `pending` moving to
          // `subscribed`): a request that lost the race moves nothing.
          status: { is: existing.status },
        },
        { ...values, unsubscribedAt: null }
      )
    : await insertContactTopics(
        scope,
        [{ contactId, topicId: topicInfo.id, ...values }],
        "ignore"
      );
  return { pending, moved: moved.length > 0 };
}

async function announce(params: {
  scope: TenantScope;
  contactId: string;
  contactEmail: string;
  nowPending: TopicInfo[];
  nowSubscribed: TopicInfo[];
  nowUnsubscribed: TopicInfo[];
}): Promise<void> {
  const {
    scope,
    contactId,
    contactEmail,
    nowPending,
    nowSubscribed,
    nowUnsubscribed,
  } = params;
  const { organizationId } = scope;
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
        scope,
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
        scope,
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

  const contactRecord = await findContactWithTenant(contactId, organizationId);
  if (!contactRecord?.email) {
    return { found: false };
  }

  const scope: TenantScope = {
    organizationId,
    tenantId: contactRecord.tenantId,
  };

  // Topics outside the scope are dropped here, so nothing below can name them.
  const topics = await fetchTopicsForSubscription(
    Object.keys(subscriptions),
    scope
  );
  if (topics.length === 0) {
    return { found: true, pendingTopics: [], subscribed: 0, unsubscribed: 0 };
  }

  const existingRows = await listContactTopics(contactId, scope, {
    topicIds: topics.map((t) => t.id),
  });
  const existingByTopic = new Map(existingRows.map((r) => [r.topicId, r]));

  const now = new Date();
  const pendingTopics: string[] = [];
  const nowPending: TopicInfo[] = [];
  const nowSubscribed: TopicInfo[] = [];
  const nowUnsubscribed: TopicInfo[] = [];

  for (const topicInfo of topics) {
    const existing = existingByTopic.get(topicInfo.id);

    if (subscriptions[topicInfo.id] === false) {
      if (await unsubscribeRow(scope, contactId, topicInfo.id, existing, now)) {
        nowUnsubscribed.push(topicInfo);
      }
      continue;
    }

    const outcome = await subscribeRow(
      scope,
      contactId,
      topicInfo,
      existing,
      now
    );
    if (outcome.pending) {
      pendingTopics.push(topicInfo.id);
    }
    if (outcome.moved) {
      (outcome.pending ? nowPending : nowSubscribed).push(topicInfo);
    }
  }

  await announce({
    scope,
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
