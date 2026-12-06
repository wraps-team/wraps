-- Template editor op log and drafts (plan 089a): two new, empty tables plus
-- their indexes and FKs; nothing existing changes. Plain CREATE INDEX is fine
-- on empty tables. Each ADD CONSTRAINT ... FOREIGN KEY takes a SHARE ROW
-- EXCLUSIVE lock on the table it references (organization, template, user,
-- api_key), which waits behind any open write there and queues new writes
-- behind itself. Bound that wait, as 0100 and 0101 do, so a long open
-- transaction fails this migration after 5 s instead of stalling those
-- tables; it is re-run at a quiet time. SET LOCAL ends with the transaction.
-- Added by hand after drizzle-kit generate.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "template_draft" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"template_id" text NOT NULL,
	"turn_id" text NOT NULL,
	"source" text NOT NULL,
	"client" text,
	"base_bundle_hash" text NOT NULL,
	"base_entry" text NOT NULL,
	"entry" text NOT NULL,
	"bundle_hash" text NOT NULL,
	"status" text NOT NULL,
	"created_by" text,
	"api_key_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "template_op" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"template_id" text NOT NULL,
	"seq" bigint NOT NULL,
	"draft_id" text,
	"source" text NOT NULL,
	"client" text,
	"turn_id" text,
	"user_id" text,
	"api_key_id" text,
	"ops" jsonb NOT NULL,
	"inverse" jsonb NOT NULL,
	"base_bundle_hash" text NOT NULL,
	"result_bundle_hash" text NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "template_draft" ADD CONSTRAINT "template_draft_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_draft" ADD CONSTRAINT "template_draft_template_id_template_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."template"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_draft" ADD CONSTRAINT "template_draft_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_draft" ADD CONSTRAINT "template_draft_api_key_id_api_key_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."api_key"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_op" ADD CONSTRAINT "template_op_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_op" ADD CONSTRAINT "template_op_template_id_template_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."template"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_op" ADD CONSTRAINT "template_op_draft_id_template_draft_id_fk" FOREIGN KEY ("draft_id") REFERENCES "public"."template_draft"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_op" ADD CONSTRAINT "template_op_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_op" ADD CONSTRAINT "template_op_api_key_id_api_key_id_fk" FOREIGN KEY ("api_key_id") REFERENCES "public"."api_key"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "template_draft_org_template_status_idx" ON "template_draft" USING btree ("organization_id","template_id","status");--> statement-breakpoint
CREATE INDEX "template_draft_template_idx" ON "template_draft" USING btree ("template_id");--> statement-breakpoint
CREATE UNIQUE INDEX "template_draft_open_turn_idx" ON "template_draft" USING btree ("organization_id","template_id","turn_id") WHERE status = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX "template_op_org_template_seq_idx" ON "template_op" USING btree ("organization_id","template_id","seq");--> statement-breakpoint
CREATE INDEX "template_op_draft_seq_idx" ON "template_op" USING btree ("draft_id","seq");--> statement-breakpoint
CREATE INDEX "template_op_template_idx" ON "template_op" USING btree ("template_id");