ALTER TABLE "agent" ADD COLUMN "callback_secret_hash" text;--> statement-breakpoint
ALTER TABLE "agent" ADD COLUMN "callback_secret_prev_hash" text;--> statement-breakpoint
ALTER TABLE "agent" ADD COLUMN "callback_secret_rotated_at" timestamp;--> statement-breakpoint
ALTER TABLE "agent" ADD COLUMN "callback_secret_pending_hashes" text[];--> statement-breakpoint
ALTER TABLE "agent" ADD COLUMN "callback_secret_seen_at" timestamp;