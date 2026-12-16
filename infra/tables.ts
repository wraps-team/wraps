/**
 * DynamoDB Tables for Wraps Platform
 *
 * Rate Limit Table:
 * - Used for minute-level rate limiting (TTL-based cleanup)
 * - Faster than PostgreSQL for high-frequency atomic increments
 * - Cost-effective with on-demand billing
 */

// Rate limit table for API request throttling
// Uses DynamoDB for fast atomic counters with TTL cleanup
export const rateLimitTable = new sst.aws.Dynamo("RateLimitTable", {
  fields: {
    pk: "string", // org:{organizationId}
    sk: "string", // minute:{YYYY-MM-DD-HH-MM} or daily:{YYYY-MM-DD}
  },
  primaryIndex: {
    hashKey: "pk",
    rangeKey: "sk",
  },
  ttl: "expiresAt",
  transform: {
    table: {
      billingMode: "PAY_PER_REQUEST",
      tags: {
        ManagedBy: "sst",
        Service: "wraps-api",
      },
    },
  },
});

// Realtime WebSocket connections (infra/realtime.ts). One table, two item kinds:
// - connection: pk `conn#<connectionId>`, sk `meta`, with org, user, tpl,
//   connectedAt, and the index keys tplKey (`<org>#<tpl>`) and orgKey (`<org>`);
// - used ticket: pk `ticket#<jti>`, sk `used`, which makes each connect ticket
//   single use. It has no index keys, so it stays out of both indexes.
// TTL deletion is lazy: every reader treats `expiresAt <= now` as gone.
export const realtimeConnections = new sst.aws.Dynamo("RealtimeConnections", {
  fields: {
    pk: "string",
    sk: "string",
    tplKey: "string",
    orgKey: "string",
  },
  primaryIndex: {
    hashKey: "pk",
    rangeKey: "sk",
  },
  globalIndexes: {
    // Fan-out to every socket open on one template.
    byTemplate: { hashKey: "tplKey", projection: ["user", "expiresAt"] },
    // The per-org and per-user connection caps.
    byOrg: { hashKey: "orgKey", projection: ["user", "expiresAt"] },
  },
  ttl: "expiresAt",
  transform: {
    table: {
      billingMode: "PAY_PER_REQUEST",
      tags: {
        ManagedBy: "sst",
        Service: "wraps-api",
      },
    },
  },
});
