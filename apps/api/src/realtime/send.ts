/**
 * The one way to send a frame to a socket. `$default` uses it for pongs; the
 * fan-out publisher will use it for template changes.
 */
import {
  ApiGatewayManagementApiClient,
  PostToConnectionCommand,
} from "@aws-sdk/client-apigatewaymanagementapi";
import { deleteConnection } from "./connections";

/** Every frame the server sends. */
export type ServerFrame =
  | { type: "pong" }
  | { type: "error"; code: "unknown_frame" };

let client: ApiGatewayManagementApiClient | undefined;
function management(): ApiGatewayManagementApiClient {
  if (!client) {
    const endpoint = process.env.REALTIME_MANAGEMENT_ENDPOINT;
    if (!endpoint) {
      throw new Error("REALTIME_MANAGEMENT_ENDPOINT is required");
    }
    client = new ApiGatewayManagementApiClient({ endpoint });
  }
  return client;
}

/**
 * Post `frame` to a connection. A 410 (GoneException) means the socket is
 * closed: its item is deleted and the answer is "gone". Other errors throw.
 */
export async function sendToConnection(
  connectionId: string,
  frame: ServerFrame
): Promise<"sent" | "gone"> {
  try {
    await management().send(
      new PostToConnectionCommand({
        ConnectionId: connectionId,
        Data: new TextEncoder().encode(JSON.stringify(frame)),
      })
    );
    return "sent";
  } catch (error) {
    if (error instanceof Error && error.name === "GoneException") {
      await deleteConnection(connectionId);
      return "gone";
    }
    throw error;
  }
}
