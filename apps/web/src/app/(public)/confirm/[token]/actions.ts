"use server";

import {
  findContactWithTenant,
  findTopic,
  insertContactTopics,
  listContactTopics,
  type TenantScope,
  updateContactTopics,
} from "@wraps/db";
import { verifyConfirmationToken } from "@wraps/email";
import { revalidatePath } from "next/cache";

export type ConfirmResult =
  | { success: true }
  | { success: false; error: string };

/**
 * Confirm a topic subscription
 */
export async function confirmSubscription(
  token: string
): Promise<ConfirmResult> {
  // Verify token
  const payload = await verifyConfirmationToken(token);
  if (!payload) {
    return { success: false, error: "Invalid or expired confirmation link" };
  }

  const { cid: contactId, oid: organizationId, tid: topicId } = payload;

  // Verify contact exists and belongs to organization
  const contactRecord = await findContactWithTenant(contactId, organizationId);

  if (!contactRecord) {
    return { success: false, error: "Contact not found" };
  }

  // Verify the topic exists in the contact's scope
  const scope: TenantScope = {
    organizationId,
    tenantId: contactRecord.tenantId,
  };
  const topicRecord = await findTopic(topicId, scope);

  if (!topicRecord) {
    return { success: false, error: "Topic not found" };
  }

  // Get current subscription status
  const [subscription] = await listContactTopics(contactId, scope, {
    topicIds: [topicId],
  });

  // Check if already confirmed
  if (subscription?.status === "subscribed" && subscription.confirmedAt) {
    // Already confirmed - still return success but subscription is already active
    return { success: true };
  }

  // Reject replay on explicitly unsubscribed contacts (CAN-SPAM/GDPR)
  const unsubscribedError = {
    success: false,
    error:
      "This contact has unsubscribed and cannot be re-subscribed via confirmation link",
  } as const;
  if (subscription?.status === "unsubscribed") {
    return unsubscribedError;
  }

  // Check if subscription exists
  if (subscription) {
    // Update pending subscription to confirmed
    const now = new Date();
    // Never from `unsubscribed`: an unsubscribe that lands since the read
    // above must not be undone by the link. Two clicks at once both succeed.
    const changed = await updateContactTopics(
      scope,
      {
        contactIds: [contactId],
        topicIds: [topicId],
        status: { isNot: "unsubscribed" },
      },
      {
        status: "subscribed",
        subscribedAt: now,
        confirmedAt: now,
        unsubscribedAt: null,
      }
    );
    if (changed.length === 0) {
      return unsubscribedError;
    }
  } else {
    // No pending subscription found - this shouldn't happen normally
    // but handle gracefully by creating the subscription
    await insertContactTopics(
      scope,
      [
        {
          contactId,
          topicId,
          status: "subscribed",
          subscribedAt: new Date(),
          confirmedAt: new Date(),
        },
      ],
      "throw"
    );
  }

  revalidatePath(`/confirm/${token}`);

  return { success: true };
}
