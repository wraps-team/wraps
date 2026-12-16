/**
 * WebSocket `$disconnect`: delete the connection item. A missing item is
 * fine. API Gateway delivers this on a best-effort basis, so readers also
 * treat an expired item as gone.
 */

import "../lib/sentry";

import { wrapHandler } from "@sentry/aws-serverless";
import { flushLogger } from "../lib/logger";
import {
  deleteConnection,
  logOutcome,
  type WebSocketEvent,
  type WebSocketResult,
} from "./connections";

export async function handleDisconnect(
  event: WebSocketEvent
): Promise<WebSocketResult> {
  const started = Date.now();
  const { routeKey, connectionId } = event.requestContext;
  try {
    await deleteConnection(connectionId);
    logOutcome({ routeKey, connectionId, outcome: "deleted", started });
    return { statusCode: 200 };
  } catch (error) {
    logOutcome({ routeKey, connectionId, outcome: "error", started });
    throw error;
  } finally {
    await flushLogger();
  }
}

export const handler = wrapHandler(handleDisconnect);
