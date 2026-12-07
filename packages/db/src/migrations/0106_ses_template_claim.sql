CREATE TABLE "ses_template_claim" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"aws_account_id" text NOT NULL,
	"region" text NOT NULL,
	"template_name" text NOT NULL,
	"template_id" text,
	"created_by_wraps_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ses_template_claim" ADD CONSTRAINT "ses_template_claim_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ses_template_claim" ADD CONSTRAINT "ses_template_claim_aws_account_id_aws_account_id_fk" FOREIGN KEY ("aws_account_id") REFERENCES "public"."aws_account"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ses_template_claim" ADD CONSTRAINT "ses_template_claim_template_id_template_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."template"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ses_template_claim_account_region_name_idx" ON "ses_template_claim" USING btree ("aws_account_id","region","template_name");--> statement-breakpoint
CREATE INDEX "ses_template_claim_org_name_idx" ON "ses_template_claim" USING btree ("organization_id","template_name");--> statement-breakpoint
-- Claims for templates Wraps already published. Only orgs with exactly one AWS
-- account get them: the template row records no account, and with one account
-- that account is the only place Wraps can have published. Orgs with more than
-- one account get none, and so does a template last published before that
-- account was connected (it went to an earlier account). A row pushed from the
-- CLI gets none: its SES template was written with the customer's own
-- credentials. created_by_wraps_at stays null, so these claims allow an update
-- and never a delete. A claim that already exists is left as it is, so running
-- this again changes nothing.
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
