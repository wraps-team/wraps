-- The org's own Stripe customer: one nullable column, no default, so no
-- rewrite. ADD COLUMN takes an ACCESS EXCLUSIVE lock on organization, which
-- every request reads; behind a long open transaction it would queue them
-- all. Bound that wait, as 0104 does, so the migration fails after 5 s
-- instead; it is re-run at a quiet time. SET LOCAL ends with the transaction.
-- Added by hand after drizzle-kit generate.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "organization" ADD COLUMN "stripe_customer_id" text;
