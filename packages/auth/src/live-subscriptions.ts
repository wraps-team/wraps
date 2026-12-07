import { db, eq } from "@wraps/db";
import * as schema from "@wraps/db/schema/auth";
import { and, desc, inArray, isNotNull } from "drizzle-orm";

/** Statuses that mean the org is (still) being billed on this customer. */
export const LIVE_SUBSCRIPTION_STATUSES = ["active", "trialing", "past_due"];

type SubscriptionRow = typeof schema.subscription.$inferSelect;

/**
 * Every live subscription billed to one Stripe customer, newest first. Spans
 * orgs on purpose: one customer can pay for several orgs, and callers need to
 * know which ones.
 */
export function liveSubscriptionsOnCustomer(
  stripeCustomerId: string
): Promise<SubscriptionRow[]> {
  return db.query.subscription.findMany({
    where: and(
      eq(schema.subscription.stripeCustomerId, stripeCustomerId),
      inArray(schema.subscription.status, LIVE_SUBSCRIPTION_STATUSES)
    ),
    orderBy: [desc(schema.subscription.createdAt)],
  });
}

/**
 * The org's live subscriptions that a Stripe customer pays for, newest first.
 * Free rows (no customer) are not included.
 */
export function paidLiveSubscriptions(
  organizationId: string
): Promise<SubscriptionRow[]> {
  return db.query.subscription.findMany({
    where: and(
      eq(schema.subscription.referenceId, organizationId),
      inArray(schema.subscription.status, LIVE_SUBSCRIPTION_STATUSES),
      isNotNull(schema.subscription.stripeCustomerId)
    ),
    orderBy: [desc(schema.subscription.createdAt)],
  });
}
