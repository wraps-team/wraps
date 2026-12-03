/**
 * Hosted MCP and the rate limiters: each MCP POST counts once against the
 * org's plan limit, a tool call into a limited route group counts again, and
 * an inner call to a public IP-limited route is keyed by the outer caller's
 * `x-source-ip`.
 *
 * DynamoDB is mocked, so each counter increment is an `UpdateItemCommand` we
 * can read; the counters always answer 1, so nothing here is ever limited.
 * `isSelfHosted` is pinned false so the org limiter runs; the rest of the
 * license module stays real because `authenticate` needs `validateLicenseKey`.
 *
 * Real Neon test branch for the org and its key; fixtures are `${PREFIX}-…`.
 */

import { createHash, randomBytes } from "node:crypto";
import { apiKey, db } from "@wraps/db";
import { inArray } from "drizzle-orm";
import { Elysia } from "elysia";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const { mockDynamoSend, mockIsSelfHosted } = vi.hoisted(() => ({
  mockDynamoSend: vi.fn(),
  mockIsSelfHosted: vi.fn(),
}));

vi.mock("../(ee)/lib/license", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../(ee)/lib/license")>()),
  isSelfHosted: mockIsSelfHosted,
}));

vi.mock("@aws-sdk/client-dynamodb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@aws-sdk/client-dynamodb")>()),
  DynamoDBClient: class {
    send = mockDynamoSend;
  },
  UpdateItemCommand: class {
    constructor(public input: unknown) {}
  },
}));

import {
  type BaseOrgIds,
  cleanupBaseOrg,
  seedBaseOrg,
} from "../(ee)/__tests__/fixtures/real-db";
import { errorContract } from "../middleware/error-contract";
import { contactsRoutes } from "../routes/contacts";
import { createMcpRoutes } from "../routes/mcp";
import { templatesRoutes } from "../routes/templates";
import { toolsRoutes } from "../routes/tools";
import { topicsRoutes } from "../routes/topics";
import { FULL_ACCESS_PERMISSIONS } from "../services/api-keys";

const PREFIX = `mcpl-${crypto.randomUUID().slice(0, 8)}`;

const testApp = new Elysia()
  .use(errorContract)
  .use(contactsRoutes)
  .use(topicsRoutes)
  .use(templatesRoutes)
  .use(toolsRoutes)
  .use(
    createMcpRoutes(
      (): ((req: Request) => Promise<Response>) => (req) => testApp.handle(req)
    )
  );

let ids: BaseOrgIds;
let key: string;

type CounterKey = { pk: { S: string }; sk: { S: string } };

/** The DynamoDB keys every counter increment so far wrote to. */
function incrementedKeys(): CounterKey[] {
  return mockDynamoSend.mock.calls
    .map(([command]) => (command as { input?: { Key?: CounterKey } }).input)
    .filter(
      (input): input is { Key: CounterKey } =>
        (input as { UpdateExpression?: string } | undefined)
          ?.UpdateExpression !== undefined && input?.Key !== undefined
    )
    .map((input) => input.Key);
}

/** Org plan-limit increments: one minute counter bump per limited request. */
function orgMinuteIncrements(): number {
  return incrementedKeys().filter(
    (k) => k.pk.S === `org:${ids.org}` && k.sk.S.startsWith("minute:")
  ).length;
}

/** Public IP-limit minute counter keys (`public-ip:<ip>:minute:<window>`). */
function publicMinuteKeys(): string[] {
  return incrementedKeys()
    .map((k) => k.pk.S)
    .filter((pk) => pk.startsWith("public-ip:") && pk.includes(":minute:"));
}

let rpcId = 0;

async function mcpPost(
  method: string,
  params: Record<string, unknown>,
  extraHeaders: Record<string, string> = {}
): Promise<{ result?: { isError?: boolean } }> {
  rpcId += 1;
  const res = await testApp.handle(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
        ...extraHeaders,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }),
    })
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { result?: { isError?: boolean } };
}

beforeAll(async () => {
  vi.stubEnv("WRAPS_LICENSE_KEY", "");
  const fixture = await seedBaseOrg(PREFIX);
  ids = fixture.ids;
  key = `wraps_live_${randomBytes(20).toString("hex")}`;
  await db.insert(apiKey).values({
    id: `${PREFIX}-key`,
    organizationId: ids.org,
    name: "rate limit",
    keyHash: createHash("sha256").update(key).digest("hex"),
    prefix: key.slice(0, 14),
    permissions: [...FULL_ACCESS_PERMISSIONS],
    createdBy: ids.user,
  });
});

beforeEach(() => {
  mockIsSelfHosted.mockReturnValue(false);
  mockDynamoSend.mockReset();
  mockDynamoSend.mockResolvedValue({ Attributes: { count: { N: "1" } } });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await db
    .delete(apiKey)
    .where(inArray(apiKey.organizationId, [ids.org, ids.otherOrg]));
  await cleanupBaseOrg(PREFIX);
});

describe("org plan limit", () => {
  it("counts an initialize POST once", async () => {
    await mcpPost("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "mcp-rate-limit-test", version: "0.0.0" },
    });
    expect(orgMinuteIncrements()).toBe(1);
  });

  it("counts tools/call list_contacts once: contacts has no limiter of its own", async () => {
    const body = await mcpPost("tools/call", {
      name: "list_contacts",
      arguments: {},
    });
    expect(body.result?.isError).toBeFalsy();
    expect(orgMinuteIncrements()).toBe(1);
  });

  it("counts tools/call list_templates twice: the outer POST and the templates limiter", async () => {
    await mcpPost("tools/call", { name: "list_templates", arguments: {} });
    expect(orgMinuteIncrements()).toBe(2);
  });
});

describe("public IP limit", () => {
  it("keys email_check's limiter by the outer x-source-ip", async () => {
    // "nodot" passes the length checks but fails the route's domain regex,
    // so the handler answers before any DNS or cache work.
    for (const ip of ["198.51.100.10", "198.51.100.20"]) {
      await mcpPost(
        "tools/call",
        { name: "email_check", arguments: { domain: "nodot" } },
        { "x-source-ip": ip }
      );
    }
    const keys = publicMinuteKeys();
    expect(keys).toHaveLength(2);
    expect(keys[0]?.startsWith("public-ip:198.51.100.10:minute:")).toBe(true);
    expect(keys[1]?.startsWith("public-ip:198.51.100.20:minute:")).toBe(true);
  });
});
