# Wraps Database (packages/db)

Drizzle ORM on Postgres (Neon). Multi-tenant: org-owned data is scoped by `organizationId`.
Read `src/schema/*.ts` for column, ID, timestamp, enum, JSONB, index-naming and relation
conventions; the rules below are the ones a schema file can't explain.

## Critical Rules

### 1. Org-Owned Tables Carry organizationId (cascade) and an Org Index

Give every new org-owned table an `organizationId` FK to `organization.id` with
`onDelete: "cascade"`, so its rows are deleted with their org, and an index led by
`organizationId` (its own, the first column of a composite, or the primary key) so
org-scoped queries (invariant 4) stay cheap. Copy the column from
`contact` in `src/schema/contacts.ts`.

Real exceptions today:

- **No `organizationId` column**:
  - the better-auth identity tables in `src/schema/auth.ts` (`user`, `session`, `account`,
    `verification`, `passkey`, `two_factor`, `device_code`, `organization`; `subscription`
    keys on `referenceId` instead) and the seven SCIM plugin tables in
    `src/schema/scim-provider.ts:44` (the plugin owns their shape);
  - the notification plugin tables `notification_delivery` and `inbox_presence`
    (comment at `src/schema/auth.ts:224`);
  - `waitlist` (pre-signup, no org yet);
  - child tables that reach their org through a cascading parent FK:
    `aws_account_permission` → `aws_account`, `contact_topic` → `contact`,
    `template_version` → `template`, `workflow_step_execution` → `workflow_execution`,
    `template_library_file_version` → `template_library_file`.
- **Nullable `organizationId` with `onDelete: "set null"`**: `aws_marketplace_subscription`,
  deliberately, because the row exists before the buyer has an org (comment at
  `src/schema/aws-marketplace.ts:44`).
- **No index led by `organizationId`**: the better-auth `member`, `invitation` and
  `statement` tables.

### 2. Unique Constraints Include organizationId

On an org-owned table, make a unique index per org, e.g.
`uniqueIndex("template_org_slug_idx").on(table.organizationId, table.slug)`, so one org's
values never block another's. Real exceptions today:

- globally unique tokens and external IDs: `api_key_key_hash_idx`, `template_room_id_idx`,
  `message_send_message_id_idx`, `aws_account.external_id`, `sso_provider.provider_id`,
  `aws_marketplace_subscription.license_arn`;
- indexes keyed on a parent FK that is already org-scoped: `message_send_dedup_idx`,
  `message_send_workflow_step_dedup_idx`, `workflow_execution_no_reentry_idx`,
  `ses_template_claim_account_region_name_idx` (`awsAccountId`, `region`,
  `templateName`: one claim per SES template), and the `message_send_diagnostic`
  primary key (`messageSendId`, `eventType`);
- tables with no `organizationId` (rule 1) key their unique indexes on their parent or
  their own columns instead.

A tenant's unique index also includes `tenant_id`, e.g.
`contact_unique_tenant_email_idx` on (`organizationId`, `tenantId`, `emailHash`).
The organization's own rows have their own unique indexes, `contact_unique_own_*` and
`topic_unique_own_slug_idx`. An own lookup by email, phone, external id or slug uses one
only because its `WHERE` is the same expression as `inScope`; change one, change the other.

### 3. Tenant-Owned Tables Take a TenantScope

`contact`, `topic`, `segment`, `batch_send` and `workflow` carry a nullable `tenant_id`:
NULL is the organization's own row, a value belongs to one of its tenants. A query on one
of them takes a `TenantScope` (`src/tenant-scope.ts`) and puts `inScope(table, scope)` in
its WHERE, which adds both conditions. `contact_event` and `workflow_execution` have no
`tenant_id`: keep their own `organization_id` condition and add `contactInScope(...)`, or
`inScope(contact, scope)` in a join on `contact`. The same goes for `message_send` when it is
read for one contact. For one contact, pass its id instead of the column. Use `contactInScope`
in `db.select()` queries, not in a `db.query` where: Drizzle rewrites every column there to the
queried table.
A list of one workflow's executions instead joins the contact by id alone, checks its scope in
the selected columns, and adds `exists (select 1 from workflow where id = $workflowId and
<inScope(workflow, scope)>)`, which names no column of the outer query, so Postgres evaluates
it once and not once per execution. The step figures of one workflow and the home page's recent
executions are scoped through the workflow too.
An insert of a tenant's row must call `holdLiveTenant(scope, tx)` first in its transaction and
write nothing when it returns false, because the foreign key accepts a deleted tenant.
A queue job names a broadcast or a workflow but no tenant: load the row with
`findBroadcastWithTenant` or `findWorkflowWithTenant` and build the scope from it.

The exception is a query about the one row that a row already loaded names, such as the
contact of a message row, or that a scoped lookup in the same request returned. It takes the
id and `organizationId`, keeps the `organization_id` condition, has a comment that starts with
`All tenants:`, and is in the `exempt` list of `tenant-scope-db.test.ts` with that reason.
The workflow workers' functions on an execution or a step execution are the same exception: they
touch only that execution's state and its workflow's counters, and the worker checks the contact in
the workflow's scope when an execution starts and before each step.

The other exception is a count or a job over every tenant, such as a plan limit or a cleanup. A
new one has a name that ends in `AllTenants`, a comment that starts with `All tenants:` and gives
the reason, and an entry in `exempt` with that reason. It keeps the `organization_id` condition
unless it works on every organization.

Write `contact_topic` only through `contact-topics.ts`: each function checks in the same
statement that the contact and the topic are in the scope.

Outside `packages/db`, reach the five tables with a `tenant_id`, and also `contact_topic`,
`contact_event`, `workflow_execution` and `workflow_step_execution`, only through a function in
`src/repositories`. `baseline/architecture.test.ts` fails on a direct query.

`ownScopeForNow` is temporary: it marks a caller that doesn't know the row's tenant yet.
Don't add a use.

`tenant-scope-db.test.ts` lists every exported function of the thirteen modules it reads
(`contacts`, `contact-topics`, `topics`, `broadcasts`, `segments`, `events`,
`message-sends`, `template-delete-blockers`, `change-markers`, `references`,
`segment-evaluator`, `workflows`, `workflow-executions`). A new one fails there until you
give it a case, or a reason why it takes no scope.

### 4. User FKs: set null for Authorship, cascade for Identity

Authorship and audit FKs (`createdBy`, `lastEditedBy`, `grantedBy`, `decidedBy`, and the
`userId` on `audit_log`, `ai_usage_log`, `sso_provider`, `scim_provider`) use
`onDelete: "set null"` and stay nullable, so content and history outlive the user who made
them. Identity and membership rows cascade with their user: the better-auth tables in
`src/schema/auth.ts`, the SCIM identity tables in `src/schema/scim-provider.ts`, and
`aws_account_permission.userId`.

## Production vs Dev Database

Two separate Neon databases exist:
- **Dev** (`ep-autumn-block-*`): `apps/web/.env.local`, test data only.
- **Production** (`ep-damp-heart-*`): real customer data. No file on disk holds its URL; it
  lives in 1Password at `op://Wraps/web-production/DATABASE_URL`. The Wraps vault is not
  granted to the agents' service account, so reading it uses Jarod's desktop `op` session
  and needs his yes in that session.

Query production read-only, with a timeout, without printing the URL:

```bash
scripts/db-prod-query.sh "select id, slug from organization where slug = 'example'"
```

The pooled endpoint rejects startup options (`PGOPTIONS`, `?options=`), so the script sets
`transaction read only` and `statement_timeout` inside the transaction instead.

When asked to analyze data or run queries, use production unless told to use dev.

## Migration Workflow

Generate migrations with `pnpm --filter @wraps/db db:generate`; the rules for the
generated files are in `src/migrations/CLAUDE.md`.

### CONCURRENT Indexes (out-of-band)

drizzle-kit wraps every migration in a transaction, which rejects
`CREATE INDEX CONCURRENTLY`. For large tables where a blocking index build
is unacceptable, the DDL lives in a manifest and runs out-of-band.

**`scripts/index-manifest.ts` is the source of truth. Adding an index means
adding one entry there — not writing a script.** `migrate-indexes.ts` runs the
whole list; the per-area `create-*.ts` scripts are three-line wrappers around
`runIndexSubset` that exist only because migration `-- NOTE:` comments name
them. Do not hand-roll a connection, and do not put DDL in a script.

1. **Declare the index in `schema/*.ts`.** Drizzle's snapshot will then list it
   as existing. Leave the generated `meta/*_snapshot.json` and `_journal.json`
   exactly as produced — schema and snapshot keep declaring the index while the
   SQL no longer creates it. That asymmetry IS the pattern, not drift;
   `drizzle-kit check` still passes.
2. **Strip the `CREATE INDEX` statements** from the generated migration SQL,
   leaving a `-- NOTE:` pointer. `0070_supreme_nick_fury.sql` is the precedent
   for a NOTE-only migration; `0055` and `0086` show one alongside real DDL.
3. **Add one entry to `CONCURRENT_INDEXES`** in `scripts/index-manifest.ts`
   with `name`, `purpose` (what degrades without it), and `ddl`. The `ddl` must
   be `CONCURRENTLY` + `IF NOT EXISTS` so re-runs are free.
4. **Optionally add a wrapper** under `scripts/` if a migration NOTE names one:
   `runIndexSubset(["<index_name>"])`, nothing else. Mirror
   `create-contact-event-analytics-index.ts`.
5. **Document the deploy order**: `db:migrate` first, then
   `pnpm --filter @wraps/db db:migrate-indexes` (or the named wrapper), then
   ship the code that relies on the index.

**Use `pg`, never `@neondatabase/serverless`.** The Neon serverless driver
speaks only to Neon's WebSocket proxy, so on RDS, Supabase, Docker — any
self-hosted Postgres — every statement dies in the handshake, which surfaced
as a useless `[object ErrorEvent]`. It is also a devDependency, absent from a
production self-hosted install. `baseline/architecture.test.ts` enforces this
on `migrate-indexes.ts` and `run-index-subset.ts`.

Reference: `scripts/index-manifest.ts`, `scripts/run-index-subset.ts`.

#### Foreign keys on a big table: NOT VALID, then validate

Add the constraint `NOT VALID` in the migration so it scans nothing, and list it in
`CONSTRAINT_VALIDATIONS` in `scripts/index-manifest.ts`. `migrate-indexes.ts` then runs
`VALIDATE CONSTRAINT` (a lock that lets reads and writes through) after the creates and
before the drops, checks `pg_constraint.convalidated`, and exits 1 if one is missing or not
valid. Re-runs are free. The `*_org_tenant_fk` constraints are the example.

#### These scripts need a DIRECT connection

They resolve their connection via `resolveDirectDatabaseUrl()`, which prefers
**`DATABASE_DIRECT_URL`** and falls back to `DATABASE_URL`. Set the direct
variable whenever the database sits behind a transaction-mode pooler
(PlanetScale PSBouncer on `:6432`, PgBouncer generally): such a pooler assigns
a server connection per transaction, while `CREATE INDEX CONCURRENTLY` needs
one session held across several table passes.

The trap is the error text. A pooler rejects it with
`CREATE INDEX CONCURRENTLY cannot run inside a transaction block` — **byte
identical** to what the drizzle migrator produces for a completely different
reason (drizzle wraps all migrations in one transaction). Same message, two
unrelated causes. `resolveDirectDatabaseUrl` warns when the URL looks pooled
so the two are distinguishable.

Applications keep using the pooled `DATABASE_URL`; only DDL needs the direct
endpoint.

#### Verify validity, not just existence

A `CONCURRENTLY` build that fails partway leaves an **invalid** index behind.
`IF NOT EXISTS` then silently skips it on the next run, so a green re-run can
still mean no usable index — the planner ignores invalid ones.

```sql
SELECT c.relname, i.indisvalid
FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
WHERE c.relname = '<index_name>';
```

`indisvalid = false` → `DROP INDEX CONCURRENTLY <name>;` and re-run.

Config in `drizzle.config.ts` reads env from `apps/web/.env.local`.
