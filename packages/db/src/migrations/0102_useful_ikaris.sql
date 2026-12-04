-- message_send_status gains 'skipped' (plan 099b): a recipient excluded before
-- the send because a required template variable was missing. drizzle's migrator
-- applies every pending migration in ONE transaction. Postgres allows ADD VALUE
-- inside it, but the new label cannot be used until that transaction commits.
-- So neither this migration nor any later one that can apply in the same run may
-- use 'skipped': no DEFAULT, CHECK, partial index or backfill naming it. The
-- code that writes it ships in a later PR, after this one has been applied.
-- Added by hand after drizzle-kit generate.
ALTER TYPE "public"."message_send_status" ADD VALUE 'skipped';
