/**
 * WebSocket `$default`: every client frame. The only one it accepts is
 * `{"type":"ping"}`, which extends the connection's expiry and is answered
 * with `{"type":"pong"}`. Anything else gets
 * `{"type":"error","code":"unknown_frame"}`; a message over 4 KB is dropped
 * unanswered. Clients ping every 5 minutes (API Gateway idles a socket out at
 * 10).
 */

import "../lib/sentry";

import { GetItemCommand, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { wrapHandler } from "@sentry/aws-serverless";
import { flushLogger } from "../lib/logger";
import {
  CONNECTION_TTL_SECONDS,
  connectionKey,
  dynamo,
  isConditionalCheckFailed,
  logOutcome,
  MAX_CONNECTION_SECONDS,
  nowSeconds,
  tableName,
  type WebSocketEvent,
  type WebSocketResult,
} from "./connections";
import { sendToConnection } from "./send";

const MAX_FRAME_BYTES = 4096;

type ClientFrame =
  | { kind: "ping" }
  | { kind: "unknown" }
  | { kind: "oversized" };

function readFrame(event: WebSocketEvent): ClientFrame {
  const body = event.body ?? "";
  if (Buffer.byteLength(body, "utf8") > MAX_FRAME_BYTES) {
    return { kind: "oversized" };
  }
  if (event.isBase64Encoded) {
    return { kind: "unknown" };
  }
  try {
    const parsed: unknown = JSON.parse(body);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as { type?: unknown }).type === "ping"
    ) {
      return { kind: "ping" };
    }
  } catch {
    // Not JSON: an unknown frame.
  }
  return { kind: "unknown" };
}

/**
 * Extend the connection's expiry to 15 minutes from now, never past
 * `connectedAt` + 2 h 5 min. Conditioned on the item existing, so a ping
 * racing `$disconnect` never recreates a partial item. Returns false when
 * the connection is gone.
 */
async function extend(connectionId: string, now: number): Promise<boolean> {
  const table = tableName();
  const current = await dynamo().send(
    new GetItemCommand({
      TableName: table,
      Key: connectionKey(connectionId),
      ProjectionExpression: "connectedAt",
      ConsistentRead: true,
    })
  );
  const connectedAt = Number(current.Item?.connectedAt?.N);
  if (!(current.Item && Number.isFinite(connectedAt))) {
    return false;
  }
  const expiresAt = Math.min(
    now + CONNECTION_TTL_SECONDS,
    connectedAt + MAX_CONNECTION_SECONDS
  );
  try {
    await dynamo().send(
      new UpdateItemCommand({
        TableName: table,
        Key: connectionKey(connectionId),
        UpdateExpression: "SET expiresAt = :e",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeValues: { ":e": { N: String(expiresAt) } },
      })
    );
  } catch (error) {
    if (isConditionalCheckFailed(error)) {
      return false;
    }
    throw error;
  }
  return true;
}

export async function handleDefault(
  event: WebSocketEvent
): Promise<WebSocketResult> {
  const started = Date.now();
  const { routeKey, connectionId } = event.requestContext;
  const done = (outcome: string): WebSocketResult => {
    logOutcome({ routeKey, connectionId, outcome, started });
    return { statusCode: 200 };
  };
  try {
    const frame = readFrame(event);
    if (frame.kind === "oversized") {
      return done("oversized");
    }
    if (frame.kind === "unknown") {
      const sent = await sendToConnection(connectionId, {
        type: "error",
        code: "unknown_frame",
      });
      return done(sent === "gone" ? "unknown_frame_gone" : "unknown_frame");
    }
    if (!(await extend(connectionId, nowSeconds()))) {
      return done("ping_gone");
    }
    const sent = await sendToConnection(connectionId, { type: "pong" });
    return done(sent === "gone" ? "pong_gone" : "pong");
  } catch (error) {
    logOutcome({ routeKey, connectionId, outcome: "error", started });
    throw error;
  } finally {
    await flushLogger();
  }
}

export const handler = wrapHandler(handleDefault);
