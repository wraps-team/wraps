/**
 * Every index this schema declares but no migration creates.
 *
 * drizzle-kit wraps all migrations in a single transaction, and Postgres
 * refuses `CREATE INDEX CONCURRENTLY` inside a transaction block. So for tables
 * large enough that a blocking build is unacceptable, the migration ships with
 * the CREATE INDEX stripped (leaving a `-- NOTE:` pointer) and the index is
 * created out-of-band from here.
 *
 * This is the source of truth. `migrate-indexes.ts` runs the whole list; the
 * individual `create-*.ts` scripts run their own subset for targeted re-runs.
 * Adding an index means adding one entry here — not editing a script.
 */

export type ConcurrentIndex = {
  /** Index name, used for the post-create validity check. */
  name: string;
  /** Why it exists and what degrades without it. */
  purpose: string;
  /** DDL. Must be CONCURRENTLY + IF NOT EXISTS so re-runs are free. */
  ddl: string;
};

/**
 * Prerequisites that must run before the indexes. Not CONCURRENTLY, and not
 * always permitted: some managed providers restrict extension creation. A
 * failure here should skip the dependent indexes, not abort the whole run.
 */
export const INDEX_PREREQUISITES = [
  {
    name: "pg_trgm",
    ddl: "CREATE EXTENSION IF NOT EXISTS pg_trgm",
    /** Indexes that cannot be built if this prerequisite fails. */
    dependents: [
      "message_send_search_recipient_trgm_idx",
      "message_send_search_subject_trgm_idx",
      "message_send_search_from_trgm_idx",
    ],
  },
] as const;

export const CONCURRENT_INDEXES: ConcurrentIndex[] = [
  {
    name: "message_send_dedup_idx",
    purpose:
      "Send deduplication: UNIQUE on (batchSendId, contactId). This is what stops a redelivered chunk from sending the same contact twice — the claim INSERT relies on it conflicting. Losing it does not degrade performance, it duplicates mail.",
    ddl: 'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "message_send_dedup_idx" ON "message_send" ("batch_send_id", "contact_id") WHERE contact_id IS NOT NULL',
  },
  {
    name: "contact_keyset_idx",
    purpose:
      "Batch-sender resume: keyset pagination over (organizationId, createdAt, id).",
    ddl: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "contact_keyset_idx" ON "contact" ("organization_id", "created_at", "id")',
  },
  {
    name: "contact_org_id_idx",
    purpose:
      "Broadcast chunking: getContactsChunk pages with `organization_id = ? AND id > ? ORDER BY id`. Without it Postgres falls back to a contact_pkey scan filtered by org, reading other tenants' rows on every one of ~16k chunk queries in a large send.",
    ddl: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "contact_org_id_idx" ON "contact" ("organization_id", "id")',
  },
  {
    name: "message_send_org_created_idx",
    purpose: "Email log listing, ordered by creation time within an org.",
    ddl: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "message_send_org_created_idx" ON "message_send" ("organization_id", "created_at")',
  },
  {
    name: "message_send_org_channel_sent_at_idx",
    purpose: "Per-channel send history and sent-at ordering.",
    ddl: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "message_send_org_channel_sent_at_idx" ON "message_send" ("organization_id", "channel", "sent_at")',
  },
  {
    name: "message_send_search_recipient_trgm_idx",
    purpose: "Email search: fuzzy recipient match. Requires pg_trgm.",
    ddl: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "message_send_search_recipient_trgm_idx" ON "message_send" USING gin (recipient gin_trgm_ops)',
  },
  {
    name: "message_send_search_subject_trgm_idx",
    purpose: "Email search: fuzzy subject match. Requires pg_trgm.",
    ddl: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "message_send_search_subject_trgm_idx" ON "message_send" USING gin (subject gin_trgm_ops) WHERE subject IS NOT NULL',
  },
  {
    name: "message_send_search_from_trgm_idx",
    purpose: "Email search: fuzzy sender match. Requires pg_trgm.",
    ddl: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "message_send_search_from_trgm_idx" ON "message_send" USING gin ("from" gin_trgm_ops) WHERE "from" IS NOT NULL',
  },
  {
    name: "message_send_workflow_step_dedup_idx",
    purpose:
      "Workflow send deduplication (plan 034): UNIQUE on (workflowExecutionId, stepId), partial on both being non-null so historical rows (step_id added after the fact) and non-workflow rows (no workflowExecutionId) never collide. This is what the workflow claim-before-send INSERT relies on to close the send-then-record duplicate-send window. Losing it does not degrade performance, it duplicates mail.",
    ddl: 'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "message_send_workflow_step_dedup_idx" ON "message_send" ("workflow_execution_id", "step_id") WHERE workflow_execution_id IS NOT NULL AND step_id IS NOT NULL',
  },
  {
    name: "contact_event_org_created_idx",
    purpose:
      "Contacts-analytics period scans: countContactEventsInPeriod, countActiveContactsWithEvents, getDailyContactEventCounts and getTopContactEventNames all filter contact_event by (organization_id, created_at). Without it each dashboard load sequentially scans every event the org has retained — up to the 2-year TTL backstop — four times per load.",
    ddl: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "contact_event_org_created_idx" ON "contact_event" ("organization_id", "created_at")',
  },
  {
    name: "notification_org_created_idx",
    purpose:
      "Organization cleanup and export: both page through an org's notifications by time. Without it they scan the whole notification table filtered by organization_id. Declared in schema/auth.ts; the migration (0094) strips the CREATE INDEX.",
    ddl: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "notification_org_created_idx" ON "notification" ("organization_id", "created_at")',
  },
  {
    name: "notification_user_created_idx",
    purpose:
      "The inbox list query: listing a user's notifications newest first. Without it each inbox open sorts every row the user has ever received.",
    ddl: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "notification_user_created_idx" ON "notification" ("user_id", "created_at")',
  },
  {
    name: "notification_created_idx",
    purpose:
      "Time-ordered scans of the notification table (retention sweeps, backfills). Without it they scan the whole table.",
    ddl: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "notification_created_idx" ON "notification" ("created_at")',
  },
  {
    name: "message_send_org_recipient_lower_idx",
    purpose:
      "Address drill-down: find every send to one address within an org, case-insensitively (lower(recipient)). Without it each address lookup scans the org's sends. No index on recipient exists.",
    ddl: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "message_send_org_recipient_lower_idx" ON "message_send" ("organization_id", lower("recipient"), "created_at")',
  },
  {
    name: "message_send_org_problem_sent_at_idx",
    purpose:
      "Addresses drill-down: window scan over only the problem rows (bounced, complained or suppressed), so the top-addresses query does not read every email send in the window. The predicate matches the query's WHERE exactly.",
    ddl: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "message_send_org_problem_sent_at_idx" ON "message_send" ("organization_id", "sent_at") WHERE "channel" = \'email\' AND ("bounced_at" IS NOT NULL OR "complained_at" IS NOT NULL OR "suppressed_at" IS NOT NULL)',
  },
  {
    name: "message_send_org_message_id_idx",
    purpose:
      "A provider message id is unique per org: UNIQUE on (organization_id, message_id), replacing the global message_send_message_id_idx so one org's message id never blocks another's. Not yet declared in schema/batch.ts: the migration that declares it also drops the global index, and only after this one is built and valid everywhere. Rows are globally unique today, so the build cannot fail on data.",
    ddl: 'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "message_send_org_message_id_idx" ON "message_send" ("organization_id", "message_id")',
  },
  {
    name: "message_send_email_template_idx",
    purpose:
      "Foreign key index for message_send.email_template_id (ON DELETE SET NULL). Without it, deleting a template scans all of message_send to null the references; one such delete took 25.7 s in production. Partial: most rows carry no template.",
    ddl: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "message_send_email_template_idx" ON "message_send" ("email_template_id") WHERE email_template_id IS NOT NULL',
  },
  {
    name: "message_send_aws_account_idx",
    purpose:
      "Foreign key index for message_send.aws_account_id (ON DELETE SET NULL). Without it, deleting an AWS account scans all of message_send. Partial: most rows carry no account id.",
    ddl: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "message_send_aws_account_idx" ON "message_send" ("aws_account_id") WHERE aws_account_id IS NOT NULL',
  },
  {
    name: "audit_log_org_resource_idx",
    purpose:
      "Contact creation record lookup: the audit row for one contact (organization_id, resource_id). Without it every contact detail scans the org's audit log.",
    ddl: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS "audit_log_org_resource_idx" ON "audit_log" ("organization_id", "resource_id")',
  },
];

export type DroppedIndex = {
  /** Index name. */
  name: string;
  /** Why no query needs it any more. */
  reason: string;
  /** DDL. Must be CONCURRENTLY + IF EXISTS so re-runs are free. */
  ddl: string;
};

/**
 * Indexes the schema no longer declares. A migration cannot drop them without
 * an ACCESS EXCLUSIVE lock held for the whole migration transaction, so the
 * migration carries a `-- NOTE:` and the drop runs here, after the creates.
 * A drop that failed partway leaves the index INVALID but present; the
 * IF EXISTS re-run finishes it.
 */
export const DROPPED_INDEXES: DroppedIndex[] = [
  {
    name: "message_send_status_idx",
    reason:
      "(batch_send_id, status): message_send_batch_idx serves the per-batch counts. It was the only index on a column that the delivered/open/click updates change, so it blocked HOT updates.",
    ddl: 'DROP INDEX CONCURRENTLY IF EXISTS "message_send_status_idx"',
  },
  {
    name: "message_send_org_idx",
    reason: "(organization_id): a prefix of every org-led message_send index.",
    ddl: 'DROP INDEX CONCURRENTLY IF EXISTS "message_send_org_idx"',
  },
  {
    name: "message_send_channel_idx",
    reason: "(channel): leads no query.",
    ddl: 'DROP INDEX CONCURRENTLY IF EXISTS "message_send_channel_idx"',
  },
  {
    name: "message_send_source_type_idx",
    reason: "(source_type): leads no query.",
    ddl: 'DROP INDEX CONCURRENTLY IF EXISTS "message_send_source_type_idx"',
  },
  {
    name: "message_send_created_at_idx",
    reason:
      "(created_at): every created_at query also filters organization_id, which message_send_org_created_idx serves.",
    ddl: 'DROP INDEX CONCURRENTLY IF EXISTS "message_send_created_at_idx"',
  },
];
