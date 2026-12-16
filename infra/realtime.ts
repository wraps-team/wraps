/**
 * Realtime WebSocket gateway for the template editor.
 *
 * The browser asks the API for a connect ticket (POST /v1/realtime/tickets,
 * which runs the rollout, permission and template gates), then opens this
 * socket with `?ticket=`. Three small handlers, none with database access:
 * - $connect verifies the ticket, spends it, checks the connection caps and
 *   records the connection;
 * - $disconnect deletes the connection;
 * - $default answers pings and extends the connection's expiry.
 *
 * No handler links the table: a table link grants every DynamoDB action on
 * it, and $connect and $default are internet-facing. Each gets only the
 * actions it uses. Only $default links the gateway, for the grant that lets
 * it post the pong. The connect-ticket secret goes to $connect (verify) and
 * ApiHandler (mint, infra/api.ts) as an environment variable, never a link.
 *
 * This file must not import infra/api.ts or infra/alarms.ts (alarms.ts
 * imports the routes from here).
 */

import { axiomToken, realtimeTicketSecret, sentryEnv } from "./secrets";
import { realtimeConnections } from "./tables";

export const realtime = new sst.aws.ApiGatewayWebSocket("Realtime", {
  // Custom domain for production (DNS managed in Cloudflare), as infra/api.ts.
  domain:
    $app.stage === "production"
      ? {
          name: "ws.wraps.dev",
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
    // The gateway has no authorizer ($connect checks the ticket itself), so
    // every connect attempt and every client frame invokes a Lambda. The
    // stage is created with no route settings, so cap the rate here.
    stage: {
      defaultRouteSettings: {
        throttlingBurstLimit: 100,
        throttlingRateLimit: 50,
      },
    },
  },
});

/** What every realtime handler shares. */
const common = {
  runtime: "nodejs24.x" as const,
  timeout: "10 seconds" as const,
  memory: "256 MB" as const,
  // lib/sentry.ts loads @sentry/profiling-node, whose native .node binaries
  // esbuild cannot bundle; installing it keeps it external.
  nodejs: { install: ["@sentry/profiling-node"] },
};

export const realtimeConnectRoute = realtime.route("$connect", {
  ...common,
  handler: "apps/api/src/realtime/connect.handler",
  environment: {
    NODE_ENV: "production",
    // Log lines go to Axiom as well as CloudWatch, as ApiHandler's and the crons' do.
    AXIOM_TOKEN: axiomToken.value,
    AXIOM_DATASET: "wraps",
    REALTIME_TICKET_SECRET: realtimeTicketSecret.value,
    REALTIME_TABLE_NAME: realtimeConnections.name,
    REALTIME_MAX_CONNECTIONS_PER_ORG: "200",
    REALTIME_MAX_CONNECTIONS_PER_USER: "20",
    ...sentryEnv,
  },
  permissions: [
    {
      actions: ["dynamodb:PutItem"],
      resources: [realtimeConnections.arn],
    },
    {
      actions: ["dynamodb:Query"],
      resources: [$interpolate`${realtimeConnections.arn}/index/byOrg`],
    },
  ],
});

export const realtimeDisconnectRoute = realtime.route("$disconnect", {
  ...common,
  handler: "apps/api/src/realtime/disconnect.handler",
  environment: {
    NODE_ENV: "production",
    // Log lines go to Axiom as well as CloudWatch, as ApiHandler's and the crons' do.
    AXIOM_TOKEN: axiomToken.value,
    AXIOM_DATASET: "wraps",
    REALTIME_TABLE_NAME: realtimeConnections.name,
    ...sentryEnv,
  },
  permissions: [
    {
      actions: ["dynamodb:DeleteItem"],
      resources: [realtimeConnections.arn],
    },
  ],
});

export const realtimeDefaultRoute = realtime.route("$default", {
  ...common,
  handler: "apps/api/src/realtime/default.handler",
  environment: {
    NODE_ENV: "production",
    // Log lines go to Axiom as well as CloudWatch, as ApiHandler's and the crons' do.
    AXIOM_TOKEN: axiomToken.value,
    AXIOM_DATASET: "wraps",
    REALTIME_TABLE_NAME: realtimeConnections.name,
    REALTIME_MANAGEMENT_ENDPOINT: realtime.managementEndpoint,
    ...sentryEnv,
  },
  // The one function that links the gateway: the link grants posting to
  // connections, which the pong needs.
  link: [realtime],
  permissions: [
    {
      actions: [
        "dynamodb:GetItem",
        "dynamodb:UpdateItem",
        "dynamodb:DeleteItem",
      ],
      resources: [realtimeConnections.arn],
    },
  ],
});
