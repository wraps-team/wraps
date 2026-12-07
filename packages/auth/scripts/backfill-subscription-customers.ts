/**
 * One-off backfill: record the Stripe customer on live subscription rows that
 * name a Stripe subscription but no customer.
 *
 * A checkout that reuses an org's free-plan row records the subscription id
 * but, before `onSubscriptionComplete` started recording it, never the
 * customer. This reads each such subscription from Stripe and prints the
 * customer it would set; with --apply it writes it.
 *
 * Usage (from the repo root, with DATABASE_URL and STRIPE_SECRET_KEY set for
 * the target environment):
 *   pnpm --filter @wraps/db build
 *   pnpm exec tsx packages/auth/scripts/backfill-subscription-customers.ts           # dry run
 *   pnpm exec tsx packages/auth/scripts/backfill-subscription-customers.ts --apply   # write
 *
 * Reads Stripe only (subscriptions.retrieve). A row Stripe can't return is
 * reported and left alone.
 */

import Stripe from "stripe";

const APPLY = process.argv.includes("--apply");

async function main(): Promise<number> {
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  if (!(stripeKey && process.env.DATABASE_URL)) {
    console.error("Set DATABASE_URL and STRIPE_SECRET_KEY for the target.");
    return 1;
  }
  // Imported after the env check: @wraps/db connects on import.
  const { backfillSubscriptionCustomers } = await import(
    "../src/subscription-customer"
  );
  const stripe = new Stripe(stripeKey, { apiVersion: "2025-10-29.clover" });

  const results = await backfillSubscriptionCustomers(stripe, {
    apply: APPLY,
  });
  for (const r of results) {
    const outcome = r.error
      ? `skipped: ${r.error}`
      : `${APPLY ? "set" : "would set"} ${r.stripeCustomerId ?? "(none)"}`;
    console.info(
      `${r.organizationId}\t${r.rowId}\t${r.stripeSubscriptionId}\t${outcome}`
    );
  }
  const failed = results.filter((r) => r.error).length;
  console.info(
    `${results.length} row(s) missing a customer; ${failed} skipped; ${
      APPLY ? "written" : "dry run, nothing written (pass --apply)"
    }.`
  );
  return failed > 0 ? 2 : 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    const { message, code } = (error ?? {}) as {
      message?: unknown;
      code?: unknown;
    };
    console.error(
      `Backfill failed: ${String(message ?? "unknown error")}${
        code ? ` (${String(code)})` : ""
      }`
    );
    process.exit(1);
  }
);
