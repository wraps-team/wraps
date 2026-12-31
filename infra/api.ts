/**
 * API Gateway + Lambda for Wraps Platform API
 *
 * Elysia API:
 * - POST /v1/batch - Create batch send
 * - GET /v1/batch/:id - Get batch status
 * - DELETE /v1/batch/:id - Cancel batch send
 * - GET /health - Health check
 *
 * Features:
 * - API key authentication
 * - Rate limiting via DynamoDB
 * - Plan-based feature gating
 * - Scheduled broadcasts via EventBridge Scheduler
 */

import { execSync } from "node:child_process";
import { batchQueue, workflowQueue } from "./queues";
import { realtime } from "./realtime";
import { templateRenderer } from "./renderer";
import { schedulerGroup, schedulerRole } from "./scheduler";
import { axiomToken, realtimeTicketSecret, sentryEnv } from "./secrets";
import { rateLimitTable } from "./tables";

// API Gateway with Elysia Lambda handler
export const api = new sst.aws.ApiGatewayV2("Api", {
  // Wildcard is intentional: this is a public API for customer apps. Auth is
  // Authorization: Bearer only (never cookies), so browsers cannot attach a
  // victim's credentials cross-origin. allowCredentials must stay false —
  // adding cookie-based auth to this API would require revisiting this.
  cors: {
    allowOrigins: ["*"],
    allowHeaders: [
      "Content-Type",
      "Authorization",
      "X-Organization-Id",
      "Mcp-Protocol-Version",
    ],
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    maxAge: "1 day",
  },
  // Custom domain for production (DNS managed in Cloudflare)
  domain:
    $app.stage === "production"
      ? {
          name: "api.wraps.dev",
          dns: sst.cloudflare.dns(),
        }
      : undefined,
  transform: {
    api: {
      tags: {
        ManagedBy: "sst",
        Service: "wraps-api",
      },
    },
  },
});

// Main API handler - Elysia app
export const apiHandler = new sst.aws.Function("ApiHandler", {
  handler: "apps/api/src/lambda.handler",
  runtime: "nodejs24.x",
  timeout: "30 seconds",
  memory: "512 MB",
  environment: {
    NODE_ENV: "production",
    DATABASE_URL: process.env.DATABASE_URL ?? "",
    AXIOM_TOKEN: axiomToken.value,
    AXIOM_DATASET: "wraps",
    BATCH_QUEUE_URL: batchQueue.url,
    // PostHog for activation tracking, MCP telemetry and captureException.
    // Unset means the no-op client, so every capture is silently dropped.
    POSTHOG_KEY: process.env.POSTHOG_KEY ?? "",
    RATE_LIMIT_TABLE_NAME: rateLimitTable.name,
    // EventBridge Scheduler config for scheduled broadcasts
    BATCH_QUEUE_ARN: batchQueue.arn,
    SCHEDULER_ROLE_ARN: schedulerRole.arn,
    SCHEDULER_GROUP_NAME: schedulerGroup.name,
    // Workflow automation queue
    WORKFLOW_QUEUE_URL: workflowQueue.url,
    WORKFLOW_QUEUE_ARN: workflowQueue.arn,
    // Confirmation email tokens (double opt-in). Fail the deploy rather than
    // ship an unset signing key: the API, web and the batch workers all sign
    // and verify unsubscribe tokens with this, so a missing or mismatched
    // value silently breaks every unsubscribe link — a CAN-SPAM and
    // deliverability problem, not a degraded feature. `||` not `??` because CI
    // forwards an unset secret as an empty string (see NEXT_PUBLIC_APP_URL
    // below), which `??` would pass through as a valid-looking key.
    UNSUBSCRIBE_SECRET:
      process.env.UNSUBSCRIBE_SECRET ||
      (() => {
        throw new Error("UNSUBSCRIBE_SECRET is required");
      })(),
    // Activation events to the platform. Fail the deploy rather than ship an
    // unset key — an empty key silently turns every activation event emit into
    // a no-op. `||` not `??`: CI forwards an unset secret as an empty string.
    WRAPS_API_KEY:
      process.env.WRAPS_API_KEY ||
      (() => {
        throw new Error("WRAPS_API_KEY is required");
      })(),
    // `||` not `??`: CI passes an unset secret through as an empty string,
    // which `??` would forward verbatim and resolveAppUrl rejects as unset.
    NEXT_PUBLIC_APP_URL:
      process.env.NEXT_PUBLIC_APP_URL || "https://app.wraps.dev",
    // Template compile runs in the isolated renderer (infra/renderer.ts),
    // without a TenantId until AWS enables tenant isolation (see infra/renderer.ts).
    // CLI pushes compile 4 templates at a time.
    TEMPLATE_RENDERER_FUNCTION: templateRenderer.name,
    TEMPLATE_RENDERER_ISOLATION: "none",
    TEMPLATE_RENDER_CONCURRENCY: "4",
    // Rollout allowlist for the visual template editor (@wraps/auth/rollout):
    // comma-separated org IDs, `*` for everyone, empty for off. Set from the
    // GitHub Actions variable in deploy-api.yml; the web app reads its own
    // copy from the Vercel project env.
    WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS:
      process.env.WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS ?? "",
    // The same for tenants (/v1/tenants). Only the API reads it.
    WRAPS_ROLLOUT_TENANTS_ORGS: process.env.WRAPS_ROLLOUT_TENANTS_ORGS ?? "",
    // Realtime connect tickets (POST /v1/realtime/tickets): the socket URL
    // handed to the browser, and the key the tickets are signed with. The
    // API needs nothing else from the gateway (infra/realtime.ts).
    REALTIME_URL: realtime.url,
    REALTIME_TICKET_SECRET: realtimeTicketSecret.value,
    // No AI provider config here on purpose: all inference lives in the three
    // apps/web routes, so the keys belong on the web function. This lambda
    // carried ANTHROPIC_API_KEY for a workflow generator that never existed.
    ...sentryEnv,
  },
  link: [rateLimitTable, batchQueue, workflowQueue],
  nodejs: {
    install: ["pg", "@sentry/profiling-node"], // PostgreSQL driver + Sentry native profiler
    sourcemap: true,
  },
  hook: {
    postbuild: async (buildDir) => {
      const authToken = process.env.SENTRY_AUTH_TOKEN;
      if (!authToken) {
        console.warn("SENTRY_AUTH_TOKEN not set, skipping source map upload");
        return;
      }
      const env = {
        ...process.env,
        SENTRY_AUTH_TOKEN: authToken,
        SENTRY_ORG: "wraps",
        SENTRY_PROJECT: "api",
      };
      try {
        execSync(`npx @sentry/cli sourcemaps inject ${buildDir}`, {
          stdio: "inherit",
          env,
        });
        execSync(`npx @sentry/cli sourcemaps upload ${buildDir}`, {
          stdio: "inherit",
          env,
        });
        console.log("Sentry source maps uploaded for API");
        // Delete .map files so they don't ship to Lambda
        execSync(`find ${buildDir} -name '*.map' -delete`, {
          stdio: "inherit",
        });
      } catch (err) {
        console.error("Sentry source map upload failed:", err);
      }
    },
  },
  url: false, // We use API Gateway, not function URLs
  permissions: [
    // Allow creating/updating/deleting EventBridge Scheduler schedules
    {
      actions: [
        "scheduler:CreateSchedule",
        "scheduler:UpdateSchedule",
        "scheduler:DeleteSchedule",
        "scheduler:GetSchedule",
      ],
      resources: [
        $interpolate`arn:aws:scheduler:*:*:schedule/${schedulerGroup.name}/*`,
      ],
    },
    // Allow passing the scheduler role to EventBridge
    {
      actions: ["iam:PassRole"],
      resources: [schedulerRole.arn],
    },
    // Compile templates in the isolated renderer
    {
      actions: ["lambda:InvokeFunction"],
      resources: [templateRenderer.arn],
    },
    // Allow assuming customer AWS roles for sending emails (double opt-in, etc.)
    {
      actions: ["sts:AssumeRole"],
      resources: ["*"], // Customer roles are in their AWS accounts
    },
  ],
});

// Route all requests to the Elysia handler
api.route("ANY /{proxy+}", apiHandler.arn);
api.route("ANY /", apiHandler.arn);
