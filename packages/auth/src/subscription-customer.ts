import { db, eq } from "@wraps/db";
import * as schema from "@wraps/db/schema/auth";
import { and, inArray, isNotNull, isNull } from "drizzle-orm";
import type Stripe from "stripe";
import { LIVE_SUBSCRIPTION_STATUSES } from "./live-subscriptions";

type SubscriptionRow = typeof schema.subscription.$inferSelect;

/** The customer id on a Stripe subscription, expanded or not. */
export function stripeCustomerIdOf(stripeSubscription: {
  customer: string | { id: string } | null;
}): string | null {
  const { customer } = stripeSubscription;
  if (!customer) {
    return null;
  }
  return typeof customer === "string" ? customer : customer.id;
}

/**
 * Record which Stripe customer a subscription row is billed to. Writes only
 * while the row still names that subscription, and, unless `replace` is set,
 * only while it has no customer. A completed checkout passes `replace`: Stripe
 * has just billed that customer for that subscription.
 */
export async function setSubscriptionCustomer(
  rowId: string,
  stripeSubscriptionId: string,
  stripeCustomerId: string,
  { replace = false }: { replace?: boolean } = {}
): Promise<void> {
  await db
    .update(schema.subscription)
    .set({ stripeCustomerId, updatedAt: new Date() })
    .where(
      and(
        eq(schema.subscription.id, rowId),
        eq(schema.subscription.stripeSubscriptionId, stripeSubscriptionId),
        replace ? undefined : isNull(schema.subscription.stripeCustomerId)
      )
    );
}

/**
 * Fill in the customer of rows that name a Stripe subscription but no
 * customer, reading it from Stripe and saving it. Returns the rows with the
 * customer set. Throws if Stripe can't be read, so a caller deciding access
 * never acts on an unknown customer.
 */
export async function fillMissingCustomers(
  stripe: Stripe,
  rows: SubscriptionRow[]
): Promise<SubscriptionRow[]> {
  const filled: SubscriptionRow[] = [];
  for (const row of rows) {
    if (row.stripeCustomerId || !row.stripeSubscriptionId) {
      filled.push(row);
      continue;
    }
    const stripeSubscription = await stripe.subscriptions.retrieve(
      row.stripeSubscriptionId
    );
    const stripeCustomerId = stripeCustomerIdOf(stripeSubscription);
    if (!stripeCustomerId) {
      throw new Error(
        `Stripe subscription ${row.stripeSubscriptionId} names no customer`
      );
    }
    await setSubscriptionCustomer(
      row.id,
      row.stripeSubscriptionId,
      stripeCustomerId
    );
    filled.push({ ...row, stripeCustomerId });
  }
  return filled;
}

export type CustomerBackfill = {
  rowId: string;
  organizationId: string;
  stripeSubscriptionId: string;
  stripeCustomerId: string | null;
  /** Set when Stripe couldn't be read for this row; nothing was written. */
  error?: string;
};

/**
 * Live rows that name a Stripe subscription but no customer, with the customer
 * Stripe has for each. Writes it only with `apply`. Spans orgs unless
 * `organizationIds` narrows it: this is an operator backfill.
 */
export async function backfillSubscriptionCustomers(
  stripe: Stripe,
  options: { apply: boolean; organizationIds?: string[] }
): Promise<CustomerBackfill[]> {
  const rows = await db.query.subscription.findMany({
    where: and(
      inArray(schema.subscription.status, LIVE_SUBSCRIPTION_STATUSES),
      isNotNull(schema.subscription.stripeSubscriptionId),
      isNull(schema.subscription.stripeCustomerId),
      options.organizationIds
        ? inArray(schema.subscription.referenceId, options.organizationIds)
        : undefined
    ),
  });

  const results: CustomerBackfill[] = [];
  for (const row of rows) {
    const found = {
      rowId: row.id,
      organizationId: row.referenceId,
      stripeSubscriptionId: row.stripeSubscriptionId ?? "",
    };
    let stripeCustomerId: string | null;
    try {
      stripeCustomerId = stripeCustomerIdOf(
        await stripe.subscriptions.retrieve(found.stripeSubscriptionId)
      );
    } catch (error) {
      results.push({
        ...found,
        stripeCustomerId: null,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (options.apply && stripeCustomerId) {
      await setSubscriptionCustomer(
        row.id,
        found.stripeSubscriptionId,
        stripeCustomerId
      );
    }
    results.push({ ...found, stripeCustomerId });
  }
  return results;
}
