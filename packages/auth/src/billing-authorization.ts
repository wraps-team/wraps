import { and, db, eq } from "@wraps/db";
import * as schema from "@wraps/db/schema/auth";
import { APIError } from "better-auth/api";
import type Stripe from "stripe";
import {
  liveSubscriptionsOnCustomer,
  paidLiveSubscriptions,
} from "./live-subscriptions";
import { fillMissingCustomers } from "./subscription-customer";

export const PAYER_MUST_MANAGE_BILLING = "PAYER_MUST_MANAGE_BILLING";
export const ORGANIZATION_ALREADY_SUBSCRIBED =
  "ORGANIZATION_ALREADY_SUBSCRIBED";
export const UPGRADE_TARGET_OUT_OF_DATE = "UPGRADE_TARGET_OUT_OF_DATE";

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

type RequestContext = {
  body?: Record<string, unknown>;
  query?: Record<string, unknown>;
};

type SubscriptionRow = typeof schema.subscription.$inferSelect;

/** Only the org's owners and admins manage its billing. */
async function assertOwnerOrAdmin(userId: string, referenceId: string) {
  const membership = await db.query.member.findFirst({
    where: and(
      eq(schema.member.userId, userId),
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
}

/**
 * An upgrade on an org either starts the org's first paid subscription on a
 * customer of the org's own (organization mode), or changes the plan on one
 * of the org's paid subscriptions, named by `subscriptionId`. Anything else
 * would bill the caller's own customer.
 */
function assertUpgradeTarget(paid: SubscriptionRow[], ctx?: RequestContext) {
  // The plugin reads the mode from the body or the query string.
  const customerType = ctx?.body?.customerType || ctx?.query?.customerType;
  if (customerType === "organization") {
    if (paid.length > 0) {
      throw APIError.from("BAD_REQUEST", {
        code: ORGANIZATION_ALREADY_SUBSCRIBED,
        message:
          "This organization already has a subscription. Change its plan instead of starting a new one.",
      });
    }
    return;
  }
  const subscriptionId = ctx?.body?.subscriptionId;
  if (paid.some((row) => row.stripeSubscriptionId === subscriptionId)) {
    return;
  }
  throw APIError.from("BAD_REQUEST", {
    code: UPGRADE_TARGET_OUT_OF_DATE,
    message:
      "This page is out of date. Reload the page and try again to change the plan.",
  });
}

/**
 * The customers a request can open a session on: the org's own customer, the
 * ones paying for the org, and the customer of the org's subscription the
 * request names.
 */
async function customersInReach(
  referenceId: string,
  paid: SubscriptionRow[],
  body: Record<string, unknown>
): Promise<Set<string>> {
  const customerIds = new Set<string>();
  const org = await db.query.organization.findFirst({
    where: eq(schema.organization.id, referenceId),
    columns: { stripeCustomerId: true },
  });
  if (org?.stripeCustomerId) {
    customerIds.add(org.stripeCustomerId);
  }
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
 * - An upgrade starts the org's first subscription on the org's own customer,
 *   or changes the plan on a paid subscription the org already has.
 *
 * A paid row that lacks its customer gets it from Stripe first, so the plugin
 * opens that customer and the checks above see it.
 */
export function createBillingAuthorizer(stripe: Stripe) {
  return async function authorizeBillingReference(
    { user, referenceId, action }: AuthorizeInput,
    ctx?: RequestContext
  ): Promise<boolean> {
    await assertOwnerOrAdmin(user.id, referenceId);

    if (!CUSTOMER_SESSION_ACTIONS.has(action)) {
      return true;
    }

    const paid = await fillMissingCustomers(
      stripe,
      await paidLiveSubscriptions(referenceId)
    );

    if (action === "upgrade-subscription") {
      assertUpgradeTarget(paid, ctx);
    }

    const customerIds = await customersInReach(
      referenceId,
      paid,
      ctx?.body ?? {}
    );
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
          message:
            "The paying member must manage billing for this organization",
        });
      }
    }

    return true;
  };
}
