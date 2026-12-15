/**
 * WebSocket `$connect`: verify the ticket from `?ticket=`, spend it, check
 * the per-org and per-user caps, then record the connection.
 *
 * The ticket was minted by POST /v1/realtime/tickets after the rollout,
 * permission and template gates, at most 60 s earlier; this handler trusts
 * it for all three and doesn't re-check them.
 *
 * Fails closed. A refusal is returned as `{ statusCode }` (401 or 429), never
 * thrown. Any DynamoDB error other than the replay's conditional check throws,
 * which rejects the connect and counts on the errors alarm.
 *
 * The browser can't see the handshake status, so a client treats every
 * failed connect the same way: keep polling, and retry with backoff and a
 * fresh ticket (a 429 has already spent its ticket).
 */

import "../lib/sentry";

import { PutItemCommand } from "@aws-sdk/client-dynamodb";
import { wrapHandler } from "@sentry/aws-serverless";
import { flushLogger, log } from "../lib/logger";
import {
  CONNECTION_TTL_SECONDS,
  connectionItem,
  countLiveConnections,
  dynamo,
  isConditionalCheckFailed,
  logOutcome,
  nowSeconds,
  tableName,
  USED_TICKET_GRACE_SECONDS,
  usedTicketKey,
  type WebSocketEvent,
  type WebSocketResult,
} from "./connections";
import { ticketSecret, verifyTicket } from "./ticket";

const DEFAULT_MAX_PER_ORG = 200;
const DEFAULT_MAX_PER_USER = 20;

function limit(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export async function handleConnect(
  event: WebSocketEvent
): Promise<WebSocketResult> {
  const started = Date.now();
  const { routeKey, connectionId } = event.requestContext;
  let org: string | undefined;
  const done = (outcome: string, statusCode: number): WebSocketResult => {
    logOutcome({ routeKey, connectionId, org, outcome, started });
    return { statusCode };
  };

  try {
    const secret = ticketSecret(process.env.REALTIME_TICKET_SECRET);
    if (!secret) {
      log.error(
        "realtime: REALTIME_TICKET_SECRET is unset or too short",
        undefined,
        { routeKey, connectionId }
      );
      return done("secret_unset", 401);
    }
    const token = event.queryStringParameters?.ticket;
    if (!token) {
      return done("no_ticket", 401);
    }
    const now = nowSeconds();
    const verified = await verifyTicket(token, secret, now);
    if (!verified.ok) {
      return done(`ticket_${verified.reason}`, 401);
    }
    const { user, tpl, jti } = verified.claims;
    org = verified.claims.org;
    const table = tableName();

    // Spend the ticket: a second connect with it finds the item and fails.
    try {
      await dynamo().send(
        new PutItemCommand({
          TableName: table,
          Item: {
            ...usedTicketKey(jti),
            expiresAt: { N: String(verified.exp + USED_TICKET_GRACE_SECONDS) },
          },
          ConditionExpression: "attribute_not_exists(pk)",
        })
      );
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        return done("ticket_replayed", 401);
      }
      throw error;
    }

    // Count, then put: simultaneous connects can each pass the count, so
    // either cap can be overshot by the number of connects racing. Accepted.
    const maxOrg = limit(
      process.env.REALTIME_MAX_CONNECTIONS_PER_ORG,
      DEFAULT_MAX_PER_ORG
    );
    if ((await countLiveConnections(org, now)) >= maxOrg) {
      return done("org_cap", 429);
    }
    const maxUser = limit(
      process.env.REALTIME_MAX_CONNECTIONS_PER_USER,
      DEFAULT_MAX_PER_USER
    );
    if ((await countLiveConnections(org, now, user)) >= maxUser) {
      return done("user_cap", 429);
    }

    await dynamo().send(
      new PutItemCommand({
        TableName: table,
        Item: connectionItem({
          connectionId,
          org,
          user,
          tpl,
          connectedAt: now,
          expiresAt: now + CONNECTION_TTL_SECONDS,
        }),
      })
    );
    return done("connected", 200);
  } catch (error) {
    logOutcome({
      routeKey,
      connectionId,
      org,
      outcome: "error",
      started,
    });
    throw error;
  } finally {
    await flushLogger();
  }
}

export const handler = wrapHandler(handleConnect);
