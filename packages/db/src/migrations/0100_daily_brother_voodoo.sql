-- Template editor (plan 088): bound every lock wait in this migration.
-- drizzle-kit migrate applies pending migrations in one transaction, so the
-- ALTER TABLE "template" / "template_version" ACCESS EXCLUSIVE locks are held
-- through the backfill until commit. Behind a long open transaction on either
-- table, an ALTER without a timeout would queue every template query behind
-- it; with one, the migration fails after 5 s and is re-run at a quiet time.
-- SET LOCAL ends with the transaction. Added by hand after drizzle-kit
-- generate, like the backfill at the end.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
CREATE TABLE "template_library_file" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"path" text NOT NULL,
	"source" text NOT NULL,
	"source_hash" text NOT NULL,
	"last_edited_from" text,
	"last_edited_by" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "template_library_file_version" (
	"id" text PRIMARY KEY NOT NULL,
	"library_file_id" text NOT NULL,
	"source" text NOT NULL,
	"source_hash" text NOT NULL,
	"version" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"created_by" text
);
--> statement-breakpoint
ALTER TABLE "template" ADD COLUMN "bundle_hash" text;--> statement-breakpoint
ALTER TABLE "template" ADD COLUMN "published_bundle_hash" text;--> statement-breakpoint
ALTER TABLE "template" ADD COLUMN "library_imports" text[];--> statement-breakpoint
ALTER TABLE "template" ADD COLUMN "visual_editable" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "template" ADD COLUMN "engine_issues" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "template_version" ADD COLUMN "source_hash" text;--> statement-breakpoint
ALTER TABLE "template_version" ADD COLUMN "library_hashes" jsonb;--> statement-breakpoint
ALTER TABLE "template_version" ADD COLUMN "last_edited_from" text;--> statement-breakpoint
ALTER TABLE "template_library_file" ADD CONSTRAINT "template_library_file_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_library_file" ADD CONSTRAINT "template_library_file_last_edited_by_user_id_fk" FOREIGN KEY ("last_edited_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_library_file_version" ADD CONSTRAINT "template_library_file_version_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "template_library_file_version" ADD CONSTRAINT "template_library_file_version_file_fk" FOREIGN KEY ("library_file_id") REFERENCES "public"."template_library_file"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "template_library_file_org_path_idx" ON "template_library_file" USING btree ("organization_id","path");--> statement-breakpoint
CREATE UNIQUE INDEX "template_library_file_version_file_version_idx" ON "template_library_file_version" USING btree ("library_file_id","version");--> statement-breakpoint
-- Template editor (plan 088, design §5.2): backfill template.source_hash so
-- every row with source carries the server's hash. Null today on dashboard
-- creates and both duplicate routes; stale after a version restore. Same
-- bytes as the CLI's hash and @wraps/template-engine's sourceHash (sha256
-- hex of the UTF-8 source). Touches only source_hash, never updated_at.
UPDATE "template" SET "source_hash" = encode(sha256(convert_to("source", 'UTF8')), 'hex') WHERE "source" IS NOT NULL AND ("source_hash" IS NULL OR "source_hash" <> encode(sha256(convert_to("source", 'UTF8')), 'hex'));
