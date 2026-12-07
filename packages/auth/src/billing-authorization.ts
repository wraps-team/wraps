import { and, db, eq } from "@wraps/db";
import * as schema from "@wraps/db/schema/auth";
import { APIError } from "better-auth/api";
import {
  liveSubscriptionsOnCustomer,
  paidLiveSubscriptions,
} from "./live-subscriptions";

export const PAYER_MUST_MANAGE_BILLING = "PAYER_MUST_MANAGE_BILLING";
export const ORGANIZATION_ALREADY_SUBSCRIBED =
  "ORGANIZATION_ALREADY_SUBSCRIBED";

/** Stripe plugin actions that open a session on a Stripe customer. */
const CUSTOMER_SESSION_ACTIONS = new Set([
  "billing-portal",
  "cancel-subscription",
  "upgrade-subscription",
  "restore-subscription",
]);

type AuthorizeInput = {
  user: { id: string };
  referenceId: string;
  action: string;
};

/**
 * The customers a request can open a session on: the ones paying for the org,
 * and the customer of the org's subscription the request names.
 */
async function customersInReach(
  referenceId: string,
  paid: { stripeCustomerId: string | null }[],
  body: Record<string, unknown>
): Promise<Set<string>> {
  const customerIds = new Set<string>();
  for (const row of paid) {
    if (row.stripeCustomerId) {
      customerIds.add(row.stripeCustomerId);
    }
  }
  if (typeof body.subscriptionId === "string") {
    const named = await db.query.subscription.findFirst({
      where: and(
        eq(schema.subscription.stripeSubscriptionId, body.subscriptionId),
        eq(schema.subscription.referenceId, referenceId)
      ),
    });
    if (named?.stripeCustomerId) {
      customerIds.add(named.stripeCustomerId);
    }
  }
  return customerIds;
}

/**
 * `authorizeReference` for the better-auth Stripe plugin, which calls it for
 * every billing request naming an org.
 *
 * - Only the org's owners and admins manage its billing.
 * - A customer that also pays for another org's live subscription is managed
 *   only by its payer, the user that customer belongs to.
 * - An org that already has a paid live subscription changes its plan on that
 *   subscription; it is not given a second, org-owned customer.
 */
export async function authorizeBillingReference(
  { user, referenceId, action }: AuthorizeInput,
  ctx?: { body?: Record<string, unknown> }
): Promise<boolean> {
  const membership = await db.query.member.findFirst({
    where: and(
      eq(schema.member.userId, user.id),
      eq(schema.member.organizationId, referenceId)
    ),
  });

  if (!membership) {
    throw new Error("Unauthorized: You are not a member of this organization");
  }

  if (membership.role !== "owner" && membership.role !== "admin") {
    throw new Error(
      "Unauthorized: Only organization owners and admins can manage subscriptions"
    );
  }

  if (!CUSTOMER_SESSION_ACTIONS.has(action)) {
    return true;
  }

  const body = ctx?.body ?? {};
  const paid = await paidLiveSubscriptions(referenceId);

  if (
    action === "upgrade-subscription" &&
    body.customerType === "organization" &&
    paid.length > 0
  ) {
    throw APIError.from("BAD_REQUEST", {
      code: ORGANIZATION_ALREADY_SUBSCRIBED,
      message:
        "This organization already has a subscription. Change its plan instead of starting a new one.",
    });
  }

  const customerIds = await customersInReach(referenceId, paid, body);
  if (customerIds.size === 0) {
    return true;
  }

  // Read from the DB: the session's cached user can predate the column.
  const caller = await db.query.user.findFirst({
    where: eq(schema.user.id, user.id),
    columns: { stripeCustomerId: true },
  });

  for (const customerId of customerIds) {
    if (customerId === caller?.stripeCustomerId) {
      continue;
    }
    const live = await liveSubscriptionsOnCustomer(customerId);
    if (live.some((row) => row.referenceId !== referenceId)) {
      throw APIError.from("FORBIDDEN", {
        code: PAYER_MUST_MANAGE_BILLING,
        message: "The paying member must manage billing for this organization",
      });
    }
  }

  return true;
}
