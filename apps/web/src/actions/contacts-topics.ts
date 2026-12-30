"use server";

import {
  contact,
  contactTopic,
  db,
  fetchTopicsForSubscription,
  ownScope,
} from "@wraps/db";
import { and, eq, inArray } from "drizzle-orm";
import { revalidateContacts } from "./contacts";
import { orgAction } from "./shared/org-action";

/**
 * Subscribe a contact to topics
 */
export const subscribeContactToTopics = orgAction(
  {
    name: "subscribeContactToTopics",
    resource: "contacts",
    permission: ["write"],
    orgId: (_contactId: string, organizationId: string, _topicIds: string[]) =>
      organizationId,
    onError: "Failed to subscribe to topics",
  },
  async (
    ctx,
    contactId: string,
    organizationId: string,
    topicIds: string[]
  ): Promise<{ success: boolean; error?: string }> => {
    // Filter topicIds to only those owned by this org (silently drop foreign topics)
    const ownedTopics = await fetchTopicsForSubscription(
      topicIds,
      ownScope(organizationId)
    );
    const ownedTopicIds = ownedTopics.map((t) => t.id);

    // Verify contact exists
    const existing = await db.query.contact.findFirst({
      where: (c, { and, eq }) =>
        and(eq(c.id, contactId), eq(c.organizationId, organizationId)),
      with: {
        topics: true,
      },
    });

    if (!existing) {
      return { success: false, error: "Contact not found" };
    }

    // Sort the chosen topics by what the contact already has for each. An
    // unsubscribed row is a deliberate resubscribe here, a pending one is still
    // waiting on the contact's confirmation and is left as it is.
    const statusByTopic = new Map(
      existing.topics.map((t) => [t.topicId, t.status])
    );
    const resubscribeIds = ownedTopicIds.filter(
      (id) => statusByTopic.get(id) === "unsubscribed"
    );
    const newTopicIds = ownedTopicIds.filter((id) => !statusByTopic.has(id));
    const hasPending = ownedTopicIds.some(
      (id) => statusByTopic.get(id) === "pending"
    );

    if (resubscribeIds.length === 0 && newTopicIds.length === 0) {
      return hasPending
        ? {
            success: false,
            error: "This contact hasn't confirmed their subscription yet",
          }
        : { success: true };
    }

    await ctx.audited(
      async (tx) => {
        if (resubscribeIds.length > 0) {
          // biome-ignore lint/plugin: the contact was found by contactId and organizationId above, and resubscribeIds holds only the organization's topics.
          await tx
            .update(contactTopic)
            .set({
              status: "subscribed",
              subscribedAt: new Date(),
              unsubscribedAt: null,
            })
            .where(
              and(
                eq(contactTopic.contactId, contactId),
                inArray(contactTopic.topicId, resubscribeIds)
              )
            );
        }

        if (newTopicIds.length > 0) {
          await tx
            .insert(contactTopic)
            .values(
              newTopicIds.map((topicId) => ({
                contactId,
                topicId,
                status: "subscribed",
              }))
            )
            .onConflictDoNothing({
              target: [contactTopic.contactId, contactTopic.topicId],
            });
        }

        return { contactId, ownedTopicIds };
      },
      (r) => ({
        action: "contact.topic_subscribed" as const,
        resource: "contact",
        resourceId: r.contactId,
        metadata: { contactId: r.contactId, topicIds: r.ownedTopicIds },
      })
    );

    revalidateContacts(ctx.access.orgSlug);

    return { success: true };
  }
);

// Discriminated, so `count` is guaranteed present on success rather than
// optional on both branches. The loose shape forced callers to write
// `result.count ?? 0`, which reports "we didn't compute it" as a confident
// zero — the defect the 2026-08-19 audience audit exists to remove — while the
// adjacent toast interpolated the same value unguarded.
type BulkTopicResult =
  | { success: true; count: number; error?: never }
  | { success: false; error: string; count?: never };

// `count` is the contacts that got at least one new subscription;
// `keptUnsubscribed` is the contacts left alone for at least one topic because
// they had unsubscribed from it.
type BulkSubscribeResult =
  | {
      success: true;
      count: number;
      keptUnsubscribed: number;
      error?: never;
    }
  | { success: false; error: string; count?: never; keptUnsubscribed?: never };

/**
 * Bulk subscribe multiple contacts to topics. Never resubscribes someone who
 * unsubscribed, and never touches a pending (unconfirmed) subscription.
 */
export const bulkSubscribeContactsToTopics: (
  organizationId: string,
  contactIds: string[],
  topicIds: string[]
) => Promise<BulkSubscribeResult> = orgAction(
  {
    name: "bulkSubscribeContactsToTopics",
    resource: "contacts",
    permission: ["write"],
    orgId: (
      organizationId: string,
      _contactIds: string[],
      _topicIds: string[]
    ) => organizationId,
    onError: "Failed to subscribe contacts",
  },
  async (
    ctx,
    organizationId: string,
    contactIds: string[],
    topicIds: string[]
  ): Promise<BulkSubscribeResult> => {
    // Filter topicIds to only those owned by this org (silently drop foreign topics)
    const ownedTopics = await fetchTopicsForSubscription(
      topicIds,
      ownScope(organizationId)
    );
    const ownedTopicIds = ownedTopics.map((t) => t.id);

    // Batch-fetch all contacts + their topic subscriptions in one query
    const existingContacts = await db.query.contact.findMany({
      where: (c, { and, eq }) =>
        and(inArray(c.id, contactIds), eq(c.organizationId, organizationId)),
      with: { topics: true },
    });

    const contactMap = new Map(existingContacts.map((c) => [c.id, c]));

    let subscribed = 0;
    let keptUnsubscribed = 0;

    await ctx.audited(
      async (tx) => {
        for (const contactId of contactIds) {
          const existing = contactMap.get(contactId);
          if (!existing) continue;

          const statusByTopic = new Map(
            existing.topics.map((t) => [t.topicId, t.status])
          );
          if (
            ownedTopicIds.some((id) => statusByTopic.get(id) === "unsubscribed")
          ) {
            keptUnsubscribed++;
          }

          // Only topics the contact has no row for; any existing row, whatever
          // its status, stays as it is.
          const newTopicIds = ownedTopicIds.filter(
            (id) => !statusByTopic.has(id)
          );
          if (newTopicIds.length === 0) continue;

          await tx
            .insert(contactTopic)
            .values(
              newTopicIds.map((topicId) => ({
                contactId,
                topicId,
                status: "subscribed",
              }))
            )
            .onConflictDoNothing({
              target: [contactTopic.contactId, contactTopic.topicId],
            });

          subscribed++;
        }

        return { subscribed, keptUnsubscribed, ownedTopicIds };
      },
      (r) => ({
        action: "contact.topics_bulk_subscribed" as const,
        resource: "contact",
        metadata: { contactCount: r.subscribed, topicIds: r.ownedTopicIds },
      })
    );

    revalidateContacts(ctx.access.orgSlug);

    return { success: true, count: subscribed, keptUnsubscribed };
  }
);

/**
 * Bulk unsubscribe multiple contacts from topics
 */
export const bulkUnsubscribeContactsFromTopics: (
  organizationId: string,
  contactIds: string[],
  topicIds: string[]
) => Promise<BulkTopicResult> = orgAction(
  {
    name: "bulkUnsubscribeContactsFromTopics",
    resource: "contacts",
    permission: ["write"],
    orgId: (
      organizationId: string,
      _contactIds: string[],
      _topicIds: string[]
    ) => organizationId,
    onError: "Failed to unsubscribe contacts",
  },
  async (
    ctx,
    organizationId: string,
    contactIds: string[],
    topicIds: string[]
  ): Promise<BulkTopicResult> => {
    if (contactIds.length === 0 || topicIds.length === 0) {
      return { success: true, count: 0 };
    }

    // contact_topic has no organization_id, so scope it through its contact
    const subscriptionsToEnd = and(
      eq(contactTopic.status, "subscribed"),
      inArray(
        contactTopic.contactId,
        db
          .select({ id: contact.id })
          .from(contact)
          .where(
            and(
              inArray(contact.id, contactIds),
              eq(contact.organizationId, organizationId)
            )
          )
      ),
      inArray(contactTopic.topicId, topicIds)
    );

    const existingSubscriptions = await db
      .selectDistinct({ contactId: contactTopic.contactId })
      .from(contactTopic)
      .where(subscriptionsToEnd);

    const unsubscribedCount = existingSubscriptions.length;

    if (unsubscribedCount > 0) {
      await ctx.audited(
        async (tx) => {
          // biome-ignore lint/plugin: subscriptionsToEnd limits contactId to the organization's contacts; the plugin can't trace it through the variable.
          await tx
            .update(contactTopic)
            .set({
              status: "unsubscribed",
              unsubscribedAt: new Date(),
            })
            .where(subscriptionsToEnd);

          return { unsubscribedCount, topicIds };
        },
        (r) => ({
          action: "contact.topics_bulk_unsubscribed" as const,
          resource: "contact",
          metadata: { contactCount: r.unsubscribedCount, topicIds: r.topicIds },
        })
      );
    }

    revalidateContacts(ctx.access.orgSlug);

    return { success: true, count: unsubscribedCount };
  }
);

/**
 * Unsubscribe a contact from topics
 */
export const unsubscribeContactFromTopics = orgAction(
  {
    name: "unsubscribeContactFromTopics",
    resource: "contacts",
    permission: ["write"],
    orgId: (_contactId: string, organizationId: string, _topicIds: string[]) =>
      organizationId,
    onError: "Failed to unsubscribe from topics",
  },
  async (
    ctx,
    contactId: string,
    organizationId: string,
    topicIds: string[]
  ): Promise<{ success: boolean; error?: string }> => {
    // Verify contact exists
    const existing = await db.query.contact.findFirst({
      where: (c, { and, eq }) =>
        and(eq(c.id, contactId), eq(c.organizationId, organizationId)),
    });

    if (!existing) {
      return { success: false, error: "Contact not found" };
    }

    if (topicIds.length === 0) {
      return { success: true };
    }

    await ctx.audited(
      async (tx) => {
        // biome-ignore lint/plugin: the contact was found by contactId and organizationId above.
        await tx
          .update(contactTopic)
          .set({
            status: "unsubscribed",
            unsubscribedAt: new Date(),
          })
          .where(
            and(
              eq(contactTopic.contactId, contactId),
              eq(contactTopic.status, "subscribed"),
              inArray(contactTopic.topicId, topicIds)
            )
          );
        return { contactId, topicIds };
      },
      (r) => ({
        action: "contact.topic_unsubscribed" as const,
        resource: "contact",
        resourceId: r.contactId,
        metadata: { contactId: r.contactId, topicIds: r.topicIds },
      })
    );

    revalidateContacts(ctx.access.orgSlug);

    return { success: true };
  }
);
