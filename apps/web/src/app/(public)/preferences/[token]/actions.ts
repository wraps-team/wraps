"use server";

import {
  auditLog,
  contact,
  contactTopic,
  db,
  eq,
  type PreferredChannel,
  topic,
} from "@wraps/db";
import { determineSubscriptionStatus } from "@wraps/email";
import { and, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { auditLogEntry, getAuditContext } from "@/lib/audit";
import { logger } from "@/lib/logger";
import { maskPhone, SMS_CONSENT_TEXT } from "@/lib/sms-consent";
import { orgCanSendSms } from "@/lib/sms-consent.server";
import { verifyUnsubscribeToken } from "@/lib/unsubscribe-token";

type ActionResult = {
  success: boolean;
  error?: string;
  pendingTopics?: string[]; // Topic IDs that are now pending confirmation
};

/** How long the preference center waits for the API's topic update. */
const UPDATE_TOPICS_TIMEOUT_MS = 10_000;

/**
 * Ask the API to write the topic subscriptions. It is the writer: it applies
 * double opt-in, sends the confirmation email and emits the topic workflow
 * events for the rows it changed. Returns the topics now pending confirmation,
 * or null when the API did not confirm (the caller shows the error state and
 * writes nothing). Never throws.
 *
 * No default API URL: a self-hosted deployment must never send its
 * contacts' tokens to the Wraps platform, so an unset NEXT_PUBLIC_API_URL
 * is a failure here, not a local write.
 */
async function updateTopicsViaApi(
  token: string,
  contactId: string,
  organizationId: string,
  subscriptions: Record<string, boolean>
): Promise<string[] | null> {
  const context = {
    flow: "preferences",
    op: "update-topics-api",
    contactId,
    organizationId,
  };
  const apiUrl = process.env.NEXT_PUBLIC_API_URL;
  if (!apiUrl) {
    logger.warn(
      { ...context, failure: "unconfigured" },
      "NEXT_PUBLIC_API_URL is not set; topic subscriptions not updated"
    );
    return null;
  }

  let response: Response;
  try {
    response = await fetch(`${apiUrl}/v1/preference-events/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, subscriptions }),
      signal: AbortSignal.timeout(UPDATE_TOPICS_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    logger.error(
      { ...context, failure: timedOut ? "timeout" : "network", err },
      "Topic update API call failed"
    );
    return null;
  }

  if (!response.ok) {
    logger.error(
      { ...context, failure: "status", status: response.status },
      "Topic update API call was rejected"
    );
    return null;
  }

  let body: { success?: unknown; pendingTopics?: unknown } | null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (body?.success !== true || !Array.isArray(body.pendingTopics)) {
    logger.error(
      { ...context, failure: "body", status: response.status },
      "Topic update API call answered without success"
    );
    return null;
  }
  return body.pendingTopics.filter(
    (id): id is string => typeof id === "string"
  );
}

/**
 * Update topic subscriptions for a contact
 */
export async function updatePreferences(
  token: string,
  contactId: string,
  organizationId: string,
  subscriptions: Record<string, boolean>,
  preferredChannel?: PreferredChannel | null,
  smsOptIn?: boolean
): Promise<ActionResult> {
  // Verify token matches the contact
  const payload = await verifyUnsubscribeToken(token);
  if (!payload || payload.cid !== contactId || payload.oid !== organizationId) {
    return { success: false, error: "Invalid token" };
  }

  // Validate preferredChannel at runtime
  if (
    preferredChannel !== undefined &&
    preferredChannel !== null &&
    preferredChannel !== "email" &&
    preferredChannel !== "sms"
  ) {
    return { success: false, error: "Invalid preferred channel" };
  }

  try {
    const now = new Date();

    // Phone and SMS state for the consent branch below; the email is the
    // address the audit rows name.
    const [contactRecord] = await db
      .select({
        email: contact.email,
        phone: contact.phone,
        smsStatus: contact.smsStatus,
      })
      .from(contact)
      .where(
        and(
          eq(contact.id, contactId),
          eq(contact.organizationId, organizationId)
        )
      )
      .limit(1);

    if (!contactRecord?.email) {
      return { success: false, error: "Contact email not found" };
    }

    // The API writes the topics, before any channel or SMS write: if it does
    // not confirm, nothing here has changed. A save that names no topic has
    // nothing for the API to write.
    const pendingTopics =
      Object.keys(subscriptions).length > 0
        ? await updateTopicsViaApi(
            token,
            contactId,
            organizationId,
            subscriptions
          )
        : [];
    if (!pendingTopics) {
      return { success: false, error: "Failed to update preferences" };
    }

    // Update preferred channel if provided
    if (preferredChannel !== undefined) {
      await db
        .update(contact)
        .set({
          preferredChannel,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(contact.id, contactId),
            eq(contact.organizationId, organizationId)
          )
        );
    }

    // SMS consent. The client is not trusted: it decided whether to *show* the
    // checkbox, this decides whether to honour it.
    //
    // Granting is gated on the org actually being able to send. Withdrawing
    // never is — a contact must be able to take consent back even if the org's
    // SMS setup has since gone away, so the `false` path checks nothing beyond
    // "there is a consent to withdraw".
    if (smsOptIn !== undefined && contactRecord.phone) {
      const alreadyOptedIn = contactRecord.smsStatus === "opted_in";

      if (
        smsOptIn &&
        !alreadyOptedIn &&
        (await orgCanSendSms(organizationId))
      ) {
        await db
          .update(contact)
          .set({
            smsStatus: "opted_in",
            smsConsentedAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(contact.id, contactId),
              eq(contact.organizationId, organizationId)
            )
          );

        const auditCtx = await getAuditContext();
        await db.insert(auditLog).values(
          auditLogEntry(auditCtx, {
            organizationId,
            actorId: null,
            actorEmail: contactRecord.email,
            action: "contact.sms_consent_granted",
            resource: "contact",
            resourceId: contactId,
            metadata: {
              source: "preference_center",
              // The sentence they actually agreed to, kept with the consent —
              // this copy will change and the record must not.
              consentText: SMS_CONSENT_TEXT,
              phone: maskPhone(contactRecord.phone),
            },
          })
        );
      } else if (!smsOptIn && alreadyOptedIn) {
        await db
          .update(contact)
          .set({
            smsStatus: "opted_out",
            smsOptedOutAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(contact.id, contactId),
              eq(contact.organizationId, organizationId)
            )
          );

        const auditCtx = await getAuditContext();
        await db.insert(auditLog).values(
          auditLogEntry(auditCtx, {
            organizationId,
            actorId: null,
            actorEmail: contactRecord.email,
            action: "contact.sms_consent_withdrawn",
            resource: "contact",
            resourceId: contactId,
            metadata: {
              source: "preference_center",
              phone: maskPhone(contactRecord.phone),
            },
          })
        );
      }
    }

    revalidatePath(`/preferences/${token}`);
    return {
      success: true,
      pendingTopics: pendingTopics.length > 0 ? pendingTopics : undefined,
    };
  } catch (error) {
    logger.error(
      {
        err: error,
        flow: "preferences",
        op: "update",
        contactId,
        organizationId,
      },
      "Error updating preferences"
    );
    return { success: false, error: "Failed to update preferences" };
  }
}

/** How long the preference center waits for the API's unsubscribe-all. */
const UNSUBSCRIBE_ALL_TIMEOUT_MS = 10_000;

/**
 * Ask the API to do the global unsubscribe, so it can emit contact_updated
 * (the web cannot enqueue workflow jobs). True only when the API answered
 * 2xx with `success: true`; anything else means the caller must write the
 * unsubscribe itself. Never throws.
 *
 * No default API URL: a self-hosted deployment must never send its
 * contacts' tokens to the Wraps platform.
 */
async function unsubscribeAllViaApi(
  token: string,
  contactId: string,
  organizationId: string
): Promise<boolean> {
  const context = {
    flow: "preferences",
    op: "unsubscribe-all-api",
    contactId,
    organizationId,
  };
  const apiUrl = process.env.NEXT_PUBLIC_API_URL;
  if (!apiUrl) {
    logger.warn(
      { ...context, failure: "unconfigured" },
      "NEXT_PUBLIC_API_URL is not set; unsubscribing without the API"
    );
    return false;
  }

  let response: Response;
  try {
    response = await fetch(`${apiUrl}/v1/preference-events/unsubscribe-all`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
      signal: AbortSignal.timeout(UNSUBSCRIBE_ALL_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof Error && err.name === "TimeoutError") {
      logger.error(
        {
          ...context,
          failure: "timeout",
          timeoutMs: UNSUBSCRIBE_ALL_TIMEOUT_MS,
        },
        "Unsubscribe-all API call timed out; unsubscribing without the API"
      );
    } else {
      logger.error(
        { ...context, failure: "network", err },
        "Unsubscribe-all API call failed; unsubscribing without the API"
      );
    }
    return false;
  }

  if (!response.ok) {
    logger.error(
      { ...context, failure: "status", status: response.status },
      "Unsubscribe-all API call was rejected; unsubscribing without the API"
    );
    return false;
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (
    !(
      body &&
      typeof body === "object" &&
      (body as { success?: unknown }).success === true
    )
  ) {
    logger.error(
      { ...context, failure: "body", status: response.status },
      "Unsubscribe-all API call answered without success; unsubscribing without the API"
    );
    return false;
  }
  return true;
}

/**
 * Unsubscribe contact from all emails globally.
 *
 * The API does the write and emits the workflow events. If it cannot be
 * reached or does not confirm, the unsubscribe is written here instead, so it
 * is never lost; that path emits no workflow events.
 */
export async function unsubscribeGlobally(
  token: string,
  contactId: string,
  organizationId: string
): Promise<ActionResult> {
  // Verify token matches the contact
  const payload = await verifyUnsubscribeToken(token);
  if (!payload || payload.cid !== contactId || payload.oid !== organizationId) {
    return { success: false, error: "Invalid token" };
  }

  if (await unsubscribeAllViaApi(token, contactId, organizationId)) {
    revalidatePath(`/preferences/${token}`);
    return { success: true };
  }

  try {
    const now = new Date();

    // contact_topic has no org column: this org-scoped lookup is the gate
    // for the topic writes below.
    const [existingContact] = await db
      .select({ id: contact.id })
      .from(contact)
      .where(
        and(
          eq(contact.id, contactId),
          eq(contact.organizationId, organizationId)
        )
      )
      .limit(1);

    if (existingContact) {
      // Guarded, like the API's write: if the API did complete before the
      // call above gave up, the first emailUnsubscribedAt stays.
      await db
        .update(contact)
        .set({
          emailStatus: "unsubscribed",
          emailUnsubscribedAt: now,
        })
        .where(
          and(
            eq(contact.id, contactId),
            eq(contact.organizationId, organizationId),
            sql`${contact.emailStatus} IS DISTINCT FROM 'unsubscribed'`
          )
        );

      // Every subscription to the org's topics (pending ones too). contact_topic has no org column, so the org comes through the
      // topic, on top of the contact lookup above.
      await db
        .update(contactTopic)
        .set({
          status: "unsubscribed",
          unsubscribedAt: now,
        })
        .where(
          and(
            eq(contactTopic.contactId, contactId),
            sql`${contactTopic.topicId} IN (SELECT ${topic.id} FROM ${topic} WHERE ${topic.organizationId} = ${organizationId})`
          )
        );
    }

    revalidatePath(`/preferences/${token}`);
    return { success: true };
  } catch (error) {
    logger.error(
      {
        err: error,
        flow: "preferences",
        op: "unsubscribe-global",
        contactId,
        organizationId,
      },
      "Error unsubscribing globally"
    );
    return { success: false, error: "Failed to unsubscribe" };
  }
}

/**
 * Resend confirmation email for a pending topic subscription
 */
export async function resendConfirmation(
  token: string,
  contactId: string,
  organizationId: string,
  topicId: string
): Promise<ActionResult> {
  // Verify token matches the contact
  const payload = await verifyUnsubscribeToken(token);
  if (!payload || payload.cid !== contactId || payload.oid !== organizationId) {
    return { success: false, error: "Invalid token" };
  }

  try {
    // Get contact email
    // biome-ignore lint/plugin: contactId is verified against the signed unsubscribe token's cid/oid claims above (payload.cid === contactId && payload.oid === organizationId) — token authenticity establishes both contact and org ownership.
    const [contactRecord] = await db
      .select({ email: contact.email })
      .from(contact)
      .where(eq(contact.id, contactId))
      .limit(1);

    if (!contactRecord?.email) {
      return { success: false, error: "Contact email not found" };
    }

    // Get topic info
    const [topicInfo] = await db
      .select({
        id: topic.id,
        name: topic.name,
        description: topic.description,
        doubleOptIn: topic.doubleOptIn,
      })
      .from(topic)
      .where(
        and(eq(topic.id, topicId), eq(topic.organizationId, organizationId))
      )
      .limit(1);

    if (!topicInfo) {
      return { success: false, error: "Topic not found" };
    }

    if (!topicInfo.doubleOptIn) {
      return { success: false, error: "Topic does not require confirmation" };
    }

    // Check subscription status
    const [subscription] = await db
      .select({ status: contactTopic.status })
      .from(contactTopic)
      .where(
        and(
          eq(contactTopic.contactId, contactId),
          eq(contactTopic.topicId, topicId)
        )
      )
      .limit(1);

    if (!subscription || subscription.status !== "pending") {
      return { success: false, error: "No pending subscription found" };
    }

    // Resend confirmation email
    const result = await determineSubscriptionStatus({
      contactId,
      contactEmail: contactRecord.email,
      topicId,
      topicName: topicInfo.name,
      topicDescription: topicInfo.description,
      topicDoubleOptIn: true, // Force sending
      organizationId,
      existingSubscription: null, // Treat as new to force email send
    });

    if (!result.confirmationEmailSent) {
      return {
        success: false,
        error: result.error || "Failed to send confirmation email",
      };
    }

    return { success: true };
  } catch (error) {
    logger.error(
      {
        err: error,
        flow: "preferences",
        op: "resend-confirmation",
        contactId,
        organizationId,
      },
      "Error resending confirmation"
    );
    return { success: false, error: "Failed to resend confirmation" };
  }
}
