-- Template variable schema (plan 099a): nullable, no backfill: rows fill as
-- templates are next compiled. Null means "not derived", never "no
-- variables". Bound the ACCESS EXCLUSIVE lock wait on "template" and
-- "template_version" so a long open transaction fails this migration after
-- 5 s instead of queueing every template query behind it. SET LOCAL ends
-- with the transaction. Added by hand after drizzle-kit generate.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "template" ADD COLUMN "variable_schema" jsonb;--> statement-breakpoint
ALTER TABLE "template_version" ADD COLUMN "variable_schema" jsonb;