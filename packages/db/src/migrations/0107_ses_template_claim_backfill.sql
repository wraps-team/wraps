-- Custom SQL migration file, put your code below! --
-- Runs once the code that records claims is live, after 0106.
-- 1. Drops update-only claims (created_by_wraps_at null) on names no template
--    of the org uses any more. Wraps no longer publishes under such a name,
--    so an SES template the customer creates under it later stays theirs.
--    Claims Wraps recorded creating are kept.
-- 2. Runs 0106's claim backfill again, for templates published from Wraps
--    between that migration and this one. Same statement, same rules; a claim
--    that already exists is left as it is.
DELETE FROM "ses_template_claim"
WHERE "ses_template_claim"."created_by_wraps_at" IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM "template"
    WHERE "template"."organization_id" = "ses_template_claim"."organization_id"
      AND "template"."ses_template_name" = "ses_template_claim"."template_name"
  );
--> statement-breakpoint
INSERT INTO "ses_template_claim" ("id", "organization_id", "aws_account_id", "region", "template_name", "template_id", "created_by_wraps_at", "created_at")
SELECT DISTINCT ON ("aws_account"."id", "aws_account"."region", "template"."ses_template_name")
  gen_random_uuid()::text,
  "template"."organization_id",
  "aws_account"."id",
  "aws_account"."region",
  "template"."ses_template_name",
  "template"."id",
  NULL,
  now()
FROM "template"
JOIN "aws_account" ON "aws_account"."organization_id" = "template"."organization_id"
WHERE "template"."ses_template_name" IS NOT NULL
  AND "template"."pushed_from_cli" = false
  AND "template"."published_at" >= "aws_account"."created_at"
  AND (
    SELECT count(*) FROM "aws_account" AS "org_account"
    WHERE "org_account"."organization_id" = "template"."organization_id"
  ) = 1
ORDER BY "aws_account"."id", "aws_account"."region", "template"."ses_template_name", "template"."created_at", "template"."id"
ON CONFLICT ("aws_account_id", "region", "template_name") DO NOTHING;
