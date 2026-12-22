/**
 * The three WebSocket route handlers against an in-memory DynamoDB table and
 * a recording management API, both faked at the clients' `send` method.
 * Tickets are real (minted with the same secret the handler reads).
 */
import { ApiGatewayManagementApiClient } from "@aws-sdk/client-apigatewaymanagementapi";
import {
  type AttributeValue,
  ConditionalCheckFailedException,
  DynamoDBClient,
} from "@aws-sdk/client-dynamodb";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { log } from "../../lib/logger";
import { handleConnect } from "../connect";
import { handleDefault } from "../default";
import { handleDisconnect } from "../disconnect";
import { sendToConnection } from "../send";
import { mintTicket, ticketSecret } from "../ticket";

const SECRET = "k".repeat(40);
const NOW = 1_800_000_000;

type Item = Record<string, AttributeValue>;
const table = new Map<string, Item>();
const keyOf = (k: Item) => `${k.pk?.S}|${k.sk?.S}`;
/** Dynamo command names that throw this error on their next call. */
const failNext = new Map<string, Error>();
/** Items per Query page, to exercise LastEvaluatedKey. */
let queryPageSize = 1000;
/** Runs after a GetItem reads, before it answers: to stage a race. */
let afterGet: (() => Promise<unknown>) | null = null;
const dynamoCalls: string[] = [];

function conditionFailed() {
  return new ConditionalCheckFailedException({
    message: "The conditional request failed",
    $metadata: {},
  });
}

const dynamoSend = vi
  .spyOn(DynamoDBClient.prototype, "send")
  .mockImplementation((async (command: {
    constructor: { name: string };
    input: Record<string, unknown>;
  }) => {
    const name = command.constructor.name;
    dynamoCalls.push(name);
    const injected = failNext.get(name);
    if (injected) {
      failNext.delete(name);
      throw injected;
    }
    const input = command.input as {
      Item?: Item;
      Key?: Item;
      ConditionExpression?: string;
      ExpressionAttributeValues?: Item;
      ExclusiveStartKey?: Item;
      IndexName?: string;
      FilterExpression?: string;
      ExpressionAttributeNames?: Record<string, string>;
    };
    switch (name) {
      case "PutItemCommand": {
        const k = keyOf(input.Item as Item);
        if (
          input.ConditionExpression === "attribute_not_exists(pk)" &&
          table.has(k)
        ) {
          throw conditionFailed();
        }
        table.set(k, input.Item as Item);
        return {};
      }
      case "GetItemCommand": {
        const item = table.get(keyOf(input.Key as Item));
        const hook = afterGet;
        afterGet = null;
        await hook?.();
        return { Item: item };
      }
      case "UpdateItemCommand": {
        const k = keyOf(input.Key as Item);
        const current = table.get(k);
        if (!current && input.ConditionExpression === "attribute_exists(pk)") {
          throw conditionFailed();
        }
        table.set(k, {
          ...current,
          expiresAt: input.ExpressionAttributeValues?.[":e"] as AttributeValue,
        });
        return {};
      }
      case "DeleteItemCommand":
        table.delete(keyOf(input.Key as Item));
        return {};
      case "QueryCommand": {
        expect(input.IndexName).toBe("byOrg");
        const v = input.ExpressionAttributeValues as Item;
        const filter = input.FilterExpression ?? "";
        const inIndex = [...table.values()].filter(
          (i) => i.orgKey?.S === v[":org"]?.S
        );
        const start = Number(input.ExclusiveStartKey?.pk?.S ?? 0);
        const page = inIndex.slice(start, start + queryPageSize);
        const matched = page.filter(
          (i) =>
            (!filter.includes("expiresAt > :now") ||
              Number(i.expiresAt?.N) > Number(v[":now"]?.N)) &&
            (!filter.includes("#user = :user") ||
              (input.ExpressionAttributeNames?.["#user"] === "user" &&
                i.user?.S === v[":user"]?.S))
        );
        const next = start + queryPageSize;
        return {
          Count: matched.length,
          ...(next < inIndex.length
            ? { LastEvaluatedKey: { pk: { S: String(next) } } }
            : {}),
        };
      }
      default:
        throw new Error(`unexpected ${name}`);
    }
  }) as never);

const posted: { connectionId: string; frame: unknown }[] = [];
let postFails: Error | null = null;
const managementSend = vi
  .spyOn(ApiGatewayManagementApiClient.prototype, "send")
  .mockImplementation((async (command: {
    input: { ConnectionId: string; Data: Uint8Array };
  }) => {
    if (postFails) {
      throw postFails;
    }
    posted.push({
      connectionId: command.input.ConnectionId,
      frame: JSON.parse(new TextDecoder().decode(command.input.Data)),
    });
    return {};
  }) as never);

const logged: unknown[][] = [];
for (const level of ["info", "warn", "error"] as const) {
  vi.spyOn(log, level).mockImplementation((...args: unknown[]) => {
    logged.push(args);
  });
}

async function ticketFor(
  claims: { org?: string; user?: string; tpl?: string } = {},
  opts: { now?: number; secret?: string } = {}
) {
  const { ticket } = await mintTicket(
    { org: "org_1", user: "user_1", tpl: "tpl_1", ...claims },
    ticketSecret(opts.secret ?? SECRET) as Uint8Array,
    opts.now ?? NOW
  );
  return ticket;
}

const connectEvent = (connectionId: string, ticket?: string) => ({
  requestContext: { routeKey: "$connect", connectionId },
  queryStringParameters: ticket === undefined ? null : { ticket },
});

const frameEvent = (connectionId: string, body: string) => ({
  requestContext: { routeKey: "$default", connectionId },
  body,
  isBase64Encoded: false,
});

const connection = (id: string) => table.get(`conn#${id}|meta`);
const connectionCount = () =>
  [...table.keys()].filter((k) => k.startsWith("conn#")).length;

/** Seed a connection item as `$connect` would write it. */
function seedConnection(
  id: string,
  {
    org = "org_1",
    user = "user_1",
    tpl = "tpl_1",
    connectedAt = NOW,
    expiresAt = NOW + 900,
  } = {}
) {
  table.set(`conn#${id}|meta`, {
    pk: { S: `conn#${id}` },
    sk: { S: "meta" },
    org: { S: org },
    user: { S: user },
    tpl: { S: tpl },
    connectedAt: { N: String(connectedAt) },
    expiresAt: { N: String(expiresAt) },
    tplKey: { S: `${org}#${tpl}` },
    orgKey: { S: org },
  });
}

beforeEach(() => {
  table.clear();
  failNext.clear();
  dynamoCalls.length = 0;
  posted.length = 0;
  logged.length = 0;
  postFails = null;
  queryPageSize = 1000;
  afterGet = null;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW * 1000);
  vi.stubEnv("REALTIME_TICKET_SECRET", SECRET);
  vi.stubEnv("REALTIME_TABLE_NAME", "realtime-test");
  vi.stubEnv("REALTIME_MANAGEMENT_ENDPOINT", "https://example.test/$default");
  vi.stubEnv("REALTIME_MAX_CONNECTIONS_PER_ORG", "200");
  vi.stubEnv("REALTIME_MAX_CONNECTIONS_PER_USER", "20");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

afterAll(() => {
  dynamoSend.mockRestore();
  managementSend.mockRestore();
});

describe("$connect", () => {
  it("puts the connection with its index keys and expiresAt now + 15 min", async () => {
    const res = await handleConnect(connectEvent("c1", await ticketFor()));
    expect(res).toEqual({ statusCode: 200 });
    expect(connection("c1")).toEqual({
      pk: { S: "conn#c1" },
      sk: { S: "meta" },
      org: { S: "org_1" },
      user: { S: "user_1" },
      tpl: { S: "tpl_1" },
      connectedAt: { N: String(NOW) },
      expiresAt: { N: String(NOW + 900) },
      tplKey: { S: "org_1#tpl_1" },
      orgKey: { S: "org_1" },
    });
    // The used ticket: outside both indexes, kept 60 s past the ticket's exp.
    const used = [...table.entries()].find(([k]) => k.startsWith("ticket#"));
    expect(used?.[0]).toMatch(/^ticket#[A-Za-z0-9_-]{22}\|used$/);
    expect(used?.[1]).toEqual({
      pk: expect.anything(),
      sk: { S: "used" },
      expiresAt: { N: String(NOW + 60 + 60) },
    });
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["malformed", "not-a-jwt"],
  ])("returns 401 for a %s ticket and puts nothing", async (_name, ticket) => {
    const res = await handleConnect(connectEvent("c1", ticket));
    expect(res).toEqual({ statusCode: 401 });
    expect(table.size).toBe(0);
  });

  it("returns 401 for a ticket signed with another key", async () => {
    const res = await handleConnect(
      connectEvent("c1", await ticketFor({}, { secret: "z".repeat(40) }))
    );
    expect(res).toEqual({ statusCode: 401 });
    expect(table.size).toBe(0);
  });

  it("returns 401 for an expired ticket", async () => {
    const res = await handleConnect(
      connectEvent("c1", await ticketFor({}, { now: NOW - 120 }))
    );
    expect(res).toEqual({ statusCode: 401 });
    expect(table.size).toBe(0);
  });

  it("returns 401 for a replayed ticket and puts no second connection", async () => {
    const ticket = await ticketFor();
    expect(await handleConnect(connectEvent("c1", ticket))).toEqual({
      statusCode: 200,
    });
    expect(await handleConnect(connectEvent("c2", ticket))).toEqual({
      statusCode: 401,
    });
    expect(connection("c2")).toBeUndefined();
    expect(connectionCount()).toBe(1);
  });

  it("returns 401 with an error log when the secret is unset or under 32 characters", async () => {
    const ticket = await ticketFor();
    for (const value of ["", "s".repeat(31)]) {
      vi.stubEnv("REALTIME_TICKET_SECRET", value);
      logged.length = 0;
      expect(await handleConnect(connectEvent("c1", ticket))).toEqual({
        statusCode: 401,
      });
      expect(
        logged.some((args) =>
          String(args[0]).includes("REALTIME_TICKET_SECRET")
        )
      ).toBe(true);
    }
    expect(table.size).toBe(0);
  });

  it("throws on a DynamoDB error other than the conditional check, and puts no connection", async () => {
    failNext.set(
      "PutItemCommand",
      Object.assign(new Error("throttled"), {
        name: "ProvisionedThroughputExceededException",
      })
    );
    await expect(
      handleConnect(connectEvent("c1", await ticketFor()))
    ).rejects.toThrow("throttled");
    expect(connectionCount()).toBe(0);
  });

  it("throws when the cap query fails, and puts no connection", async () => {
    failNext.set("QueryCommand", new Error("query down"));
    await expect(
      handleConnect(connectEvent("c1", await ticketFor()))
    ).rejects.toThrow("query down");
    expect(connectionCount()).toBe(0);
  });

  it("returns 429 when the org is at its cap, and puts no connection", async () => {
    vi.stubEnv("REALTIME_MAX_CONNECTIONS_PER_ORG", "3");
    for (const [i, user] of ["a", "b", "c"].entries()) {
      seedConnection(`old${i}`, { user });
    }
    const res = await handleConnect(connectEvent("c1", await ticketFor()));
    expect(res).toEqual({ statusCode: 429 });
    expect(connection("c1")).toBeUndefined();
  });

  it("returns 429 when the user is at its cap with the org under it", async () => {
    vi.stubEnv("REALTIME_MAX_CONNECTIONS_PER_USER", "2");
    seedConnection("u1", { user: "user_1" });
    seedConnection("u2", { user: "user_1" });
    seedConnection("o1", { user: "someone_else" });
    const res = await handleConnect(connectEvent("c1", await ticketFor()));
    expect(res).toEqual({ statusCode: 429 });
    expect(connection("c1")).toBeUndefined();
    // Another user in the same org still connects.
    const other = await handleConnect(
      connectEvent("c2", await ticketFor({ user: "user_2" }))
    );
    expect(other).toEqual({ statusCode: 200 });
  });

  it("counts the caps across query pages (LastEvaluatedKey)", async () => {
    queryPageSize = 2;
    vi.stubEnv("REALTIME_MAX_CONNECTIONS_PER_ORG", "5");
    for (let i = 0; i < 5; i += 1) {
      seedConnection(`old${i}`, { user: `u${i}` });
    }
    const res = await handleConnect(connectEvent("c1", await ticketFor()));
    expect(res).toEqual({ statusCode: 429 });
    expect(dynamoCalls.filter((c) => c === "QueryCommand").length).toBe(3);
  });

  it("ignores connections whose expiresAt has passed", async () => {
    vi.stubEnv("REALTIME_MAX_CONNECTIONS_PER_ORG", "2");
    vi.stubEnv("REALTIME_MAX_CONNECTIONS_PER_USER", "1");
    seedConnection("stale1", { expiresAt: NOW });
    seedConnection("stale2", { expiresAt: NOW - 600 });
    const res = await handleConnect(connectEvent("c1", await ticketFor()));
    expect(res).toEqual({ statusCode: 200 });
  });

  it("counts another org's connections against neither cap", async () => {
    vi.stubEnv("REALTIME_MAX_CONNECTIONS_PER_ORG", "1");
    seedConnection("theirs", { org: "org_2" });
    expect(await handleConnect(connectEvent("c1", await ticketFor()))).toEqual({
      statusCode: 200,
    });
  });

  it("logs the outcome without the ticket or the event", async () => {
    const ticket = await ticketFor({}, { secret: "z".repeat(40) });
    await handleConnect(connectEvent("c1", ticket));
    expect(logged).toHaveLength(1);
    const line = JSON.stringify(logged);
    expect(line).not.toContain(ticket);
    expect(line).not.toContain(ticket.split(".")[1]);
    expect(line).not.toContain("queryStringParameters");
    expect(logged[0]?.[1]).toEqual({
      routeKey: "$connect",
      connectionId: "c1",
      org: undefined,
      outcome: "ticket_invalid",
      durationMs: expect.any(Number),
    });
  });
});

describe("$disconnect", () => {
  it("deletes the connection item", async () => {
    seedConnection("c1");
    const res = await handleDisconnect({
      requestContext: { routeKey: "$disconnect", connectionId: "c1" },
    });
    expect(res).toEqual({ statusCode: 200 });
    expect(connection("c1")).toBeUndefined();
  });

  it("is fine when the item is already gone", async () => {
    const res = await handleDisconnect({
      requestContext: { routeKey: "$disconnect", connectionId: "nope" },
    });
    expect(res).toEqual({ statusCode: 200 });
  });
});

describe("$default", () => {
  it("answers a ping with a pong and extends expiresAt to now + 15 min", async () => {
    seedConnection("c1", { connectedAt: NOW - 600, expiresAt: NOW + 300 });
    const res = await handleDefault(frameEvent("c1", '{"type":"ping"}'));
    expect(res).toEqual({ statusCode: 200 });
    expect(posted).toEqual([{ connectionId: "c1", frame: { type: "pong" } }]);
    expect(connection("c1")?.expiresAt).toEqual({ N: String(NOW + 900) });
  });

  it("never extends past connectedAt + 2 h 5 min", async () => {
    const connectedAt = NOW - 2 * 3600;
    seedConnection("c1", { connectedAt, expiresAt: NOW + 60 });
    await handleDefault(frameEvent("c1", '{"type":"ping"}'));
    expect(connection("c1")?.expiresAt).toEqual({
      N: String(connectedAt + 2 * 3600 + 300),
    });
    expect(posted).toEqual([{ connectionId: "c1", frame: { type: "pong" } }]);
  });

  it("creates nothing for a ping after the item is deleted", async () => {
    const res = await handleDefault(frameEvent("gone", '{"type":"ping"}'));
    expect(res).toEqual({ statusCode: 200 });
    expect(table.size).toBe(0);
    expect(dynamoCalls).not.toContain("UpdateItemCommand");
    expect(dynamoCalls).not.toContain("PutItemCommand");
  });

  it("creates nothing when $disconnect deletes the item between the read and the update", async () => {
    seedConnection("c1");
    afterGet = () =>
      handleDisconnect({
        requestContext: { routeKey: "$disconnect", connectionId: "c1" },
      });
    const res = await handleDefault(frameEvent("c1", '{"type":"ping"}'));
    expect(res).toEqual({ statusCode: 200 });
    expect(dynamoCalls).toContain("UpdateItemCommand");
    expect(table.size).toBe(0);
    expect(posted).toEqual([]);
  });

  it.each([
    ["an unknown type", '{"type":"subscribe"}'],
    ["not JSON", "hello"],
    ["an array", "[]"],
    ["empty", ""],
  ])("answers %s with an unknown_frame error", async (_name, body) => {
    seedConnection("c1");
    await handleDefault(frameEvent("c1", body));
    expect(posted).toEqual([
      { connectionId: "c1", frame: { type: "error", code: "unknown_frame" } },
    ]);
    expect(connection("c1")?.expiresAt).toEqual({ N: String(NOW + 900) });
  });

  it("drops a message over 4 KB unanswered", async () => {
    seedConnection("c1");
    const body = JSON.stringify({ type: "ping", pad: "x".repeat(4096) });
    const res = await handleDefault(frameEvent("c1", body));
    expect(res).toEqual({ statusCode: 200 });
    expect(posted).toEqual([]);
    expect(dynamoCalls).toEqual([]);
  });
});

describe("sendToConnection", () => {
  it("deletes the connection item and answers gone on a 410", async () => {
    seedConnection("c1");
    postFails = Object.assign(new Error("gone"), {
      name: "GoneException",
      $metadata: { httpStatusCode: 410 },
    });
    expect(await sendToConnection("c1", { type: "pong" })).toBe("gone");
    expect(connection("c1")).toBeUndefined();
  });

  it("throws other errors and keeps the item", async () => {
    seedConnection("c1");
    postFails = Object.assign(new Error("boom"), {
      name: "InternalServerError",
    });
    await expect(sendToConnection("c1", { type: "pong" })).rejects.toThrow(
      "boom"
    );
    expect(connection("c1")).toBeDefined();
  });

  it("answers sent and posts the frame as JSON", async () => {
    expect(await sendToConnection("c1", { type: "pong" })).toBe("sent");
    expect(posted).toEqual([{ connectionId: "c1", frame: { type: "pong" } }]);
  });
});
