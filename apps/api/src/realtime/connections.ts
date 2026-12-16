/**
 * The realtime connections table (infra/tables.ts `RealtimeConnections`):
 * item keys, lifetimes, and the shared DynamoDB client.
 *
 * These modules run in the WebSocket route Lambdas, which have no
 * DATABASE_URL: never import `@wraps/db`, `../middleware/` or a
 * `../lib/require-*` module from here (scripts/__tests__ pins it).
 */
import {
  type AttributeValue,
  DeleteItemCommand,
  DynamoDBClient,
  QueryCommand,
} from "@aws-sdk/client-dynamodb";
import { log } from "../lib/logger";

/** A connection item lives 15 minutes past its last ping (idle limit 10, plus slack). */
export const CONNECTION_TTL_SECONDS = 15 * 60;
/** API Gateway closes a socket after 2 h; a ping never extends past this. */
export const MAX_CONNECTION_SECONDS = 2 * 60 * 60 + 5 * 60;
/** A used ticket is remembered this long past its `exp`. */
export const USED_TICKET_GRACE_SECONDS = 60;

export const connectionKey = (connectionId: string) => ({
  pk: { S: `conn#${connectionId}` },
  sk: { S: "meta" },
});

export const usedTicketKey = (jti: string) => ({
  pk: { S: `ticket#${jti}` },
  sk: { S: "used" },
});

export type Connection = {
  connectionId: string;
  org: string;
  user: string;
  tpl: string;
  connectedAt: number;
  expiresAt: number;
};

/** The full connection item, with the byTemplate and byOrg index keys. */
export function connectionItem(c: Connection) {
  return {
    ...connectionKey(c.connectionId),
    org: { S: c.org },
    user: { S: c.user },
    tpl: { S: c.tpl },
    connectedAt: { N: String(c.connectedAt) },
    expiresAt: { N: String(c.expiresAt) },
    tplKey: { S: `${c.org}#${c.tpl}` },
    orgKey: { S: c.org },
  };
}

export function tableName(): string {
  const name = process.env.REALTIME_TABLE_NAME;
  if (!name) {
    throw new Error("REALTIME_TABLE_NAME is required");
  }
  return name;
}

export const nowSeconds = () => Math.floor(Date.now() / 1000);

let client: DynamoDBClient | undefined;
export function dynamo(): DynamoDBClient {
  client ??= new DynamoDBClient({});
  return client;
}

export function isConditionalCheckFailed(error: unknown): boolean {
  return (
    error instanceof Error && error.name === "ConditionalCheckFailedException"
  );
}

/** Delete a connection item. A missing item is fine. */
export async function deleteConnection(connectionId: string): Promise<void> {
  await dynamo().send(
    new DeleteItemCommand({
      TableName: tableName(),
      Key: connectionKey(connectionId),
    })
  );
}

/**
 * Live connections in an org, or of one user in it, from the byOrg index.
 * TTL deletion is lazy and $disconnect is best effort, so an item whose
 * `expiresAt` has passed counts as gone.
 */
export async function countLiveConnections(
  org: string,
  now: number,
  user?: string
): Promise<number> {
  let count = 0;
  let startKey: Record<string, AttributeValue> | undefined;
  do {
    const page = await dynamo().send(
      new QueryCommand({
        TableName: tableName(),
        IndexName: "byOrg",
        KeyConditionExpression: "orgKey = :org",
        FilterExpression:
          user === undefined
            ? "expiresAt > :now"
            : "expiresAt > :now AND #user = :user",
        // `user` is a DynamoDB reserved word.
        ...(user === undefined
          ? {}
          : { ExpressionAttributeNames: { "#user": "user" } }),
        ExpressionAttributeValues: {
          ":org": { S: org },
          ":now": { N: String(now) },
          ...(user === undefined ? {} : { ":user": { S: user } }),
        },
        Select: "COUNT",
        ExclusiveStartKey: startKey,
      })
    );
    count += page.Count ?? 0;
    startKey = page.LastEvaluatedKey;
  } while (startKey);
  return count;
}

/**
 * One log line per handled frame or connect: the route, the connection, the
 * org when known, the outcome and the duration. Never the event, its query
 * string, its body or the ticket.
 */
export function logOutcome(fields: {
  routeKey: string;
  connectionId: string;
  org?: string;
  outcome: string;
  started: number;
}): void {
  const { started, ...rest } = fields;
  log.info("realtime", { ...rest, durationMs: Date.now() - started });
}

/** The event fields the realtime handlers read. */
export type WebSocketEvent = {
  requestContext: { routeKey: string; connectionId: string };
  queryStringParameters?: Record<string, string | undefined> | null;
  body?: string | null;
  isBase64Encoded?: boolean;
};

export type WebSocketResult = { statusCode: number };
