"use client";

import { Badge } from "@wraps/ui/components/ui/badge";
import { Button } from "@wraps/ui/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@wraps/ui/components/ui/card";
import { ArrowRight, ExternalLink } from "lucide-react";
import Link from "next/link";
import { CopyForAIButton } from "@/components/docs/copy-for-ai-button";
import { SectionHeading } from "@/components/docs/section-heading";
import { DocsLayout } from "@/components/docs-layout";
import {
  CodeBlock,
  CodeBlockBody,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockFilename,
  CodeBlockFiles,
  CodeBlockHeader,
  CodeBlockItem,
} from "@/components/ui/shadcn-io/code-block";

const curlExample = `curl -X GET https://api.wraps.dev/health

# Authenticated request
curl -X GET https://api.wraps.dev/contacts \\
  -H "Authorization: Bearer wraps_your_api_key"`;

const sdkExample = `import { createPlatformClient } from '@wraps.dev/client';

const client = createPlatformClient({
  apiKey: process.env.WRAPS_API_KEY,
});

const { data } = await client.GET('/v1/contacts/', {
  params: { query: { page: '1' } },
});`;

const triggerWorkflowExample = `curl -X POST https://api.wraps.dev/v1/workflows/:workflowId/trigger \\
  -H "Authorization: Bearer wraps_your_api_key" \\
  -H "Content-Type: application/json" \\
  -d '{
    "contactEmail": "user@example.com",
    "data": { "plan": "pro", "source": "api" }
  }'`;

const batchTriggerExample = `curl -X POST https://api.wraps.dev/v1/workflows/:workflowId/trigger/batch \\
  -H "Authorization: Bearer wraps_your_api_key" \\
  -H "Content-Type: application/json" \\
  -d '{
    "contacts": [
      { "contactEmail": "alice@example.com", "data": { "tier": "gold" } },
      { "contactEmail": "bob@example.com" }
    ],
    "data": { "campaign": "spring-2026" }
  }'`;

const retryExecutionExample = `curl -X POST https://api.wraps.dev/v1/workflows/executions/:executionId/retry \\
  -H "Authorization: Bearer wraps_your_api_key"`;

const cancelExecutionExample = `curl -X POST https://api.wraps.dev/v1/workflows/executions/:executionId/cancel \\
  -H "Authorization: Bearer wraps_your_api_key"`;

const batchStatusExample = `// GET /v1/batch/:id response
{
  "id": "batch_abc123",
  "status": "completed",
  "channel": "email",
  "name": "Spring Campaign",
  "totalRecipients": 5000,
  "processedRecipients": 5000,
  "sent": 4985,
  "delivered": 4970,
  "failed": 15,
  "skipped": 0,
  "opened": 3102,
  "clicked": 540,
  "bounced": 12,
  "complained": 1,
  "suppressed": 2,
  "startedAt": "2026-04-06T10:00:00.000Z",
  "completedAt": "2026-04-06T10:05:32.000Z",
  "createdAt": "2026-04-06T09:59:58.000Z"
}`;

const batchListExample = `// GET /v1/batch?pageSize=1 response
{
  "data": [
    {
      "id": "batch_abc123",
      "name": "Spring Campaign",
      "status": "completed",
      "channel": "email",
      "subject": "Spring is here",
      "totalRecipients": 5000,
      "processedRecipients": 5000,
      "sent": 4985,
      "delivered": 4970,
      "opened": 3102,
      "clicked": 540,
      "bounced": 12,
      "complained": 1,
      "suppressed": 2,
      "failed": 15,
      "skipped": 0,
      "scheduledFor": null,
      "startedAt": "2026-04-06T10:00:00.000Z",
      "completedAt": "2026-04-06T10:05:32.000Z",
      "createdAt": "2026-04-06T09:59:58.000Z",
      "template": { "id": "tmpl_1", "name": "Spring Newsletter" },
      "awsAccount": { "id": "aws_1", "name": "Production", "region": "us-east-1" }
    }
  ],
  "page": 1,
  "pageSize": 1,
  "total": 42
}`;

const batchRecipientsExample = `// GET /v1/batch/:id/recipients response
{
  "data": [
    {
      "id": "msg_1",
      "recipient": "user@example.com",
      "status": "bounced",
      "error": null,
      "bounceType": "Permanent",
      "bounceSubType": "General",
      "sentAt": "2026-04-06T10:00:01.000Z",
      "createdAt": "2026-04-06T10:00:00.000Z"
    }
  ],
  "limit": 50,
  "offset": 0,
  "total": 15
}`;

const batchClicksExample = `// GET /v1/batch/:id/clicks response
{
  "data": [
    { "url": "https://example.com/product", "count": 312 },
    { "url": "https://example.com/blog", "count": 88 }
  ],
  "unsubscribeCount": 19,
  "totalDistinctUrls": 2,
  "truncated": false
}`;

const domainsListExample = `// GET /v1/domains response
{
  "data": [
    {
      "identity": "example.com",
      "identityType": "DOMAIN",
      "sendingEnabled": true,
      "verificationStatus": "SUCCESS",
      "awsAccountId": "aws_1",
      "region": "us-east-1"
    }
  ],
  "accounts": [
    { "id": "aws_1", "accountId": "123456789012", "region": "us-east-1", "reachable": true }
  ]
}`;

const domainsDetailExample = `// GET /v1/domains/example.com response
{
  "identity": "example.com",
  "identityType": "DOMAIN",
  "verifiedForSending": true,
  "verificationStatus": "SUCCESS",
  "dkim": {
    "status": "SUCCESS",
    "signingAttributesOrigin": "AWS_SES",
    "tokens": ["abc123", "def456", "ghi789"]
  },
  "mailFromDomain": { "domain": "mail.example.com", "status": "SUCCESS" },
  "feedbackForwarding": true,
  "configurationSet": "wraps-email-default",
  "awsAccountId": "aws_1",
  "region": "us-east-1",
  "unreachableAccountIds": []
}`;

const domainsUnreachableExample = `// GET /v1/domains/example.com response (503)
{
  "error": "aws_account_unreachable",
  "message": "The wraps-console-access-role could not be assumed in any connected AWS account. Run \`wraps platform update-role\`.",
  "code": "INTERNAL_ERROR"
}`;

const templateDetailExample = `// GET /v1/templates/:id response
{
  "id": "tmpl_abc123",
  "name": "Welcome Email",
  "description": null,
  "subject": "Welcome to Acme!",
  "previewText": "Let's get you set up",
  "emailType": "transactional",
  "channel": "email",
  "status": "PUBLISHED",
  "slug": "welcome",
  "publishedAt": "2026-04-06T10:05:32.000Z",
  "createdAt": "2026-04-01T09:00:00.000Z",
  "updatedAt": "2026-04-06T10:05:32.000Z",
  "sourceHash": "8f14e45fceea167a5a36dedd4bea2543",
  "variables": [{ "name": "firstName", "fallback": "there" }],
  "lastEditedFrom": "api",
  "source": "export default function Welcome() { ... }",
  "compiledHtml": "<html>...</html>",
  "compiledText": "Welcome to Acme!...",
  "variableSchema": [
    {
      "name": "firstName",
      "sesName": "firstName",
      "type": "string",
      "required": false,
      "example": "Ada",
      "fallback": "there",
      "label": "First name"
    }
  ]
}`;

const templatePatchConflictExample = `// PATCH /v1/templates/:id response (409)
{
  "error": "conflict",
  "message": "Template was modified after ifUnmodifiedSince",
  "lastEditedFrom": "dashboard",
  "updatedAt": "2026-04-06T11:00:00.000Z"
}`;

const templatePublishExample = `// POST /v1/templates/:id/publish response
{
  "success": true,
  "sesTemplateName": "wraps-welcome-email",
  "publishedAt": "2026-04-06T10:05:32.000Z"
}`;

const contactTopicPatchExample = `# PATCH adds topics without removing existing ones
curl -X PATCH https://api.wraps.dev/v1/contacts/:id \\
  -H "Authorization: Bearer wraps_your_api_key" \\
  -H "Content-Type: application/json" \\
  -d '{ "topicIds": ["topic_new"] }'

# PUT replaces the topic list (topics left out become unsubscribed)
curl -X PUT https://api.wraps.dev/v1/contacts/:id/topics \\
  -H "Authorization: Bearer wraps_your_api_key" \\
  -H "Content-Type: application/json" \\
  -d '{ "topicIds": ["topic_a", "topic_b"] }'`;

const metricsExample = `curl -X GET "https://api.wraps.dev/v1/email/metrics?start_date=2026-08-25&end_date=2026-08-31&dimensions=period&granularity=daily" \\
  -H "Authorization: Bearer wraps_your_api_key"`;

const metricsResponseExample = `// GET /v1/email/metrics response
{
  "object": "metrics",
  "totals": {
    "sent": 1234,
    "delivered": 1200,
    "bounced": 12,
    "bouncedPermanent": 8,
    "bouncedTransient": 4,
    "bouncedUndetermined": 0,
    "complained": 1,
    "suppressed": 3,
    "opened": 640,
    "openedRaw": 705,
    "clicked": 210,
    "failed": 22,
    "costUsd": 0.1975
  },
  "data": [
    {
      "period": "2026-08-30",
      "sent": 180,
      "delivered": 176,
      "bounced": 1,
      "bouncedPermanent": 1,
      "bouncedTransient": 0,
      "bouncedUndetermined": 0,
      "complained": 0,
      "suppressed": 0,
      "opened": 92,
      "openedRaw": 101,
      "clicked": 30,
      "failed": 2,
      "costUsd": 0.0288
    }
  ],
  "meta": {
    "start_date": "2026-08-25T00:00:00.000Z",
    "end_date": "2026-08-31T00:00:00.000Z",
    "timezone": "UTC",
    "granularity": "daily",
    "dimensions": ["period"],
    "cost": {
      "currency": "USD",
      "basis": "monthly-average",
      "billingTimezone": "UTC",
      "includes": ["ses-outbound-sending"],
      "excludes": [
        "plan-base-fee",
        "data-transfer",
        "storage",
        "lambda",
        "dedicated-ip",
        "sends-not-made-through-wraps"
      ],
      "planSource": "current",
      "plans": { "acct_abc123": "ESSENTIALS" },
      "unattributed": 0
    }
  }
}`;

// ============================================================================
// MARKDOWN CONTENT FOR AI COPY
// ============================================================================

const SECTION_MD = {
  baseUrl: `## Base URL

All API requests are made to:

\`\`\`
https://api.wraps.dev
\`\`\`

The API follows REST conventions and returns JSON responses.`,

  authentication: `## Authentication

Authenticate using a Bearer token in the \`Authorization\` header:

\`\`\`
Authorization: Bearer wraps_your_api_key
\`\`\`

Two authentication methods are supported:

| Method | Format | Use Case |
|--------|--------|----------|
| API Key | \`wraps_*\` prefix | Server-to-server, SDK usage |
| Session Token | better-auth session | Dashboard, browser-based |

API keys are created in the Wraps dashboard under Settings > API Keys.`,

  endpoints: `## Endpoints

| Group | Description | Auth Required |
|-------|-------------|---------------|
| Health | Health check and API info | No |
| Contacts | Create, update, delete, and list contacts | Yes |
| Batch | Batch email sending for broadcasts | Yes |
| Email Metrics | Aggregate email metrics (sent, delivered, opens, clicks, bounces) | Yes |
| Email Logs | Paginated email delivery logs, with lookup by message ID | Yes |
| Events | Custom event ingestion for triggering workflows | Yes |
| Workflows | API-triggered workflow execution | Yes |
| Connections | AWS account connection management | Yes |
| Domains | Sending identity (domain) verification state, read live from SES | Yes |
| Templates | Email/SMS template CRUD, publish to SES, and CLI sync | Yes |
| Suppressions | SES suppression list per AWS account: list, add (single and bulk), and remove | Yes |
| Segments | Audience segment CRUD and condition preview (Pro plan required) | Yes |
| Agents | Leashed agent (addressable sender) management: create, kill switch, and approval queue | Yes |
| Webhooks | Receive SES delivery events | Secret-based |
| Unsubscribe | RFC 8058 one-click unsubscribe | Token-based |
| Tools | Free email deliverability tools | No |`,

  workflows: `## Workflows

Trigger, manage, and control workflow executions via the API. Workflows must have \`triggerType: "api"\` and be enabled.

### Trigger Workflow

\`POST /v1/workflows/:workflowId/trigger\`

Triggers a workflow for a single contact. Identify the contact by ID or email.

**Request body:**
| Field | Type | Required | Description |
|-------|------|----------|-------------|
| \`contactId\` | string | One of contactId/contactEmail | Contact UUID |
| \`contactEmail\` | string | One of contactId/contactEmail | Contact email address |
| \`data\` | object | No | Arbitrary data passed to the workflow |

**Response (200):**
\`\`\`json
{ "success": true, "message": "Workflow triggered successfully", "workflowId": "...", "workflowName": "...", "contactId": "..." }
\`\`\`

### Batch Trigger Workflow

\`POST /v1/workflows/:workflowId/trigger/batch\`

Trigger a workflow for multiple contacts in one request. Per-contact data is merged with common data. Duplicate contacts are automatically deduplicated.

**Request body:**
| Field | Type | Required | Description |
|-------|------|----------|-------------|
| \`contacts\` | array | Yes | Array of \`{ contactId?, contactEmail?, data? }\` |
| \`data\` | object | No | Common data merged into every trigger |

**Response (200):**
\`\`\`json
{ "success": true, "workflowId": "...", "workflowName": "...", "triggered": 42, "errors": [] }
\`\`\`

### Retry Failed Execution

\`POST /v1/workflows/executions/:executionId/retry\`

Retries a failed workflow execution from the step where it failed. Previously completed steps are preserved. Only executions with \`status: "failed"\` can be retried.

**Response (200):**
\`\`\`json
{ "success": true, "message": "Execution retry started" }
\`\`\`

### Cancel Execution

\`POST /v1/workflows/executions/:executionId/cancel\`

Cancels an active workflow execution. Cleans up any pending schedulers and adjusts workflow stats.

**Response (200):**
\`\`\`json
{ "success": true }
\`\`\``,

  batch: `## Batch Sending

Every \`/v1/batch\` route requires the Pro plan or above.

### Create Batch Send

\`POST /v1/batch\` -- Creates a batch send job and queues it for processing. Supports immediate and scheduled sends.

### List Batch Sends

\`GET /v1/batch\` -- Lists batch sends for the organization, newest first.

**Query parameters:**
| Parameter | Type | Description |
|-----------|------|-------------|
| \`page\` | number | Page number, default 1 |
| \`pageSize\` | number | Results per page, default 20, max 100 |
| \`status\` | string | Filter by \`draft\`, \`scheduled\`, \`queued\`, \`processing\`, \`completed\`, \`failed\`, or \`cancelled\` |
| \`channel\` | string | Filter by \`email\` or \`sms\` |
| \`search\` | string | Matches against name and subject |

**Response (200):** \`{ data: BatchSend[], page, pageSize, total }\` -- each item carries the same fields as \`GET /v1/batch/:id\` below, plus \`template\` and \`awsAccount\` summaries. \`total\` is the full filtered count, not the page length.

### Get Batch Status

\`GET /v1/batch/:id\` -- Returns the full status of a batch send job including progress tracking fields.

**Response (200):**
| Field | Type | Description |
|-------|------|-------------|
| \`id\` | string | Batch ID |
| \`status\` | string | \`queued\`, \`scheduled\`, \`processing\`, \`completed\`, \`failed\`, or \`cancelled\` |
| \`channel\` | string | \`email\` or \`sms\` |
| \`name\` | string or null | Batch name |
| \`totalRecipients\` | number | Total number of targeted recipients |
| \`processedRecipients\` | number | Recipients processed so far |
| \`sent\` | number | Successfully sent count |
| \`delivered\` | number | Delivered count |
| \`failed\` | number | Failed send count |
| \`skipped\` | number | Recipients skipped because the template's required variables were missing for them. Derived from per-recipient rows; 0 for broadcasts that predate them |
| \`opened\` | number | Opened count |
| \`clicked\` | number | Clicked count |
| \`bounced\` | number | Bounced count |
| \`complained\` | number | Spam complaint count |
| \`suppressed\` | number | Suppressed (SES suppression list) count |
| \`startedAt\` | string or null | ISO 8601 timestamp when processing began |
| \`completedAt\` | string or null | ISO 8601 timestamp when processing finished |
| \`createdAt\` | string | ISO 8601 creation timestamp |

Counts are maintained incrementally during the send and reflect SES events received so far.

### Get Batch Content

\`GET /v1/batch/:id/content\` -- Returns what a broadcast will send, or sent, in any status. Each field that \`PATCH /v1/batch/:id\` can set has the name its body uses; \`id\`, \`status\`, \`textContent\` and \`updatedAt\` can't be set there. A template-based broadcast returns \`templateId\`; the template is not rendered. Returns 404 for a batch id that doesn't belong to your organization. Needs \`broadcasts:read\` (API key scope \`campaigns:read\`).

**Response (200):** \`{ id, status, channel, name, subject, previewText, from, fromName, replyTo, templateId, htmlContent, textContent, variableMappings, body, senderId, audienceType, topicId, segmentId, awsAccountId, scheduledFor, updatedAt }\` -- every field but \`id\`, \`status\`, \`channel\` and \`updatedAt\` can be \`null\`. \`body\` and \`senderId\` are the SMS fields. \`scheduledFor\` and \`updatedAt\` are ISO 8601.

### List Recipients

\`GET /v1/batch/:id/recipients\` -- Returns per-recipient outcomes for a batch send. \`limit\` defaults to 50 and is capped at **1000** -- this route returns JSON through Lambda, which has a response-size ceiling a larger page could exceed. \`status\` filters by any \`message_send\` status (\`pending\`, \`queued\`, \`sent\`, \`delivered\`, \`opened\`, \`clicked\`, \`bounced\`, \`complained\`, \`suppressed\`, \`failed\`, \`opted_out\`, \`skipped\`). Returns 404 -- not an empty list -- for a batch id that doesn't belong to your organization.

**Response (200):** \`{ data: Recipient[], limit, offset, total }\` -- each recipient is \`{ id, recipient, status, error, bounceType, bounceSubType, sentAt, createdAt }\`.

### Clicked Links

\`GET /v1/batch/:id/clicks\` -- Returns the top clicked links for a batch send, ordered by click count and capped at **50 URLs**. \`truncated\` is \`true\` when more distinct URLs exist than were returned. Per-recipient unsubscribe and preference-centre links are aggregated into \`unsubscribeCount\` and excluded from \`data\`.

**Response (200):** \`{ data: { url, count }[], unsubscribeCount, totalDistinctUrls, truncated }\`.

### Cancel Batch Send

\`DELETE /v1/batch/:id\` -- Cancels a batch in \`scheduled\`, \`queued\`, or \`processing\` status. Scheduled batches also have their EventBridge schedule deleted.`,

  metrics: `## Email Metrics

\`GET /v1/email/metrics\` -- Returns aggregate email metrics for the organization: sent, delivered, bounces (with permanent/transient/undetermined breakdown), complaints, suppressions, opens, clicks, and rendering failures. Optionally grouped by dimension and time granularity. Shares the same per-minute API rate limit as every other endpoint -- reading your own numbers is not a paid feature.

**Query parameters (all optional):**
| Param | Type | Default |
|-------|------|---------|
| \`start_date\` | ISO 8601 date or datetime | 6 days before \`end_date\` |
| \`end_date\` | ISO 8601 date or datetime | now |
| \`timezone\` | IANA timezone name | \`UTC\` |
| \`granularity\` | \`hourly\`, \`daily\`, \`weekly\`, or \`monthly\` | \`daily\` |
| \`dimensions\` | Comma-separated: \`period\`, \`domain\`, \`broadcast\`, \`template\`, \`source\`, \`account\`, \`region\` | none (totals only) |
| \`broadcast_id\`, \`template_id\`, \`aws_account_id\`, \`domain\` | Comma-separated, max 100 values each | -- |

**Response (200):**
\`\`\`json
{ "object": "metrics", "totals": { "sent": 1234, "delivered": 1200 }, "data": [{ "period": "2026-08-30", "sent": 180 }], "meta": { "start_date": "...", "end_date": "...", "timezone": "UTC", "granularity": "daily", "dimensions": ["period"], "cost": { "currency": "USD", "basis": "monthly-average", "billingTimezone": "UTC" } } }
\`\`\`

\`costUsd\` (on \`totals\` and every \`data\` row) is an estimate from published AWS SES rates, not a billed amount. It covers outbound sending only: non-failed sends, priced at each AWS account's current SES pricing plan and tiered by UTC calendar month. It excludes the plan base fee, data transfer, storage, Lambda, dedicated IPs, and sends not made through Wraps (\`meta.cost.excludes\`). Each send is charged the account's average per-email cost for that month, so rows add up to the total under any grouping. For example, an account that sends 20,000,000 in a UTC month on Essentials is charged $3,000 for the month, so a 10,000-send broadcast that month is attributed $1.50, not $1.60. \`null\` means the cost is unknown (no recorded plan for the account), never zero. Figures for the current month can shift as month-to-date volume grows.

\`opened\` excludes user agents matching a known-bot list; \`openedRaw\` reports the same count with no bot filter applied. \`clicked\` is currently unfiltered. There is no \`tags\` dimension -- SES message tags are not persisted on sends. The \`template\`, \`source\`, \`account\`, and \`region\` dimensions have no equivalent in other providers' email APIs.`,

  domains: `## Domains

Sending identity (domain and email address) verification state, read live from SES -- there is no domain table, and no caching layer. Every call fans out to SES across the organization's connected AWS accounts, so this endpoint is slower and more rate-sensitive than the rest of the API. It is read-only: there is no create, verify, or delete route here.

### List Sending Identities

\`GET /v1/domains\` -- Lists SES sending identities across the organization's connected AWS accounts. Optional \`?awsAccountId=\` narrows to one connected account (404 if it doesn't belong to your organization).

**Response (200):** \`{ data: Identity[], accounts: AccountStatus[] }\`. Each identity is \`{ identity, identityType, sendingEnabled, verificationStatus, awsAccountId, region }\`. An account whose console-access role could not be assumed is reported with \`reachable: false\` in \`accounts\` rather than failing the whole request -- check \`accounts\` before assuming \`data\` is complete.

### Get Sending Identity Detail

\`GET /v1/domains/:identity\` -- Full verification and DKIM detail for one identity (a domain or an email address), searching the organization's connected AWS accounts and stopping at the first that has it.

**Response (200):** \`{ identity, identityType, verifiedForSending, verificationStatus, dkim: { status, signingAttributesOrigin, tokens } | null, mailFromDomain: { domain, status } | null, feedbackForwarding, configurationSet, awsAccountId, region, unreachableAccountIds }\`. \`unreachableAccountIds\` lists accounts whose role could not be assumed while searching -- a 200 from one account doesn't mean every connected account was consulted.

**Response (503):** \`{ error: "aws_account_unreachable", message }\` -- only when *every* connected account is unreachable. Fix by running \`wraps platform update-role\` against the affected AWS account.`,

  templates: `## Templates

CRUD, publish, and duplicate for email/SMS templates. Same table the dashboard's React Email editor and the CLI's \`wraps push\`/\`wraps pull\` protocol read and write -- an API-created template shows up in the editor, and an editor-saved template is readable here.

The API compiles a template's \`source\` with the template engine when it can. Send \`compiledHtml\`/\`compiledText\` only for templates that import files the server doesn't have (the CLI renders locally with React Email; the dashboard compiles in the editor). \`POST /v1/templates/:id/publish\` refuses a template with no \`compiledHtml\`. AI generation is dashboard-only; there is no generation endpoint here. Templates can be deleted, one at a time or in bulk (see Delete Templates below). A delete is refused with 409 while a draft, scheduled, queued, or processing broadcast, or an enabled workflow, still uses the template.

### List Templates

\`GET /v1/templates\` -- Cursor-paginated (\`limit\`, \`cursor\`), optionally filtered by \`status\` (\`DRAFT\`/\`PUBLISHED\`/\`ARCHIVED\`), \`channel\` (\`email\`/\`sms\`), or a \`search\` on name. Never returns \`source\`, \`content\`, \`compiledHtml\`, \`compiledText\`, \`createdBy\`, or \`lastEditedBy\` -- use \`GET /:id\` for the full record.

**Response (200):** \`{ data: TemplateSummary[], nextCursor }\`.

### Get a Template

\`GET /v1/templates/:id\` -- Full detail, org-scoped, 404 if not found. \`?source=false\` omits \`source\`, \`compiledHtml\`, and \`compiledText\` -- \`sourceHash\` still comes back so a caller can tell whether the source changed without fetching it.

Template detail responses (\`GET /v1/templates/:id\`, create, \`PATCH\` and duplicate) include \`variableSchema\`: one entry per variable, with \`name\`, \`sesName\` (its name in the compiled HTML, dots camel-cased), \`type\` (\`string\`, \`number\` or \`boolean\` from the template's \`Props\` type, else \`unknown\`), \`required\`, and \`example\` (from \`testData\`), \`fallback\` (the \`|fallback\` default on the variable's first occurrence in the HTML (omitted when that occurrence has none), HTML-escaped as in the HTML) and \`label\` (from the organization's template variable of the same name), each only when known. An \`example\` is left out when the value is a string over 1,024 characters or isn't a string, number or boolean. It is derived when the server's template engine compiles the source, and is \`null\` when no such compile produced the stored HTML: a template with no source, an SMS template, a template whose source format isn't React Email, a source the engine can't render statically (it reported issues, or it imports something outside the allowlist), a template not compiled since this field shipped, a CLI push whose HTML differs from the engine's, or compiled output later set by hand (a source-less \`PATCH\` that changes \`compiledHtml\`, \`compiledText\` or \`variables\`, or a dashboard edit of \`variables\`). \`required\` is true only when all four hold: \`Props\` declares the variable non-optional (no \`?\`, \`| undefined\` or \`| null\`), the HTML renders it at least once outside the then-branch of an \`{{#if}}\` on its own name (a use in that \`{{else}}\` branch counts), no occurrence has a \`|fallback\`, and Wraps doesn't fill it on batch sends (\`unsubscribeUrl\`, \`preferencesUrl\`, \`organizationName\`, \`email\`, \`contactEmail\`, \`contactFirstName\`, \`contactLastName\`, \`contactCompany\`, \`contactJobTitle\`, and any name starting \`contactProperties\`). The subject is not considered. A template with no readable \`Props\` type requires nothing.

Skipped recipients: a broadcast, or a workflow send step, that sends through the template's SES copy skips a recipient instead of sending a required variable (as \`required\` defines it above) as an empty string, when that variable has no value for them: absent, null or an empty string after a broadcast's variable mappings (\`0\` and \`false\` are values). The check runs only when the template is published and current: it has a \`variableSchema\`, and the source SES holds is the stored source. The subject's variables are never checked, and a workflow step with its own subject sends raw HTML and isn't checked. A skipped recipient gets status \`skipped\`, with the missing names in \`error\` (\`Missing required template variables: firstName\`). It is never sent or retried, and counts as neither sent nor failed. Find them on the broadcast page (the Skipped count and the Skipped recipients tab), in a broadcast's \`skipped\` count, with \`GET /v1/batch/:id/recipients?status=skipped\` and with \`GET /v1/email/logs?status=skipped\`. In a workflow, the run moves on to the next step, and the send step's result has \`skipped: true\`, \`reason: "missing_required_variables"\` and \`missing\`. Skipped messages don't appear in the dashboard's Emails list.

### Create a Template

\`POST /v1/templates\` -- Creates a \`DRAFT\`, always \`react-email\` format. A duplicate \`slug\` in the org returns 409. \`variables\` is an array of \`{ name, fallback? }\`.

### Update a Template

\`PATCH /v1/templates/:id\` -- Partial update, org-scoped. **Last-write-wins unless you send \`ifUnmodifiedSince\`** (an ISO 8601 timestamp) -- when present and the stored \`updatedAt\` is later, the update is rejected with 409 instead of silently overwriting. When \`source\` changes, a new template-version row is written (skipped when the source is unchanged from the latest version). A template last edited via this route or the dashboard cannot be silently overwritten by a CLI \`push\` without \`force\`.

### Publish to SES

\`POST /v1/templates/:id/publish\` -- Creates the SES email template from the row's \`compiledHtml\`/\`compiledText\`, then marks the template \`PUBLISHED\`. Requires a \`subject\`, a connected AWS account (optionally \`{ awsAccountId }\` in the body to pick one), and \`compiledHtml\` already set (compiled from the source, or sent via \`PATCH\`). Wraps updates an SES template that already has that name only if Wraps created it in that AWS account and region. Otherwise the publish returns 409 and SES is left unchanged: rename the template, or, for a template pushed from the CLI, push it again with \`wraps email templates push\`. After a rename, the SES template under the old name stays in place.

### Duplicate a Template

\`POST /v1/templates/:id/duplicate\` -- Copies content, channel, and previewText into a new \`DRAFT\` named \`"<name> (Copy)"\`. \`slug\`, \`sesTemplateName\`, and \`publishedAt\` are never copied.

### Delete Templates

\`DELETE /v1/templates/:id?confirm=true\` -- Deletes one template with its versions, org-scoped. \`DELETE /v1/templates?confirm=true\` with body \`{ "ids": [...] }\` deletes 1 to 100 templates in one request. Both need \`confirm=true\`, or they return 400 before anything changes. A published SES copy is removed best-effort, only from the AWS accounts where Wraps has a record of creating it; any other SES template of that name is left in place. Needs \`campaigns:write\` for API keys.

**Returns 409 instead of deleting** while a template is still used by a \`draft\`, \`scheduled\`, \`queued\`, or \`processing\` broadcast (a paused broadcast is \`processing\`), or by an enabled workflow (a \`send_email\` or \`send_sms\` step, or a cascade channel). The single route deletes nothing, and \`blockingIds\` lists the blocking template ids. The bulk route is all-or-nothing: one blocked template fails the whole request. Completed, failed, and cancelled broadcasts, and draft, paused, and archived workflows, do not block. On the bulk route, ids that are not templates of this organization are listed in \`notFound\` and skipped.

### CLI Sync: \`/pull\` Pagination

\`GET /v1/templates/pull\` (the CLI's push/pull protocol) is unchanged by default -- omit \`limit\` and you get every template in one response, exactly as before. Pass \`limit\` to opt into cursor pagination (adds \`nextCursor\` to the response) and \`source=false\` to omit the TSX source from every row.`,

  segments: `## Segments

Every \`/v1/segments\` route requires the Pro plan or above -- including reads. This is stricter than the dashboard, which only gates creating a segment: a Free org gets 403 on every verb here, so a downgraded org's only path to its own segments is the dashboard.

A segment is a saved audience filter used for broadcast targeting and workflow entry/exit. The \`condition\` field is the same filter-condition tree the dashboard's segment builder produces -- a tree of AND/OR groups, each holding one or more \`{ field, operator, value }\` filters, with optional nesting via \`group.nested\`. This reference does not re-list every field and operator (that list lives in the dashboard's segment builder, and changes there); \`POST /v1/segments/preview\` is the fastest way to check whether a condition you constructed is valid before saving it.

### List Segments

\`GET /v1/segments\` -- \`limit\` (default 20, max 100), \`offset\`, and \`search\` (matches segment name).

**Response (200):** \`{ segments: Segment[], total, limit, offset }\`. Each list item's \`memberCount\` is computed live against current contacts at request time -- it is never the segment's stored/cached count, which can drift from what a broadcast would actually send to. \`createdBy\` is never included in any response from this API.

### Get a Segment

\`GET /v1/segments/:id\` -- Full detail including \`condition\`, org-scoped, 404 if not found. \`memberCount\` is computed live, same as the list route.

### Create a Segment

\`POST /v1/segments\` -- \`name\` (required), \`description\`, \`condition\` (required), \`trackMembership\`. The condition is validated before saving; an invalid condition returns 400 with the specific reason. \`memberCount\` is snapshotted from a live count at creation time.

### Update a Segment

\`PATCH /v1/segments/:id\` -- Partial update, org-scoped. Passing \`condition\` re-validates it and re-snapshots \`memberCount\`.

### Delete a Segment

\`DELETE /v1/segments/:id\` -- Org-scoped, 404 if not found. **Returns 409 instead of deleting** when a \`scheduled\`, \`queued\`, or \`processing\` broadcast still targets the segment -- deleting out from under a live send would silently strand its targeting. A segment referenced only by a \`draft\`, \`completed\`, \`failed\`, or \`cancelled\` broadcast can be deleted.

### Preview a Condition

\`POST /v1/segments/preview\` -- \`{ condition, limit? }\` (limit capped at 100) -- returns \`{ count, sample }\` for an unsaved condition, without creating a segment. Use this to validate a condition and see roughly who it would reach before committing to \`POST /v1/segments\`.`,

  suppressions: `## Email Suppressions

The SES account-level suppression list, kept per AWS account. Wraps stops sending to a suppressed address. Each route takes the Wraps account id (the \`id\` from the account list), not the 12-digit AWS account number.

### Add a Suppressed Address

\`POST /v1/suppressions\` -- Body \`{ awsAccountId, email, reason }\`, where \`reason\` is \`BOUNCE\` or \`COMPLAINT\`. The address is trimmed and lowercased. Repeat adds are idempotent: an address already suppressed returns \`alreadyPresent: true\` and writes nothing new. A \`BOUNCE\` can be upgraded to \`COMPLAINT\`; a \`COMPLAINT\` is never downgraded. A matching contact is set to suppressed so broadcasts skip it. Needs \`awsAccounts:write\`; API keys need \`contacts:write\`.

### Add Many at Once

\`POST /v1/suppressions/bulk\` -- Body \`{ entries: [{ awsAccountId, email, reason }] }\`, 1 to 100 entries, each with its own account. The response has one result per entry, in request order. An entry that fails (an invalid address, an account outside the organization, an SES denial, or an SES error) fails only itself. An empty list or more than 100 entries returns 400. Same permissions as the single route.

### Remove a Suppressed Address

\`DELETE /v1/suppressions/:email?awsAccountId=<id>&confirm=true\` -- Removes one address. Percent-encode the email in the path. An address suppressed for a complaint also needs \`acknowledgedComplaint=true\`, or the route returns 409. A contact for this address whose status is \`suppressed\` becomes \`active\` again; other statuses are unchanged. Needs \`awsAccounts:write\`.`,

  contactTopics: `## Contact Topics: PATCH vs PUT

Topic subscriptions support two update strategies:

### PATCH /v1/contacts/:id (with topicIds/topicSlugs)

**Adds** topics to the contact's existing subscriptions without removing any. Existing subscriptions are preserved. If a topic requires double opt-in and was not previously confirmed, a confirmation email is sent.

### PUT /v1/contacts/:id/topics

**Replaces** the topic list. Topics in the list are subscribed (a topic with double opt-in becomes \`pending\` and gets a confirmation email, unless the contact is already subscribed or confirmed it before); every other topic the contact has becomes \`unsubscribed\` (the row is kept, so a later import or bulk subscribe does not subscribe them again). A topic that was already \`unsubscribed\` stays as it is, with its date. Previously confirmed topics keep their confirmation status when re-subscribed. Triggers \`topic_subscribed\` and \`topic_unsubscribed\` workflow events as appropriate.

Both endpoints accept \`topicIds\` (UUIDs) and \`topicSlugs\` (human-readable slugs) in the request body.`,

  openapi: `## OpenAPI Spec

The full OpenAPI 3.0.3 specification is available at:

- **Interactive docs**: https://api.wraps.dev/swagger
- **JSON spec**: https://api.wraps.dev/swagger/json

Use the JSON spec with any OpenAPI-compatible tool (Postman, Insomnia, Scalar, etc.) to explore and test endpoints.`,
};

const FULL_PAGE_MD = `# API Reference

OpenAPI reference for the Wraps Platform API.

${SECTION_MD.baseUrl}

${SECTION_MD.authentication}

${SECTION_MD.endpoints}

${SECTION_MD.workflows}

${SECTION_MD.batch}

${SECTION_MD.metrics}

${SECTION_MD.domains}

${SECTION_MD.templates}

${SECTION_MD.segments}

${SECTION_MD.suppressions}

${SECTION_MD.contactTopics}

${SECTION_MD.openapi}
`;

const SLASH_COMMAND_MD = `---
description: Wraps Platform API reference - use this for endpoint discovery, auth setup, and OpenAPI spec access
---

${FULL_PAGE_MD}`;

// ============================================================================
// PAGE CONTENT
// ============================================================================

const endpointGroups = [
  {
    name: "Health",
    description: "Health check and API info",
    auth: false,
    methods: ["GET"],
  },
  {
    name: "Contacts",
    description: "Create, update, delete, and list contacts",
    auth: true,
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE"],
  },
  {
    name: "Batch",
    description: "Batch email sending for broadcasts",
    auth: true,
    methods: ["POST", "GET", "DELETE"],
  },
  {
    name: "Email Metrics",
    description:
      "Aggregate email metrics (sent, delivered, opens, clicks, bounces)",
    auth: true,
    methods: ["GET"],
  },
  {
    name: "Email Logs",
    description: "Paginated email delivery logs, with lookup by message ID",
    auth: true,
    methods: ["GET"],
  },
  {
    name: "Events",
    description: "Custom event ingestion for triggering workflows",
    auth: true,
    methods: ["POST"],
  },
  {
    name: "Workflows",
    description: "API-triggered workflow execution",
    auth: true,
    methods: ["POST"],
  },
  {
    name: "Connections",
    description: "AWS account connection management",
    auth: true,
    methods: ["GET", "POST", "DELETE"],
  },
  {
    name: "Domains",
    description:
      "Sending identity (domain) verification state, read live from SES",
    auth: true,
    methods: ["GET"],
  },
  {
    name: "Templates",
    description: "Email/SMS template CRUD, publish to SES, and CLI sync",
    auth: true,
    methods: ["GET", "POST", "PATCH", "DELETE"],
  },
  {
    name: "Suppressions",
    description:
      "SES suppression list per AWS account: list, add (single and bulk), and remove",
    auth: true,
    methods: ["GET", "POST", "DELETE"],
  },
  {
    name: "Segments",
    description:
      "Audience segment CRUD and condition preview (Pro plan required)",
    auth: true,
    methods: ["GET", "POST", "PATCH", "DELETE"],
  },
  {
    name: "Agents",
    description:
      "Leashed agent (addressable sender) management: create, kill switch, and approval queue",
    auth: true,
    methods: ["GET", "POST"],
  },
  {
    name: "Webhooks",
    description: "Receive SES delivery events",
    auth: false,
    methods: ["POST"],
  },
  {
    name: "Unsubscribe",
    description: "RFC 8058 one-click unsubscribe",
    auth: false,
    methods: ["GET", "POST"],
  },
  {
    name: "Tools",
    description: "Free email deliverability tools",
    auth: false,
    methods: ["GET", "POST"],
  },
];

export default function PageContent() {
  return (
    <DocsLayout
      headerActions={
        <CopyForAIButton
          markdown={FULL_PAGE_MD}
          slashCommand={SLASH_COMMAND_MD}
        />
      }
    >
      {/* Page Header */}
      <div className="mb-12">
        <Badge className="mb-4" variant="outline">
          Reference
        </Badge>
        <h1 className="mb-4 font-bold text-4xl tracking-tight">
          API Reference
        </h1>
        <p className="text-lg text-muted-foreground">
          OpenAPI reference for the Wraps Platform API. Browse endpoints, auth,
          and the interactive spec.
        </p>
      </div>

      {/* Swagger Callout */}
      <Card className="mb-12 border-primary/30 bg-primary/5">
        <CardHeader>
          <CardTitle className="text-lg">Interactive API Explorer</CardTitle>
          <p className="text-muted-foreground text-sm">
            Try endpoints directly in your browser with the OpenAPI spec.
          </p>
        </CardHeader>
        <CardContent className="pt-0">
          <Button
            render={
              <a
                href="https://api.wraps.dev/swagger"
                rel="noopener noreferrer"
                target="_blank"
              />
            }
          >
            Open Swagger UI
            <ExternalLink className="ml-2 h-4 w-4" />
          </Button>
        </CardContent>
      </Card>

      {/* Base URL */}
      <section className="mb-12">
        <SectionHeading
          className="mb-6"
          id="base-url"
          markdown={SECTION_MD.baseUrl}
          title="Base URL"
        />
        <p className="mb-4 text-muted-foreground">
          All API requests are made to:
        </p>
        <CodeBlock
          className="h-auto"
          data={[
            {
              language: "text",
              filename: "base url",
              code: "https://api.wraps.dev",
            },
          ]}
        >
          <CodeBlockHeader>
            <CodeBlockFiles>
              {(item) => (
                <CodeBlockFilename key={item.language} value={item.language}>
                  {item.filename}
                </CodeBlockFilename>
              )}
            </CodeBlockFiles>
            <CodeBlockCopyButton />
          </CodeBlockHeader>
          <CodeBlockBody>
            {(item) => (
              <CodeBlockItem
                key={item.language}
                lineNumbers={false}
                value={item.language}
              >
                <CodeBlockContent language={item.language}>
                  {item.code}
                </CodeBlockContent>
              </CodeBlockItem>
            )}
          </CodeBlockBody>
        </CodeBlock>
      </section>

      {/* Authentication */}
      <section className="mb-12">
        <SectionHeading
          className="mb-6"
          id="authentication"
          markdown={SECTION_MD.authentication}
          title="Authentication"
        />
        <p className="mb-4 text-muted-foreground">
          Authenticate using a Bearer token in the{" "}
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">
            Authorization
          </code>{" "}
          header. Two methods are supported:
        </p>
        <div className="mb-6 grid gap-4 sm:grid-cols-2">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">API Key</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="mb-2 text-muted-foreground text-sm">
                Prefixed with{" "}
                <code className="rounded bg-muted px-1 py-0.5 text-xs">
                  wraps_
                </code>
                . Best for server-to-server and SDK usage.
              </p>
              <p className="text-muted-foreground text-sm">
                Create keys in the dashboard under Settings &gt; API Keys.
              </p>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">Session Token</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-muted-foreground text-sm">
                better-auth session token. Used by the dashboard and
                browser-based clients.
              </p>
            </CardContent>
          </Card>
        </div>

        <CodeBlock
          className="h-auto"
          data={[
            { language: "bash", filename: "curl examples", code: curlExample },
          ]}
        >
          <CodeBlockHeader>
            <CodeBlockFiles>
              {(item) => (
                <CodeBlockFilename key={item.language} value={item.language}>
                  {item.filename}
                </CodeBlockFilename>
              )}
            </CodeBlockFiles>
            <CodeBlockCopyButton />
          </CodeBlockHeader>
          <CodeBlockBody>
            {(item) => (
              <CodeBlockItem
                key={item.language}
                lineNumbers={false}
                value={item.language}
              >
                <CodeBlockContent language={item.language}>
                  {item.code}
                </CodeBlockContent>
              </CodeBlockItem>
            )}
          </CodeBlockBody>
        </CodeBlock>
      </section>

      {/* Endpoints */}
      <section className="mb-12">
        <SectionHeading
          className="mb-6"
          id="endpoints"
          markdown={SECTION_MD.endpoints}
          title="Endpoints"
        />
        <p className="mb-4 text-muted-foreground">
          The API is organized into endpoint groups. See the interactive docs
          for full request/response schemas.
        </p>
        <div className="mb-6 space-y-3">
          {endpointGroups.map((group) => (
            <div
              className="flex items-start justify-between rounded-lg border border-border p-3"
              key={group.name}
            >
              <div>
                <div className="flex items-center gap-2">
                  <span className="font-medium text-foreground text-sm">
                    {group.name}
                  </span>
                  {!group.auth && <Badge variant="outline">Public</Badge>}
                </div>
                <p className="mt-0.5 text-muted-foreground text-xs">
                  {group.description}
                </p>
              </div>
              <div className="flex gap-1">
                {group.methods.map((method) => (
                  <Badge key={method} variant="secondary">
                    {method}
                  </Badge>
                ))}
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Workflows */}
      <section className="mb-12">
        <SectionHeading
          className="mb-6"
          id="workflows"
          markdown={SECTION_MD.workflows}
          title="Workflows"
        />
        <p className="mb-4 text-muted-foreground">
          Trigger, manage, and control workflow executions via the API.
          Workflows must have{" "}
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">
            triggerType: &quot;api&quot;
          </code>{" "}
          and be enabled.
        </p>

        {/* Trigger Workflow */}
        <div className="mb-6">
          <h3 className="mb-3 font-medium text-lg" id="trigger-workflow">
            Trigger Workflow
          </h3>
          <div className="mb-3 flex items-center gap-2">
            <Badge variant="secondary">POST</Badge>
            <code className="text-sm">/v1/workflows/:workflowId/trigger</code>
          </div>
          <p className="mb-3 text-muted-foreground text-sm">
            Triggers a workflow for a single contact. Identify the contact by ID
            or email. Arbitrary data can be passed through to the workflow.
          </p>
          <Card className="mb-3">
            <CardContent className="p-0">
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b">
                      <th className="px-4 py-2 text-left font-medium">Field</th>
                      <th className="px-4 py-2 text-left font-medium">Type</th>
                      <th className="px-4 py-2 text-left font-medium">
                        Description
                      </th>
                    </tr>
                  </thead>
                  <tbody className="text-muted-foreground">
                    <tr className="border-b">
                      <td className="px-4 py-2">
                        <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                          contactId
                        </code>
                      </td>
                      <td className="px-4 py-2">string</td>
                      <td className="px-4 py-2">
                        Contact UUID (provide this or contactEmail)
                      </td>
                    </tr>
                    <tr className="border-b">
                      <td className="px-4 py-2">
                        <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                          contactEmail
                        </code>
                      </td>
                      <td className="px-4 py-2">string</td>
                      <td className="px-4 py-2">
                        Contact email (alternative to contactId)
                      </td>
                    </tr>
                    <tr>
                      <td className="px-4 py-2">
                        <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                          data
                        </code>
                      </td>
                      <td className="px-4 py-2">object</td>
                      <td className="px-4 py-2">
                        Arbitrary data passed to the workflow
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>
          <CodeBlock
            className="h-auto"
            data={[
              {
                language: "bash",
                filename: "trigger workflow",
                code: triggerWorkflowExample,
              },
            ]}
          >
            <CodeBlockHeader>
              <CodeBlockFiles>
                {(item) => (
                  <CodeBlockFilename key={item.language} value={item.language}>
                    {item.filename}
                  </CodeBlockFilename>
                )}
              </CodeBlockFiles>
              <CodeBlockCopyButton />
            </CodeBlockHeader>
            <CodeBlockBody>
              {(item) => (
                <CodeBlockItem
                  key={item.language}
                  lineNumbers={false}
                  value={item.language}
                >
                  <CodeBlockContent language={item.language}>
                    {item.code}
                  </CodeBlockContent>
                </CodeBlockItem>
              )}
            </CodeBlockBody>
          </CodeBlock>
        </div>

        {/* Batch Trigger */}
        <div className="mb-6">
          <h3 className="mb-3 font-medium text-lg" id="batch-trigger-workflow">
            Batch Trigger Workflow
          </h3>
          <div className="mb-3 flex items-center gap-2">
            <Badge variant="secondary">POST</Badge>
            <code className="text-sm">
              /v1/workflows/:workflowId/trigger/batch
            </code>
          </div>
          <p className="mb-3 text-muted-foreground text-sm">
            Trigger a workflow for multiple contacts in one request. Per-contact
            data is merged with common data. Duplicate contacts are
            automatically deduplicated.
          </p>
          <Card className="mb-3">
            <CardContent className="p-0">
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b">
                      <th className="px-4 py-2 text-left font-medium">Field</th>
                      <th className="px-4 py-2 text-left font-medium">Type</th>
                      <th className="px-4 py-2 text-left font-medium">
                        Description
                      </th>
                    </tr>
                  </thead>
                  <tbody className="text-muted-foreground">
                    <tr className="border-b">
                      <td className="px-4 py-2">
                        <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                          contacts
                        </code>
                      </td>
                      <td className="px-4 py-2">array</td>
                      <td className="px-4 py-2">
                        Array of{" "}
                        <code className="rounded bg-muted px-1 py-0.5 text-xs">
                          {"{ contactId?, contactEmail?, data? }"}
                        </code>
                      </td>
                    </tr>
                    <tr>
                      <td className="px-4 py-2">
                        <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                          data
                        </code>
                      </td>
                      <td className="px-4 py-2">object</td>
                      <td className="px-4 py-2">
                        Common data merged into every trigger
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </CardContent>
          </Card>
          <CodeBlock
            className="h-auto"
            data={[
              {
                language: "bash",
                filename: "batch trigger",
                code: batchTriggerExample,
              },
            ]}
          >
            <CodeBlockHeader>
              <CodeBlockFiles>
                {(item) => (
                  <CodeBlockFilename key={item.language} value={item.language}>
                    {item.filename}
                  </CodeBlockFilename>
                )}
              </CodeBlockFiles>
              <CodeBlockCopyButton />
            </CodeBlockHeader>
            <CodeBlockBody>
              {(item) => (
                <CodeBlockItem
                  key={item.language}
                  lineNumbers={false}
                  value={item.language}
                >
                  <CodeBlockContent language={item.language}>
                    {item.code}
                  </CodeBlockContent>
                </CodeBlockItem>
              )}
            </CodeBlockBody>
          </CodeBlock>
        </div>

        {/* Retry Execution */}
        <div className="mb-6">
          <h3 className="mb-3 font-medium text-lg" id="retry-execution">
            Retry Failed Execution
          </h3>
          <div className="mb-3 flex items-center gap-2">
            <Badge variant="secondary">POST</Badge>
            <code className="text-sm">
              /v1/workflows/executions/:executionId/retry
            </code>
          </div>
          <p className="mb-3 text-muted-foreground text-sm">
            Retries a failed workflow execution from the step where it failed.
            Previously completed steps are preserved. Only executions with
            status{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">failed</code>{" "}
            can be retried.
          </p>
          <CodeBlock
            className="h-auto"
            data={[
              {
                language: "bash",
                filename: "retry execution",
                code: retryExecutionExample,
              },
            ]}
          >
            <CodeBlockHeader>
              <CodeBlockFiles>
                {(item) => (
                  <CodeBlockFilename key={item.language} value={item.language}>
                    {item.filename}
                  </CodeBlockFilename>
                )}
              </CodeBlockFiles>
              <CodeBlockCopyButton />
            </CodeBlockHeader>
            <CodeBlockBody>
              {(item) => (
                <CodeBlockItem
                  key={item.language}
                  lineNumbers={false}
                  value={item.language}
                >
                  <CodeBlockContent language={item.language}>
                    {item.code}
                  </CodeBlockContent>
                </CodeBlockItem>
              )}
            </CodeBlockBody>
          </CodeBlock>
        </div>

        {/* Cancel Execution */}
        <div className="mb-6">
          <h3 className="mb-3 font-medium text-lg" id="cancel-execution">
            Cancel Execution
          </h3>
          <div className="mb-3 flex items-center gap-2">
            <Badge variant="secondary">POST</Badge>
            <code className="text-sm">
              /v1/workflows/executions/:executionId/cancel
            </code>
          </div>
          <p className="mb-3 text-muted-foreground text-sm">
            Cancels an active workflow execution. Cleans up any pending
            schedulers and adjusts workflow stats.
          </p>
          <CodeBlock
            className="h-auto"
            data={[
              {
                language: "bash",
                filename: "cancel execution",
                code: cancelExecutionExample,
              },
            ]}
          >
            <CodeBlockHeader>
              <CodeBlockFiles>
                {(item) => (
                  <CodeBlockFilename key={item.language} value={item.language}>
                    {item.filename}
                  </CodeBlockFilename>
                )}
              </CodeBlockFiles>
              <CodeBlockCopyButton />
            </CodeBlockHeader>
            <CodeBlockBody>
              {(item) => (
                <CodeBlockItem
                  key={item.language}
                  lineNumbers={false}
                  value={item.language}
                >
                  <CodeBlockContent language={item.language}>
                    {item.code}
                  </CodeBlockContent>
                </CodeBlockItem>
              )}
            </CodeBlockBody>
          </CodeBlock>
        </div>
      </section>

      {/* Batch Sending */}
      <section className="mb-12">
        <SectionHeading
          className="mb-6"
          id="batch-sending"
          markdown={SECTION_MD.batch}
          title="Batch Sending"
        />
        <p className="mb-4 text-muted-foreground">
          The{" "}
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">
            GET /v1/batch/:id
          </code>{" "}
          endpoint returns the full batch status including progress tracking
          fields:
        </p>
        <Card className="mb-4">
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b">
                    <th className="px-4 py-2 text-left font-medium">Field</th>
                    <th className="px-4 py-2 text-left font-medium">Type</th>
                    <th className="px-4 py-2 text-left font-medium">
                      Description
                    </th>
                  </tr>
                </thead>
                <tbody className="text-muted-foreground">
                  {[
                    {
                      field: "id",
                      type: "string",
                      desc: "Batch ID",
                    },
                    {
                      field: "status",
                      type: "string",
                      desc: "queued, scheduled, processing, completed, failed, or cancelled",
                    },
                    {
                      field: "channel",
                      type: "string",
                      desc: "email or sms",
                    },
                    {
                      field: "name",
                      type: "string | null",
                      desc: "Batch name",
                    },
                    {
                      field: "totalRecipients",
                      type: "number",
                      desc: "Total targeted recipients",
                    },
                    {
                      field: "processedRecipients",
                      type: "number",
                      desc: "Recipients processed so far",
                    },
                    {
                      field: "sent",
                      type: "number",
                      desc: "Successfully sent count",
                    },
                    {
                      field: "delivered",
                      type: "number",
                      desc: "Delivered count",
                    },
                    {
                      field: "failed",
                      type: "number",
                      desc: "Failed send count",
                    },
                    {
                      field: "skipped",
                      type: "number",
                      desc: "Recipients skipped because the template's required variables were missing for them. Derived from per-recipient rows; 0 for broadcasts that predate them",
                    },
                    {
                      field: "opened",
                      type: "number",
                      desc: "Opened count",
                    },
                    {
                      field: "clicked",
                      type: "number",
                      desc: "Clicked count",
                    },
                    {
                      field: "bounced",
                      type: "number",
                      desc: "Bounced count",
                    },
                    {
                      field: "complained",
                      type: "number",
                      desc: "Spam complaint count",
                    },
                    {
                      field: "suppressed",
                      type: "number",
                      desc: "Suppressed (SES suppression list) count",
                    },
                    {
                      field: "startedAt",
                      type: "string | null",
                      desc: "ISO 8601 timestamp when processing began",
                    },
                    {
                      field: "completedAt",
                      type: "string | null",
                      desc: "ISO 8601 timestamp when processing finished",
                    },
                    {
                      field: "createdAt",
                      type: "string",
                      desc: "ISO 8601 creation timestamp",
                    },
                  ].map((row, i, arr) => (
                    <tr
                      className={i < arr.length - 1 ? "border-b" : ""}
                      key={row.field}
                    >
                      <td className="px-4 py-2">
                        <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                          {row.field}
                        </code>
                      </td>
                      <td className="px-4 py-2 font-mono text-xs">
                        {row.type}
                      </td>
                      <td className="px-4 py-2">{row.desc}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
        <CodeBlock
          className="h-auto"
          data={[
            {
              language: "json",
              filename: "batch status response",
              code: batchStatusExample,
            },
          ]}
        >
          <CodeBlockHeader>
            <CodeBlockFiles>
              {(item) => (
                <CodeBlockFilename key={item.language} value={item.language}>
                  {item.filename}
                </CodeBlockFilename>
              )}
            </CodeBlockFiles>
            <CodeBlockCopyButton />
          </CodeBlockHeader>
          <CodeBlockBody>
            {(item) => (
              <CodeBlockItem
                key={item.language}
                lineNumbers={false}
                value={item.language}
              >
                <CodeBlockContent language={item.language}>
                  {item.code}
                </CodeBlockContent>
              </CodeBlockItem>
            )}
          </CodeBlockBody>
        </CodeBlock>
        <p className="mt-3 mb-8 text-muted-foreground text-sm">
          Counts are maintained incrementally during the send and reflect SES
          events received so far.
        </p>

        <h3 className="mb-3 font-medium text-lg">List Batch Sends</h3>
        <p className="mb-4 text-muted-foreground">
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">
            GET /v1/batch
          </code>{" "}
          lists batch sends for the organization, newest first. Query with{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">page</code>,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">pageSize</code>{" "}
          (max 100),{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">status</code>,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">channel</code>,
          or{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">search</code>{" "}
          (matches name and subject). The response envelope is{" "}
          <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
            {"{ data, page, pageSize, total }"}
          </code>{" "}
          — <code className="rounded bg-muted px-1 py-0.5 text-xs">total</code>{" "}
          is the full filtered count, not the page length.
        </p>
        <CodeBlock
          className="mb-8 h-auto"
          data={[
            {
              language: "json",
              filename: "batch list response",
              code: batchListExample,
            },
          ]}
        >
          <CodeBlockHeader>
            <CodeBlockFiles>
              {(item) => (
                <CodeBlockFilename key={item.language} value={item.language}>
                  {item.filename}
                </CodeBlockFilename>
              )}
            </CodeBlockFiles>
            <CodeBlockCopyButton />
          </CodeBlockHeader>
          <CodeBlockBody>
            {(item) => (
              <CodeBlockItem
                key={item.language}
                lineNumbers={false}
                value={item.language}
              >
                <CodeBlockContent language={item.language}>
                  {item.code}
                </CodeBlockContent>
              </CodeBlockItem>
            )}
          </CodeBlockBody>
        </CodeBlock>

        <h3 className="mb-3 font-medium text-lg">List Recipients</h3>
        <p className="mb-4 text-muted-foreground">
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">
            GET /v1/batch/:id/recipients
          </code>{" "}
          returns per-recipient outcomes.{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">limit</code>{" "}
          defaults to 50 and is capped at{" "}
          <strong className="text-foreground">1000</strong> — this route returns
          JSON through Lambda, which has a response-size ceiling a larger page
          could exceed. Returns 404 (not an empty list) for a batch id that
          doesn't belong to your organization.
        </p>
        <CodeBlock
          className="mb-8 h-auto"
          data={[
            {
              language: "json",
              filename: "batch recipients response",
              code: batchRecipientsExample,
            },
          ]}
        >
          <CodeBlockHeader>
            <CodeBlockFiles>
              {(item) => (
                <CodeBlockFilename key={item.language} value={item.language}>
                  {item.filename}
                </CodeBlockFilename>
              )}
            </CodeBlockFiles>
            <CodeBlockCopyButton />
          </CodeBlockHeader>
          <CodeBlockBody>
            {(item) => (
              <CodeBlockItem
                key={item.language}
                lineNumbers={false}
                value={item.language}
              >
                <CodeBlockContent language={item.language}>
                  {item.code}
                </CodeBlockContent>
              </CodeBlockItem>
            )}
          </CodeBlockBody>
        </CodeBlock>

        <h3 className="mb-3 font-medium text-lg">Clicked Links</h3>
        <p className="mb-4 text-muted-foreground">
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">
            GET /v1/batch/:id/clicks
          </code>{" "}
          returns the top clicked links for a batch send, ordered by click count
          and capped at <strong className="text-foreground">50 URLs</strong> —{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            truncated
          </code>{" "}
          is <code className="rounded bg-muted px-1 py-0.5 text-xs">true</code>{" "}
          when more distinct URLs exist than were returned. Per-recipient
          unsubscribe and preference-centre links are aggregated into{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            unsubscribeCount
          </code>{" "}
          and excluded from{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">data</code>.
        </p>
        <CodeBlock
          className="mb-4 h-auto"
          data={[
            {
              language: "json",
              filename: "batch clicks response",
              code: batchClicksExample,
            },
          ]}
        >
          <CodeBlockHeader>
            <CodeBlockFiles>
              {(item) => (
                <CodeBlockFilename key={item.language} value={item.language}>
                  {item.filename}
                </CodeBlockFilename>
              )}
            </CodeBlockFiles>
            <CodeBlockCopyButton />
          </CodeBlockHeader>
          <CodeBlockBody>
            {(item) => (
              <CodeBlockItem
                key={item.language}
                lineNumbers={false}
                value={item.language}
              >
                <CodeBlockContent language={item.language}>
                  {item.code}
                </CodeBlockContent>
              </CodeBlockItem>
            )}
          </CodeBlockBody>
        </CodeBlock>

        <p className="mt-3 text-muted-foreground text-sm">
          Use{" "}
          <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
            DELETE /v1/batch/:id
          </code>{" "}
          to cancel a batch in{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            scheduled
          </code>
          , <code className="rounded bg-muted px-1 py-0.5 text-xs">queued</code>
          , or{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            processing
          </code>{" "}
          status.
        </p>
      </section>

      {/* Email Metrics */}
      <section className="mb-12">
        <SectionHeading
          className="mb-6"
          id="email-metrics"
          markdown={SECTION_MD.metrics}
          title="Email Metrics"
        />
        <p className="mb-4 text-muted-foreground">
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">
            GET /v1/email/metrics
          </code>{" "}
          returns aggregate email metrics for the organization -- sent,
          delivered, bounces, complaints, suppressions, opens, clicks, and
          rendering failures -- optionally grouped by dimension and time
          granularity. It shares the same per-minute API rate limit as every
          other endpoint; reading your own numbers is not a paid feature.
        </p>
        <p className="mb-4 text-muted-foreground">
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">
            costUsd
          </code>{" "}
          (on{" "}
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">totals</code>{" "}
          and every{" "}
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">data</code>{" "}
          row) is an estimate from published AWS SES rates, not a billed amount.
          It covers outbound sending only: non-failed sends, priced at each AWS
          account&apos;s current SES pricing plan and tiered by UTC calendar
          month. It excludes the plan base fee, data transfer, storage, Lambda,
          dedicated IPs, and sends not made through Wraps. Each send is charged
          the account&apos;s average per-email cost for that month, so rows add
          up to the total under any grouping. For example, an account that sends
          20,000,000 in a UTC month on Essentials is charged $3,000 for the
          month, so a 10,000-send broadcast that month is attributed $1.50, not
          $1.60.{" "}
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">null</code>{" "}
          means the cost is unknown (no recorded plan for the account), never
          zero. Figures for the current month can shift as month-to-date volume
          grows.
        </p>
        <Card className="mb-4">
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b">
                    <th className="px-4 py-2 text-left font-medium">Param</th>
                    <th className="px-4 py-2 text-left font-medium">Type</th>
                    <th className="px-4 py-2 text-left font-medium">Default</th>
                  </tr>
                </thead>
                <tbody className="text-muted-foreground">
                  {[
                    {
                      field: "start_date",
                      type: "ISO 8601 date or datetime",
                      desc: "6 days before end_date",
                    },
                    {
                      field: "end_date",
                      type: "ISO 8601 date or datetime",
                      desc: "now",
                    },
                    {
                      field: "timezone",
                      type: "IANA timezone name",
                      desc: "UTC",
                    },
                    {
                      field: "granularity",
                      type: "hourly | daily | weekly | monthly",
                      desc: "daily",
                    },
                    {
                      field: "dimensions",
                      type: "comma-separated dimension names",
                      desc: "none (totals only)",
                    },
                    {
                      field:
                        "broadcast_id, template_id, aws_account_id, domain",
                      type: "comma-separated, max 100 each",
                      desc: "--",
                    },
                  ].map((row, i) => (
                    <tr className={i < 5 ? "border-b" : ""} key={row.field}>
                      <td className="px-4 py-2">
                        <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                          {row.field}
                        </code>
                      </td>
                      <td className="px-4 py-2 font-mono text-xs">
                        {row.type}
                      </td>
                      <td className="px-4 py-2">{row.desc}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
        <p className="mb-3 text-muted-foreground text-sm">
          Dimensions:{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">period</code>,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">domain</code>,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            broadcast
          </code>
          ,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">template</code>
          , <code className="rounded bg-muted px-1 py-0.5 text-xs">source</code>
          ,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">account</code>,
          and{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">region</code>.
          There is no{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">tags</code>{" "}
          dimension -- SES message tags are not persisted on sends. The{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">template</code>
          , <code className="rounded bg-muted px-1 py-0.5 text-xs">source</code>
          ,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">account</code>,
          and{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">region</code>{" "}
          dimensions have no equivalent in other providers&apos; email APIs.
        </p>
        <CodeBlock
          className="mb-4 h-auto"
          data={[
            {
              language: "bash",
              filename: "terminal.sh",
              code: metricsExample,
            },
          ]}
        >
          <CodeBlockHeader>
            <CodeBlockFiles>
              {(item) => (
                <CodeBlockFilename key={item.language} value={item.language}>
                  {item.filename}
                </CodeBlockFilename>
              )}
            </CodeBlockFiles>
            <CodeBlockCopyButton />
          </CodeBlockHeader>
          <CodeBlockBody>
            {(item) => (
              <CodeBlockItem
                key={item.language}
                lineNumbers={false}
                value={item.language}
              >
                <CodeBlockContent language={item.language}>
                  {item.code}
                </CodeBlockContent>
              </CodeBlockItem>
            )}
          </CodeBlockBody>
        </CodeBlock>
        <CodeBlock
          className="h-auto"
          data={[
            {
              language: "json",
              filename: "metrics response",
              code: metricsResponseExample,
            },
          ]}
        >
          <CodeBlockHeader>
            <CodeBlockFiles>
              {(item) => (
                <CodeBlockFilename key={item.language} value={item.language}>
                  {item.filename}
                </CodeBlockFilename>
              )}
            </CodeBlockFiles>
            <CodeBlockCopyButton />
          </CodeBlockHeader>
          <CodeBlockBody>
            {(item) => (
              <CodeBlockItem
                key={item.language}
                lineNumbers={false}
                value={item.language}
              >
                <CodeBlockContent language={item.language}>
                  {item.code}
                </CodeBlockContent>
              </CodeBlockItem>
            )}
          </CodeBlockBody>
        </CodeBlock>
        <p className="mt-3 text-muted-foreground text-sm">
          <code className="rounded bg-muted px-1 py-0.5 text-xs">opened</code>{" "}
          excludes user agents matching a known-bot list;{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            openedRaw
          </code>{" "}
          reports the same count with no bot filter applied.{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">clicked</code>{" "}
          is currently unfiltered.
        </p>
      </section>

      {/* Domains */}
      <section className="mb-12">
        <SectionHeading
          className="mb-6"
          id="domains"
          markdown={SECTION_MD.domains}
          title="Domains"
        />
        <p className="mb-4 text-muted-foreground">
          Sending identity (domain and email address) verification state, read
          live from SES on every call — there is no domain table and no caching
          layer, so this endpoint is slower and more rate-sensitive than the
          rest of the API. It is read-only: there is no create, verify, or
          delete route here.
        </p>

        <h3 className="mb-3 font-medium text-lg">List Sending Identities</h3>
        <p className="mb-4 text-muted-foreground">
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">
            GET /v1/domains
          </code>{" "}
          lists SES sending identities across the organization's connected AWS
          accounts. Optional{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            ?awsAccountId=
          </code>{" "}
          narrows to one connected account. An account whose console-access role
          could not be assumed is reported with{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            reachable: false
          </code>{" "}
          in{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">accounts</code>{" "}
          rather than failing the whole request — check{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">accounts</code>{" "}
          before assuming{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">data</code> is
          complete.
        </p>
        <CodeBlock
          className="mb-8 h-auto"
          data={[
            {
              language: "json",
              filename: "domains list response",
              code: domainsListExample,
            },
          ]}
        >
          <CodeBlockHeader>
            <CodeBlockFiles>
              {(item) => (
                <CodeBlockFilename key={item.language} value={item.language}>
                  {item.filename}
                </CodeBlockFilename>
              )}
            </CodeBlockFiles>
            <CodeBlockCopyButton />
          </CodeBlockHeader>
          <CodeBlockBody>
            {(item) => (
              <CodeBlockItem
                key={item.language}
                lineNumbers={false}
                value={item.language}
              >
                <CodeBlockContent language={item.language}>
                  {item.code}
                </CodeBlockContent>
              </CodeBlockItem>
            )}
          </CodeBlockBody>
        </CodeBlock>

        <h3 className="mb-3 font-medium text-lg">
          Get Sending Identity Detail
        </h3>
        <p className="mb-4 text-muted-foreground">
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">
            GET /v1/domains/:identity
          </code>{" "}
          returns full verification and DKIM detail for one identity (a domain
          or an email address), searching the organization's connected AWS
          accounts and stopping at the first that has it.{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            unreachableAccountIds
          </code>{" "}
          lists accounts whose role could not be assumed while searching — a 200
          from one account doesn't mean every connected account was consulted.
        </p>
        <CodeBlock
          className="mb-4 h-auto"
          data={[
            {
              language: "json",
              filename: "domain detail response",
              code: domainsDetailExample,
            },
          ]}
        >
          <CodeBlockHeader>
            <CodeBlockFiles>
              {(item) => (
                <CodeBlockFilename key={item.language} value={item.language}>
                  {item.filename}
                </CodeBlockFilename>
              )}
            </CodeBlockFiles>
            <CodeBlockCopyButton />
          </CodeBlockHeader>
          <CodeBlockBody>
            {(item) => (
              <CodeBlockItem
                key={item.language}
                lineNumbers={false}
                value={item.language}
              >
                <CodeBlockContent language={item.language}>
                  {item.code}
                </CodeBlockContent>
              </CodeBlockItem>
            )}
          </CodeBlockBody>
        </CodeBlock>

        <p className="mb-4 text-muted-foreground text-sm">
          A <code className="rounded bg-muted px-1 py-0.5 text-xs">503</code> is
          returned — not thrown — only when{" "}
          <strong className="text-foreground">every</strong> connected AWS
          account is unreachable. Fix by running{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            wraps platform update-role
          </code>{" "}
          against the affected AWS account.
        </p>
        <CodeBlock
          className="h-auto"
          data={[
            {
              language: "json",
              filename: "domain detail response (503)",
              code: domainsUnreachableExample,
            },
          ]}
        >
          <CodeBlockHeader>
            <CodeBlockFiles>
              {(item) => (
                <CodeBlockFilename key={item.language} value={item.language}>
                  {item.filename}
                </CodeBlockFilename>
              )}
            </CodeBlockFiles>
            <CodeBlockCopyButton />
          </CodeBlockHeader>
          <CodeBlockBody>
            {(item) => (
              <CodeBlockItem
                key={item.language}
                lineNumbers={false}
                value={item.language}
              >
                <CodeBlockContent language={item.language}>
                  {item.code}
                </CodeBlockContent>
              </CodeBlockItem>
            )}
          </CodeBlockBody>
        </CodeBlock>
      </section>

      {/* Templates */}
      <section className="mb-12">
        <SectionHeading
          className="mb-6"
          id="templates"
          markdown={SECTION_MD.templates}
          title="Templates"
        />
        <p className="mb-4 text-muted-foreground">
          CRUD, publish, and duplicate for email/SMS templates — the same table
          the dashboard editor and the CLI's{" "}
          <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
            wraps push
          </code>
          /
          <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
            wraps pull
          </code>{" "}
          protocol read and write.
        </p>
        <div className="mb-4 rounded-lg border-warning border-l-4 bg-warning/10 p-4">
          <p className="font-medium text-sm">
            The API compiles TSX when it can
          </p>
          <p className="mt-2 text-muted-foreground text-sm">
            The API compiles a template&apos;s{" "}
            <code className="rounded bg-muted px-1 py-0.5">source</code> with
            the template engine when it can. Supply{" "}
            <code className="rounded bg-muted px-1 py-0.5">compiledHtml</code>/
            <code className="rounded bg-muted px-1 py-0.5">compiledText</code>{" "}
            only for templates that import files the server doesn&apos;t have
            (the CLI renders locally; the dashboard compiles in the editor).{" "}
            <code className="rounded bg-muted px-1 py-0.5">
              POST /:id/publish
            </code>{" "}
            refuses a template with no{" "}
            <code className="rounded bg-muted px-1 py-0.5">compiledHtml</code>.
            AI generation is dashboard-only — there is no generation endpoint
            here. Templates can be deleted, but a delete is refused with 409
            while a draft, scheduled, queued, or processing broadcast or an
            enabled workflow still uses the template.
          </p>
        </div>

        <h3 className="mb-3 font-medium text-lg">Get a Template</h3>
        <p className="mb-4 text-muted-foreground">
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">
            GET /v1/templates/:id
          </code>{" "}
          returns full detail, org-scoped.{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            ?source=false
          </code>{" "}
          omits{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">source</code>,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            compiledHtml
          </code>
          , and{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            compiledText
          </code>{" "}
          —{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            sourceHash
          </code>{" "}
          still comes back so a caller can tell whether the source changed
          without fetching it. The list route (
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            GET /v1/templates
          </code>
          ) never returns source, content, compiledHtml, compiledText,
          createdBy, or lastEditedBy — those five stay on this detail route
          only.
        </p>
        <p className="mb-4 text-muted-foreground">
          Template detail responses (this route, create, PATCH and duplicate)
          include{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            variableSchema
          </code>
          : one entry per variable, with its{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">name</code>,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">sesName</code>{" "}
          (its name in the compiled HTML, dots camel-cased),{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">type</code>{" "}
          from the template&apos;s{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">Props</code>{" "}
          type,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">required</code>
          , and an{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">example</code>{" "}
          from{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">testData</code>
          , a{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">fallback</code>{" "}
          (the{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            |fallback
          </code>{" "}
          default on the variable&apos;s first occurrence in the HTML (omitted
          when that occurrence has none), HTML-escaped as in the HTML) and a{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">label</code>{" "}
          (from the organization&apos;s template variable of the same name),
          each only when known. An{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">example</code>{" "}
          is left out when the value is a string over 1,024 characters or
          isn&apos;t a string, number or boolean. It is derived when the
          server&apos;s template engine compiles the source, and is{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">null</code>{" "}
          when no such compile produced the stored HTML: a template with no
          source, an SMS template, a template whose source format isn&apos;t
          React Email, a source the engine can&apos;t render statically (it
          reported issues, or it imports something outside the allowlist), a
          template not compiled since this field shipped, a CLI push whose HTML
          differs from the engine&apos;s, or compiled output later set by hand
          (a source-less PATCH that changes{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            compiledHtml
          </code>
          ,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            compiledText
          </code>{" "}
          or{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            variables
          </code>
          , or a dashboard edit of{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            variables
          </code>
          ). A variable is required only when{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">Props</code>{" "}
          declares it non-optional (no{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">?</code>,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            | undefined
          </code>{" "}
          or{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">| null</code>),
          the HTML renders it at least once outside the then-branch of an{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            {"{{#if}}"}
          </code>{" "}
          on its own name (a use in that{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            {"{{else}}"}
          </code>{" "}
          branch counts), no occurrence has a{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            |fallback
          </code>
          , and Wraps doesn&apos;t fill it on batch sends (
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            unsubscribeUrl
          </code>
          ,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            preferencesUrl
          </code>
          ,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            organizationName
          </code>
          , <code className="rounded bg-muted px-1 py-0.5 text-xs">email</code>,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            contactEmail
          </code>
          ,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            contactFirstName
          </code>
          ,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            contactLastName
          </code>
          ,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            contactCompany
          </code>
          ,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            contactJobTitle
          </code>
          , and any name starting{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            contactProperties
          </code>
          ). The subject is not considered. A template with no readable{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">Props</code>{" "}
          type requires nothing.
        </p>
        <p className="mb-4 text-muted-foreground">
          Skipped recipients: a broadcast, or a workflow send step, that sends
          through the template&apos;s SES copy skips a recipient instead of
          sending a required variable (as{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">required</code>{" "}
          defines it above) as an empty string, when that variable has no value
          for them: absent, null or an empty string after a broadcast&apos;s
          variable mappings (
          <code className="rounded bg-muted px-1 py-0.5 text-xs">0</code> and{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">false</code>{" "}
          are values). The check runs only when the template is published and
          current: it has a{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            variableSchema
          </code>
          , and the source SES holds is the stored source. The subject&apos;s
          variables are never checked, and a workflow step with its own subject
          sends raw HTML and isn&apos;t checked. A skipped recipient gets status{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">skipped</code>,
          with the missing names in{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">error</code> (
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            Missing required template variables: firstName
          </code>
          ). It is never sent or retried, and counts as neither sent nor failed.
          Find them on the broadcast page (the Skipped count and the Skipped
          recipients tab), in a broadcast&apos;s{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">skipped</code>{" "}
          count, with{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            GET /v1/batch/:id/recipients?status=skipped
          </code>{" "}
          and with{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            GET /v1/email/logs?status=skipped
          </code>
          . In a workflow, the run moves on to the next step, and the send
          step&apos;s result has{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            skipped: true
          </code>
          ,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            reason: &quot;missing_required_variables&quot;
          </code>{" "}
          and{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">missing</code>.
          Skipped messages don&apos;t appear in the dashboard&apos;s Emails
          list.
        </p>
        <CodeBlock
          className="mb-8 h-auto"
          data={[
            {
              language: "json",
              filename: "template detail response",
              code: templateDetailExample,
            },
          ]}
        >
          <CodeBlockHeader>
            <CodeBlockFiles>
              {(item) => (
                <CodeBlockFilename key={item.language} value={item.language}>
                  {item.filename}
                </CodeBlockFilename>
              )}
            </CodeBlockFiles>
            <CodeBlockCopyButton />
          </CodeBlockHeader>
          <CodeBlockBody>
            {(item) => (
              <CodeBlockItem
                key={item.language}
                lineNumbers={false}
                value={item.language}
              >
                <CodeBlockContent language={item.language}>
                  {item.code}
                </CodeBlockContent>
              </CodeBlockItem>
            )}
          </CodeBlockBody>
        </CodeBlock>

        <h3 className="mb-3 font-medium text-lg">
          Update a Template — Last-Write-Wins Unless You Opt Out
        </h3>
        <p className="mb-4 text-muted-foreground">
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">
            PATCH /v1/templates/:id
          </code>{" "}
          is a partial update. By default it's last-write-wins. Send{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            ifUnmodifiedSince
          </code>{" "}
          (an ISO 8601 timestamp) to reject the update with 409 instead, when
          the stored{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            updatedAt
          </code>{" "}
          is later. When{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">source</code>{" "}
          changes, a new template-version row is written (skipped if the source
          is unchanged from the latest version) — and a template last edited via
          this route or the dashboard cannot be silently overwritten by a CLI{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">push</code>{" "}
          without{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">force</code>.
        </p>
        <CodeBlock
          className="mb-8 h-auto"
          data={[
            {
              language: "json",
              filename: "PATCH conflict response",
              code: templatePatchConflictExample,
            },
          ]}
        >
          <CodeBlockHeader>
            <CodeBlockFiles>
              {(item) => (
                <CodeBlockFilename key={item.language} value={item.language}>
                  {item.filename}
                </CodeBlockFilename>
              )}
            </CodeBlockFiles>
            <CodeBlockCopyButton />
          </CodeBlockHeader>
          <CodeBlockBody>
            {(item) => (
              <CodeBlockItem
                key={item.language}
                lineNumbers={false}
                value={item.language}
              >
                <CodeBlockContent language={item.language}>
                  {item.code}
                </CodeBlockContent>
              </CodeBlockItem>
            )}
          </CodeBlockBody>
        </CodeBlock>

        <h3 className="mb-3 font-medium text-lg">Publish to SES</h3>
        <p className="mb-4 text-muted-foreground">
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">
            POST /v1/templates/:id/publish
          </code>{" "}
          creates the SES email template from the row's compiled HTML/text, then
          marks the template PUBLISHED. Requires a subject, a connected AWS
          account (optionally{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            {"{ awsAccountId }"}
          </code>{" "}
          in the body to pick one), and compiledHtml already set (compiled from
          the source, or sent via PATCH). Wraps updates an SES template that
          already has that name only if Wraps created it in that AWS account and
          region. Otherwise the publish returns 409 and SES is left unchanged:
          rename the template, or, for a template pushed from the CLI, push it
          again with{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            wraps email templates push
          </code>
          . After a rename, the SES template under the old name stays in place.
        </p>
        <CodeBlock
          className="mb-4 h-auto"
          data={[
            {
              language: "json",
              filename: "publish response",
              code: templatePublishExample,
            },
          ]}
        >
          <CodeBlockHeader>
            <CodeBlockFiles>
              {(item) => (
                <CodeBlockFilename key={item.language} value={item.language}>
                  {item.filename}
                </CodeBlockFilename>
              )}
            </CodeBlockFiles>
            <CodeBlockCopyButton />
          </CodeBlockHeader>
          <CodeBlockBody>
            {(item) => (
              <CodeBlockItem
                key={item.language}
                lineNumbers={false}
                value={item.language}
              >
                <CodeBlockContent language={item.language}>
                  {item.code}
                </CodeBlockContent>
              </CodeBlockItem>
            )}
          </CodeBlockBody>
        </CodeBlock>

        <p className="text-muted-foreground text-sm">
          <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
            POST /v1/templates
          </code>{" "}
          creates a DRAFT (always react-email format — a{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            sourceFormat
          </code>{" "}
          in the body is ignored) and 409s on a duplicate slug in the org.{" "}
          <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
            POST /v1/templates/:id/duplicate
          </code>{" "}
          copies content, channel, and previewText into a new DRAFT named
          "&lt;name&gt; (Copy)" — slug, sesTemplateName, and publishedAt are
          never copied. The CLI's{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            GET /v1/templates/pull
          </code>{" "}
          is unchanged by default (omit{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">limit</code>{" "}
          for every template in one response); pass{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">limit</code> to
          opt into cursor pagination and{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            source=false
          </code>{" "}
          to omit the TSX source from every row.
        </p>

        <h3 className="mb-3 font-medium text-lg">Delete Templates</h3>
        <p className="mb-4 text-muted-foreground">
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">
            DELETE /v1/templates/:id?confirm=true
          </code>{" "}
          deletes one template with its versions. Its bulk form,{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            DELETE /v1/templates?confirm=true
          </code>
          , takes a body of{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            {"{ ids }"}
          </code>{" "}
          with 1 to 100 template ids. Both need{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            confirm=true
          </code>
          , or they return 400 before anything changes. A published SES copy is
          removed best-effort, only from the AWS accounts where Wraps has a
          record of creating it; any other SES template of that name is left in
          place.
        </p>
        <div className="mb-4 rounded-lg border-primary border-l-4 bg-primary/10 p-4">
          <p className="font-medium text-sm">A delete can return 409</p>
          <p className="mt-2 text-muted-foreground text-sm">
            A template still used by a{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">draft</code>,{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">
              scheduled
            </code>
            ,{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">queued</code>
            , or{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">
              processing
            </code>{" "}
            broadcast, or by an enabled workflow, blocks the delete. The single
            route returns 409 and deletes nothing, and{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">
              blockingIds
            </code>{" "}
            lists the blocking template ids. The bulk route is all-or-nothing:
            one blocked template fails the whole request. Completed, failed, and
            cancelled broadcasts, and draft, paused, and archived workflows, do
            not block. On the bulk route, ids that are not templates of this
            organization are listed in{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">
              notFound
            </code>{" "}
            and skipped.
          </p>
        </div>
      </section>

      {/* Segments */}
      <section className="mb-12">
        <SectionHeading
          className="mb-6"
          id="segments"
          markdown={SECTION_MD.segments}
          title="Segments"
        />
        <div className="mb-4 rounded-lg border-warning border-l-4 bg-warning/10 p-4">
          <p className="font-medium text-sm">
            Every /v1/segments route requires the Pro plan or above
          </p>
          <p className="mt-2 text-muted-foreground text-sm">
            This includes reads — a Free org gets 403 on every verb here, not
            just create. Stricter than the dashboard, which only gates creating
            a segment. A downgraded org's only path to its own segments is the
            dashboard.
          </p>
        </div>
        <p className="mb-4 text-muted-foreground">
          A segment is a saved audience filter used for broadcast targeting and
          workflow entry/exit. The{" "}
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">
            condition
          </code>{" "}
          field is the same filter-condition tree the dashboard's segment
          builder produces — AND/OR groups, each holding one or more{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            {"{ field, operator, value }"}
          </code>{" "}
          filters, with optional nesting. This reference doesn't re-list every
          field and operator — that list lives in the dashboard's segment
          builder, where it can change. Use{" "}
          <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
            POST /v1/segments/preview
          </code>{" "}
          to check whether a condition you constructed is valid before saving
          it.
        </p>
        <p className="mb-4 text-muted-foreground">
          Both{" "}
          <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
            GET /v1/segments
          </code>{" "}
          and{" "}
          <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
            GET /v1/segments/:id
          </code>{" "}
          compute{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            memberCount
          </code>{" "}
          live against current contacts at request time — never the segment's
          stored/cached count, which can drift from what a broadcast would
          actually send to. No response from this API ever includes{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            createdBy
          </code>
          .
        </p>
        <div className="mb-4 rounded-lg border-primary border-l-4 bg-primary/10 p-4">
          <p className="font-medium text-sm">
            Deleting a segment can return 409
          </p>
          <p className="mt-2 text-muted-foreground text-sm">
            <code className="rounded bg-muted px-1 py-0.5 text-xs">
              DELETE /v1/segments/:id
            </code>{" "}
            refuses with 409 instead of deleting when a{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">
              scheduled
            </code>
            ,{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">queued</code>
            , or{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">
              processing
            </code>{" "}
            broadcast still targets the segment — deleting out from under a live
            send would silently strand its targeting. A segment referenced only
            by a{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">draft</code>,{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">
              completed
            </code>
            ,{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">failed</code>
            , or{" "}
            <code className="rounded bg-muted px-1 py-0.5 text-xs">
              cancelled
            </code>{" "}
            broadcast can be deleted.
          </p>
        </div>
      </section>

      {/* Email Suppressions */}
      <section className="mb-12">
        <SectionHeading
          className="mb-6"
          id="suppressions"
          markdown={SECTION_MD.suppressions}
          title="Email Suppressions"
        />
        <p className="mb-4 text-muted-foreground">
          The SES account-level suppression list, kept per AWS account. Wraps
          stops sending to a suppressed address. Each route takes the Wraps
          account id, not the 12-digit AWS account number.
        </p>

        <h3 className="mb-3 font-medium text-lg">Add a Suppressed Address</h3>
        <p className="mb-4 text-muted-foreground">
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">
            POST /v1/suppressions
          </code>{" "}
          takes{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            awsAccountId
          </code>
          , <code className="rounded bg-muted px-1 py-0.5 text-xs">email</code>,
          and{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">reason</code> (
          <code className="rounded bg-muted px-1 py-0.5 text-xs">BOUNCE</code>{" "}
          or{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            COMPLAINT
          </code>
          ). Repeat adds are idempotent: an address that is already suppressed
          returns{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            alreadyPresent: true
          </code>{" "}
          and nothing new is written. A bounce can be upgraded to a complaint,
          but a complaint is never downgraded. A matching contact is marked
          suppressed so broadcasts skip it. Needs{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            awsAccounts:write
          </code>
          ; API keys need{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            contacts:write
          </code>
          .
        </p>

        <h3 className="mb-3 font-medium text-lg">Add Many at Once</h3>
        <p className="mb-4 text-muted-foreground">
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">
            POST /v1/suppressions/bulk
          </code>{" "}
          adds 1 to 100 entries in one request, each with its own{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            awsAccountId
          </code>
          . The response has one result per entry, in request order. An entry
          that fails (an invalid address, an account outside the organization,
          an SES denial, or an SES error) fails only itself. An empty list or
          more than 100 entries returns 400.
        </p>

        <h3 className="mb-3 font-medium text-lg">
          Remove a Suppressed Address
        </h3>
        <p className="mb-4 text-muted-foreground">
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">
            DELETE
            /v1/suppressions/:email?awsAccountId=&lt;id&gt;&amp;confirm=true
          </code>{" "}
          removes one address. Percent-encode the email in the path. An address
          suppressed for a complaint also needs{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            acknowledgedComplaint=true
          </code>
          , or the route returns 409. A contact for this address whose status is{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            suppressed
          </code>{" "}
          becomes{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">active</code>{" "}
          again; other statuses are unchanged. Needs{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            awsAccounts:write
          </code>
          .
        </p>
      </section>

      {/* Contact Topics */}
      <section className="mb-12">
        <SectionHeading
          className="mb-6"
          id="contact-topics"
          markdown={SECTION_MD.contactTopics}
          title="Contact Topics: PATCH vs PUT"
        />
        <p className="mb-4 text-muted-foreground">
          Topic subscriptions support two update strategies with different
          semantics:
        </p>
        <div className="mb-6 grid gap-4 sm:grid-cols-2">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">
                PATCH /v1/contacts/:id
              </CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-muted-foreground text-sm">
                <strong>Adds</strong> topics to existing subscriptions. No
                topics are removed. Safe for incremental updates from multiple
                sources.
              </p>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">
                PUT /v1/contacts/:id/topics
              </CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-muted-foreground text-sm">
                <strong>Replaces</strong> the topic list. Topics not in the new
                list become unsubscribed; their rows are kept. Triggers workflow
                events for both additions and removals.
              </p>
            </CardContent>
          </Card>
        </div>
        <p className="mb-4 text-muted-foreground text-sm">
          Both endpoints accept{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">topicIds</code>{" "}
          (UUIDs) and{" "}
          <code className="rounded bg-muted px-1 py-0.5 text-xs">
            topicSlugs
          </code>{" "}
          (human-readable slugs). Topics with double opt-in enabled will send a
          confirmation email unless the contact is already subscribed or
          confirmed before.
        </p>
        <CodeBlock
          className="h-auto"
          data={[
            {
              language: "bash",
              filename: "PATCH vs PUT",
              code: contactTopicPatchExample,
            },
          ]}
        >
          <CodeBlockHeader>
            <CodeBlockFiles>
              {(item) => (
                <CodeBlockFilename key={item.language} value={item.language}>
                  {item.filename}
                </CodeBlockFilename>
              )}
            </CodeBlockFiles>
            <CodeBlockCopyButton />
          </CodeBlockHeader>
          <CodeBlockBody>
            {(item) => (
              <CodeBlockItem
                key={item.language}
                lineNumbers={false}
                value={item.language}
              >
                <CodeBlockContent language={item.language}>
                  {item.code}
                </CodeBlockContent>
              </CodeBlockItem>
            )}
          </CodeBlockBody>
        </CodeBlock>
      </section>

      {/* SDK Usage */}
      <section className="mb-12">
        <h2 className="mb-6 font-bold text-2xl" id="sdk-usage">
          SDK Usage
        </h2>
        <p className="mb-4 text-muted-foreground">
          The{" "}
          <code className="rounded bg-muted px-1.5 py-0.5 text-sm">
            @wraps.dev/client
          </code>{" "}
          SDK provides a typed wrapper around the API.
        </p>
        <CodeBlock
          className="h-auto"
          data={[
            { language: "typescript", filename: "client.ts", code: sdkExample },
          ]}
        >
          <CodeBlockHeader>
            <CodeBlockFiles>
              {(item) => (
                <CodeBlockFilename key={item.language} value={item.language}>
                  {item.filename}
                </CodeBlockFilename>
              )}
            </CodeBlockFiles>
            <CodeBlockCopyButton />
          </CodeBlockHeader>
          <CodeBlockBody>
            {(item) => (
              <CodeBlockItem
                key={item.language}
                lineNumbers={false}
                value={item.language}
              >
                <CodeBlockContent language={item.language}>
                  {item.code}
                </CodeBlockContent>
              </CodeBlockItem>
            )}
          </CodeBlockBody>
        </CodeBlock>
      </section>

      {/* OpenAPI Spec */}
      <section className="mb-12">
        <SectionHeading
          className="mb-6"
          id="openapi-spec"
          markdown={SECTION_MD.openapi}
          title="OpenAPI Spec"
        />
        <p className="mb-4 text-muted-foreground">
          The full OpenAPI 3.0.3 specification is auto-generated from route
          definitions. Use it with any OpenAPI-compatible tool.
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">Interactive Docs</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="mb-3 text-muted-foreground text-sm">
                Browse and test endpoints in the Swagger UI.
              </p>
              <Button
                render={
                  <a
                    href="https://api.wraps.dev/swagger"
                    rel="noopener noreferrer"
                    target="_blank"
                  />
                }
                size="sm"
                variant="outline"
              >
                Open Swagger UI
                <ExternalLink className="ml-1.5 h-3.5 w-3.5" />
              </Button>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-base">JSON Spec</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="mb-3 text-muted-foreground text-sm">
                Import into Postman, Insomnia, Scalar, or any OpenAPI tool.
              </p>
              <Button
                render={
                  <a
                    href="https://api.wraps.dev/swagger/json"
                    rel="noopener noreferrer"
                    target="_blank"
                  />
                }
                size="sm"
                variant="outline"
              >
                Download OpenAPI JSON
                <ExternalLink className="ml-1.5 h-3.5 w-3.5" />
              </Button>
            </CardContent>
          </Card>
        </div>
      </section>

      {/* Next Steps */}
      <section>
        <h2 className="mb-4 font-semibold text-2xl" id="next-steps">
          Next Steps
        </h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Rate Limits</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="mb-3 text-muted-foreground text-sm">
                Per-minute and daily limits by plan.
              </p>
              <Button
                render={<Link href="/docs/reference/rate-limits" />}
                size="sm"
                variant="outline"
              >
                View Rate Limits <ArrowRight className="ml-2 h-4 w-4" />
              </Button>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Error Codes</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="mb-3 text-muted-foreground text-sm">
                Complete reference for CLI and SDK error codes.
              </p>
              <Button
                render={<Link href="/docs/reference/errors" />}
                size="sm"
                variant="outline"
              >
                View Error Codes <ArrowRight className="ml-2 h-4 w-4" />
              </Button>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Platform SDK</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="mb-3 text-muted-foreground text-sm">
                Typed TypeScript wrapper for the API.
              </p>
              <Button
                render={<Link href="/docs/client-sdk-reference" />}
                size="sm"
                variant="outline"
              >
                View SDK Reference <ArrowRight className="ml-2 h-4 w-4" />
              </Button>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Environment Variables</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="mb-3 text-muted-foreground text-sm">
                All env vars for CLI, SDKs, and CI/CD.
              </p>
              <Button
                render={<Link href="/docs/reference/environment-variables" />}
                size="sm"
                variant="outline"
              >
                View Env Vars <ArrowRight className="ml-2 h-4 w-4" />
              </Button>
            </CardContent>
          </Card>
        </div>
      </section>
    </DocsLayout>
  );
}
