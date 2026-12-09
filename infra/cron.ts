/**
 * Scheduled Cron Jobs for Wraps Platform
 *
 * AuditLogCleanup:
 * - Runs nightly at 02:00 UTC in production
 * - Deletes audit_log rows older than the org's plan retention window
 * - free=7d, starter=30d, growth=90d, scale=365d
 *
 * MessageSendCleanup:
 * - Runs nightly at 03:00 UTC in production (offset from AuditLogCleanup so
 *   the two don't contend)
 * - Deletes message_send rows older than the org's plan-based window plus a
 *   30-day grace month, and contact_event rows past their expires_at. Warns
 *   org owners/admins once when rows enter the grace window, before they are
 *   actually deleted. See apps/api/src/workers/message-send-cleanup.ts.
 * - Deletion is LIVE (RETENTION_DRY_RUN=false) since 2026-09-11, after a
 *   human reviewed the production dry-run report for that night: 8,611
 *   message_send rows across three orgs (atolljobs 9, rinya 6,
 *   fsi-language-courses 8,596), zero contact_event rows. Set it back to
 *   "true" to return the sweep to reporting-only. See plans/210 step 8.
 *
 * WorkflowReaper:
 * - Runs hourly in production
 * - Detects and fails stuck workflow executions:
 *   - Paused executions with nextStepScheduledAt > 30 minutes ago
 *   - Waiting executions with waitTimeoutAt > 5 minutes ago
 * - This is a backstop for lost EventBridge Scheduler deliveries; each
 *   paused/waiting execution also has its own one-time schedule that
 *   normally resumes it. Always-on so the backstop is never disarmed.
 *
 * BroadcastReaper:
 * - Runs every 15 minutes in production
 * - Revives broadcasts stuck in `processing` with no progress for 30 minutes,
 *   re-enqueueing the next chunk from the durable heartbeat. Backstop for a
 *   chunk message that SQS delivered to nobody — observed when the broadcast's
 *   own SES delivery-event webhooks saturate the account's Lambda concurrency
 *   and starve the batch queue's event source mapping. See
 *   apps/api/src/workers/broadcast-reaper.ts.
 *
 * EventFeedStaleness:
 * - Runs hourly at :15 in production
 * - Flags connected AWS accounts whose SES event feed has gone silent
 *   while sends are still happening, and emails the org owner once per
 *   episode. See apps/api/src/workers/event-feed-staleness.ts.
 * - SES-capable credentials for @wraps/email are wired via
 *   WRAPS_EMAIL_ROLE_ARN + sts:AssumeRole on the dogfood email role
 *   (see the function definition below).
 * - Also assumes each connected account's own customer role (sts:AssumeRole
 *   on wraps-*) to read the SES Send metric as a fallback signal for SDK
 *   senders, whose message_send rows only exist once an event has already
 *   arrived — the precise DB signal is circular for exactly that population.
 *   Consulted only when the DB signal found nothing (plan 195).
 *
 * AccountHealth:
 * - Runs hourly at :45 in production
 * - Assumes each connected account's customer role and checks SES account
 *   health: sending paused/enforcement, reputation thresholds, daily quota,
 *   sandbox->production transitions. Writes inbox notifications (deduped
 *   per account per day). See apps/api/src/workers/account-health.ts.
 *
 * NotificationDeliveries:
 * - Runs every minute in production
 * - Sweeps the notification delivery queue: sends emails held for
 *   `ifUnreadAfter` once due, and retries failed sends. Calls
 *   auth.api.processDeliveries on the notifications-only auth instance
 *   (@wraps/auth/notifications), looping while hasMore, up to a cap per run.
 *   Without this, delayed notification emails never go out.
 *   See apps/api/src/workers/notification-deliveries.ts.
 * - Sends through getWrapsClient with the same WRAPS_EMAIL_ROLE_ARN wiring as
 *   EventFeedStaleness (see the definition below).
 *
 * CanvasDraftReaper:
 * - Runs every 15 minutes in production
 * - Keeps dashboard canvas drafts idle for over an hour as their creator, or
 *   discards one that can't be kept (the template was saved since, or the
 *   creator may no longer write templates). MCP and API-key drafts are never
 *   touched. See apps/api/src/workers/canvas-draft-reaper.ts.
 * - A keep compiles in the template renderer, so it gets the API's renderer
 *   env and invoke grant (infra/api.ts) and nothing else of the API's.
 * - Self-host has no mirror: the template editor's rollout is off there.
 *   SelfhostCanvasDraftReaper, with the renderer env and grant from
 *   selfhost.config.ts, comes when self-host gets the editor.
 */

import { batchQueue } from "./queues";
import { templateRenderer } from "./renderer";
import { axiomToken, sentryEnv } from "./secrets";

export const broadcastReaperCron = new sst.aws.CronV2("BroadcastReaper", {
  // 15-minute sweep against a 30-minute staleness threshold, so a dead chain
  // is revived within 45 minutes worst case. The threshold cannot go lower
  // without racing the DLQ recovery path (3 receives x 300s = 15 min).
  schedule: "rate(15 minutes)",
  enabled: $app.stage === "production",
  job: {
    handler: "apps/api/src/workers/broadcast-reaper.handler",
    runtime: "nodejs24.x",
    timeout: "5 minutes",
    memory: "256 MB",
    environment: {
      DATABASE_URL:
        process.env.DATABASE_URL ||
        (() => {
          throw new Error("DATABASE_URL is required");
        })(),
      AXIOM_TOKEN: axiomToken.value,
      AXIOM_DATASET: "wraps",
      // Where the revived chunk goes. Without it the reaper throws on every
      // batch it tries to revive, which is the one failure it cannot back off
      // from — it IS the backstop.
      BATCH_QUEUE_URL: batchQueue.url,
      ...sentryEnv,
    },
    permissions: [
      {
        actions: ["sqs:SendMessage"],
        resources: [batchQueue.arn],
      },
    ],
    nodejs: { install: ["pg", "@sentry/profiling-node"] },
  },
});

export const auditLogCleanupCron = new sst.aws.CronV2("AuditLogCleanup", {
  schedule: "cron(0 2 * * ? *)",
  enabled: $app.stage === "production",
  job: {
    handler: "apps/api/src/workers/audit-log-cleanup.handler",
    runtime: "nodejs24.x",
    timeout: "5 minutes",
    memory: "256 MB",
    environment: {
      DATABASE_URL:
        process.env.DATABASE_URL ||
        (() => {
          throw new Error("DATABASE_URL is required");
        })(),
      AXIOM_TOKEN: axiomToken.value,
      AXIOM_DATASET: "wraps",
      ...sentryEnv,
    },
    nodejs: { install: ["pg", "@sentry/profiling-node"] },
  },
});

export const messageSendCleanupCron = new sst.aws.CronV2("MessageSendCleanup", {
  schedule: "cron(0 3 * * ? *)",
  enabled: $app.stage === "production",
  job: {
    handler: "apps/api/src/workers/message-send-cleanup.handler",
    runtime: "nodejs24.x",
    timeout: "15 minutes",
    memory: "512 MB",
    environment: {
      DATABASE_URL:
        process.env.DATABASE_URL ||
        (() => {
          throw new Error("DATABASE_URL is required");
        })(),
      AXIOM_TOKEN: axiomToken.value,
      AXIOM_DATASET: "wraps",
      ...sentryEnv,
      // Live since 2026-09-11 — the step-8 sign-off ran against that night's
      // production dry-run report (8,611 rows, three orgs, no surprises).
      // "true" puts the sweep back in reporting-only mode.
      RETENTION_DRY_RUN: "false",
    },
    nodejs: { install: ["pg", "@sentry/profiling-node"] },
  },
});

export const workflowReaperCron = new sst.aws.CronV2("WorkflowReaper", {
  schedule: "rate(1 hour)",
  enabled: $app.stage === "production",
  job: {
    handler: "apps/api/src/(ee)/workers/workflow-reaper.handler",
    runtime: "nodejs24.x",
    timeout: "5 minutes",
    memory: "256 MB",
    environment: {
      DATABASE_URL:
        process.env.DATABASE_URL ||
        (() => {
          throw new Error("DATABASE_URL is required");
        })(),
      AXIOM_TOKEN: axiomToken.value,
      AXIOM_DATASET: "wraps",
      // The reaper is itself the backstop — when it cannot fail a stuck
      // execution it just logs and moves on, once an hour, forever.
      ...sentryEnv,
    },
    nodejs: { install: ["pg", "@sentry/profiling-node"] },
  },
});

export const eventFeedStalenessCron = new sst.aws.CronV2("EventFeedStaleness", {
  schedule: "cron(15 * * * ? *)",
  enabled: $app.stage === "production",
  job: {
    handler: "apps/api/src/workers/event-feed-staleness.handler",
    runtime: "nodejs24.x",
    // The sweep now makes an STS + CloudWatch round trip per candidate
    // account for the SES send-metric fallback (plan 195), matching why
    // accountHealthCron below already needs 10 minutes.
    timeout: "10 minutes",
    memory: "256 MB",
    environment: {
      DATABASE_URL:
        process.env.DATABASE_URL ||
        (() => {
          throw new Error("DATABASE_URL is required");
        })(),
      AXIOM_TOKEN: axiomToken.value,
      AXIOM_DATASET: "wraps",
      // alertOwner() swallows send failures so one org cannot abort the sweep,
      // which means a permanently failing alert is invisible without this.
      ...sentryEnv,
      // The alert email links to the account's settings page, and resolveAppUrl
      // throws rather than defaulting to app.wraps.dev. Without this the send
      // fails, markAlerted never runs, and the alert retries hourly forever.
      // `||` not `??`: CI passes an unset secret through as an empty string,
      // which `??` would forward verbatim and resolveAppUrl rejects as unset.
      NEXT_PUBLIC_APP_URL:
        process.env.NEXT_PUBLIC_APP_URL || "https://app.wraps.dev",
      // wraps.dev is verified in the dogfood account's SES (010836206701),
      // not this platform account — getWrapsClient() sees this env var and
      // assumes the role from this function's execution role, the same
      // sending identity the web app reaches via Vercel OIDC.
      //
      // Cross-account AssumeRole needs BOTH halves, and the grant below is
      // only the identity half. The other half lives in the dogfood account:
      // wraps-email-role's trust policy must carry a statement allowing
      // sts:AssumeRole from arn:aws:iam::905130073023:root, conditioned on
      // aws:PrincipalArn matching this account's Lambda execution roles.
      // It did not, so every send from here failed AccessDenied and
      // alertOwner() swallowed it — silent for as long as it existed
      // (Sentry API #7747581442, fixed 2026-09-22).
      //
      // That trust policy is NOT managed by this repo. It is a hand-applied
      // change in 010836206701: the role is created by the customer-facing
      // cloudformation/wraps-email-infrastructure.yaml, whose template must
      // NOT grow platform trust — that would let Wraps assume every
      // customer's sending role. Verify with:
      //   aws iam get-role --role-name wraps-email-role \
      //     --profile wraps-dogfood --query Role.AssumeRolePolicyDocument
      WRAPS_EMAIL_ROLE_ARN: "arn:aws:iam::010836206701:role/wraps-email-role",
    },
    // @sentry/profiling-node ships native .node binaries that esbuild cannot
    // bundle; installing it keeps it external, the same as the API handler.
    nodejs: { install: ["pg", "@sentry/profiling-node"] },
    permissions: [
      {
        actions: ["sts:AssumeRole"],
        resources: ["arn:aws:iam::010836206701:role/wraps-email-role"],
      },
      // Assume cross-account customer roles to read the SES Send metric
      {
        actions: ["sts:AssumeRole"],
        resources: ["arn:aws:iam::*:role/wraps-*"],
      },
    ],
  },
});

export const accountHealthCron = new sst.aws.CronV2("AccountHealth", {
  schedule: "cron(45 * * * ? *)",
  enabled: $app.stage === "production",
  job: {
    handler: "apps/api/src/workers/account-health.handler",
    runtime: "nodejs24.x",
    timeout: "10 minutes",
    // 1024 MB, not 256 MB: the sweep's resident set measured 194 MB before the
    // byo-notifications migration and 256 MB after it, so at 256 MB the runtime
    // sat at its hard ceiling and the ~29-account sweep went from ~173s to
    // timing out every run. Memory also buys CPU proportionally, so this keeps
    // the sweep well inside the 10-minute timeout with room for the notify path.
    memory: "1024 MB",
    environment: {
      DATABASE_URL:
        process.env.DATABASE_URL ||
        (() => {
          throw new Error("DATABASE_URL is required");
        })(),
      // The sweep emits `activation.production_access` to the platform. An
      // unset key turns that emit into a silent no-op, so fail the deploy.
      WRAPS_API_KEY:
        process.env.WRAPS_API_KEY ||
        (() => {
          throw new Error("WRAPS_API_KEY is required");
        })(),
      AXIOM_TOKEN: axiomToken.value,
      AXIOM_DATASET: "wraps",
      // Per-account failures are skipped so one broken role cannot abort the
      // sweep; without this that account silently stops being checked.
      ...sentryEnv,
    },
    nodejs: { install: ["pg", "@sentry/profiling-node"] },
    permissions: [
      // Assume cross-account customer roles to read SES account health
      {
        actions: ["sts:AssumeRole"],
        resources: ["arn:aws:iam::*:role/wraps-*"],
      },
    ],
  },
});

export const notificationDeliveriesCron = new sst.aws.CronV2(
  "NotificationDeliveries",
  {
    schedule: "rate(1 minute)",
    enabled: $app.stage === "production",
    job: {
      handler: "apps/api/src/workers/notification-deliveries.handler",
      runtime: "nodejs24.x",
      timeout: "5 minutes",
      memory: "256 MB",
      environment: {
        DATABASE_URL:
          process.env.DATABASE_URL ||
          (() => {
            throw new Error("DATABASE_URL is required");
          })(),
        // baseURL for the notifications-only instance. No BETTER_AUTH_SECRET and
        // no NODE_ENV=production here on purpose: better-auth refuses its default
        // secret in production, and this instance never signs a token. Set
        // NODE_ENV=production only together with a real secret.
        BETTER_AUTH_URL: process.env.BETTER_AUTH_URL || "https://app.wraps.dev",
        AXIOM_TOKEN: axiomToken.value,
        AXIOM_DATASET: "wraps",
        ...sentryEnv,
        // Email links are built at send time by resolveAppUrl, which throws
        // rather than defaulting to app.wraps.dev (see the EventFeedStaleness
        // comment for the same reason). `||` for the same CI reason.
        NEXT_PUBLIC_APP_URL:
          process.env.NEXT_PUBLIC_APP_URL || "https://app.wraps.dev",
        // Same dogfood email role as EventFeedStaleness; the cross-account trust
        // half is hand-applied in 010836206701 (see that function's comment).
        WRAPS_EMAIL_ROLE_ARN: "arn:aws:iam::010836206701:role/wraps-email-role",
      },
      // @sentry/profiling-node ships native .node binaries that esbuild cannot
      // bundle; installing it keeps it external, the same as the API handler.
      nodejs: { install: ["pg", "@sentry/profiling-node"] },
      permissions: [
        {
          actions: ["sts:AssumeRole"],
          resources: ["arn:aws:iam::010836206701:role/wraps-email-role"],
        },
      ],
    },
  }
);

export const canvasDraftReaperCron = new sst.aws.CronV2("CanvasDraftReaper", {
  // 15-minute sweep against a 1-hour idle window.
  schedule: "rate(15 minutes)",
  enabled: $app.stage === "production",
  job: {
    handler: "apps/api/src/workers/canvas-draft-reaper.handler",
    runtime: "nodejs24.x",
    timeout: "5 minutes",
    memory: "512 MB",
    environment: {
      DATABASE_URL:
        process.env.DATABASE_URL ||
        (() => {
          throw new Error("DATABASE_URL is required");
        })(),
      AXIOM_TOKEN: axiomToken.value,
      AXIOM_DATASET: "wraps",
      ...sentryEnv,
      // The keep's compile, as in infra/api.ts. The handler throws when the
      // function name is unset rather than keep drafts uncompiled.
      TEMPLATE_RENDERER_FUNCTION: templateRenderer.name,
      TEMPLATE_RENDERER_ISOLATION: "none",
    },
    permissions: [
      {
        actions: ["lambda:InvokeFunction"],
        resources: [templateRenderer.arn],
      },
    ],
    nodejs: { install: ["pg", "@sentry/profiling-node"] },
  },
});
