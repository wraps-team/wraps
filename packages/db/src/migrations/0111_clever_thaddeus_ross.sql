-- NOTE: the eight CREATE INDEX statements drizzle generated for
-- batch_send_org_tenant_idx, contact_unique_tenant_email_idx,
-- contact_unique_tenant_phone_idx, contact_unique_tenant_external_id_idx,
-- contact_org_tenant_id_idx, topic_unique_tenant_slug_idx,
-- segment_org_tenant_idx and workflow_org_tenant_idx are stripped. A drizzle
-- migration runs in one transaction, which rejects CREATE INDEX CONCURRENTLY
-- and would hold a SHARE lock on contact, segment, batch_send and workflow for
-- a plain build. They run out-of-band, CONCURRENTLY, from
-- packages/db/scripts/index-manifest.ts (CONCURRENT_INDEXES) via
-- `pnpm --filter @wraps/db db:migrate-indexes`, after this migration.
--
-- The five *_org_tenant_fk constraints are added NOT VALID, which takes only a
-- brief lock and scans nothing. `db:migrate-indexes` validates them afterwards
-- (CONSTRAINT_VALIDATIONS in the same manifest), holding only SHARE UPDATE
-- EXCLUSIVE while it scans. Added by hand after drizzle-kit generate.
--
-- Bound every lock wait. drizzle-kit migrate applies pending migrations in one
-- transaction, so the ACCESS EXCLUSIVE locks the ADD COLUMN statements take on
-- batch_send, message_send, contact, topic, segment and workflow are held until
-- commit. Behind a long open transaction on any of them, an ALTER without a
-- timeout would queue every query on that table behind it; with one, a lock
-- wait that exceeds 5 s fails the migration, the whole transaction rolls back
-- (the journal row too) and a rerun is safe. SET LOCAL ends with the
-- transaction.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "tenant" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"name" text NOT NULL,
	"display_name" text,
	"logo" text,
	"brand_color" text,
	"default_from" text,
	"default_from_name" text,
	"default_reply_to" text,
	"default_aws_account_id" text,
	"deleted_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "batch_send" ADD COLUMN "tenant_id" text;--> statement-breakpoint
ALTER TABLE "message_send" ADD COLUMN "tenant_name" text;--> statement-breakpoint
ALTER TABLE "contact" ADD COLUMN "tenant_id" text;--> statement-breakpoint
ALTER TABLE "topic" ADD COLUMN "tenant_id" text;--> statement-breakpoint
ALTER TABLE "segment" ADD COLUMN "tenant_id" text;--> statement-breakpoint
ALTER TABLE "workflow" ADD COLUMN "tenant_id" text;--> statement-breakpoint
ALTER TABLE "tenant" ADD CONSTRAINT "tenant_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant" ADD CONSTRAINT "tenant_default_aws_account_id_aws_account_id_fk" FOREIGN KEY ("default_aws_account_id") REFERENCES "public"."aws_account"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_org_name_idx" ON "tenant" USING btree ("organization_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_org_id_idx" ON "tenant" USING btree ("organization_id","id");--> statement-breakpoint
ALTER TABLE "batch_send" ADD CONSTRAINT "batch_send_org_tenant_fk" FOREIGN KEY ("organization_id","tenant_id") REFERENCES "public"."tenant"("organization_id","id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "contact" ADD CONSTRAINT "contact_org_tenant_fk" FOREIGN KEY ("organization_id","tenant_id") REFERENCES "public"."tenant"("organization_id","id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "topic" ADD CONSTRAINT "topic_org_tenant_fk" FOREIGN KEY ("organization_id","tenant_id") REFERENCES "public"."tenant"("organization_id","id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "segment" ADD CONSTRAINT "segment_org_tenant_fk" FOREIGN KEY ("organization_id","tenant_id") REFERENCES "public"."tenant"("organization_id","id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
ALTER TABLE "workflow" ADD CONSTRAINT "workflow_org_tenant_fk" FOREIGN KEY ("organization_id","tenant_id") REFERENCES "public"."tenant"("organization_id","id") ON DELETE no action ON UPDATE no action NOT VALID;
