/**
 * Hosted MCP (`POST /mcp`) through the real auth middleware and real routes.
 *
 * No auth is injected: a `wraps_` bearer key is hashed and looked up, and each
 * tool call re-enters the composed app through `testApp.handle`, so the inner
 * route runs `authenticate`, `requirePermission` and org scoping as a direct
 * API call does. `WRAPS_LICENSE_KEY` is stubbed empty and org A is on `pro`,
 * so the topics plan gate passes and a 403 here comes from the key's scopes;
 * the getter records each inner response so the tests can show which.
 * DynamoDB is stubbed: the org rate limiter runs but never reaches AWS.
 *
 * Real Neon test branch (no `@wraps/db` mocks); fixtures are `${PREFIX}-…`.
 */

import { createHash, randomBytes } from "node:crypto";
import { resetRolloutCacheForTests } from "@wraps/auth/rollout";
import {
  apiKey,
  auditLog,
  db,
  session,
  subscription,
  template,
  topic,
} from "@wraps/db";
import { eq, inArray } from "drizzle-orm";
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

vi.mock("@aws-sdk/client-dynamodb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@aws-sdk/client-dynamodb")>()),
  DynamoDBClient: class {
    send = vi.fn(async () => ({ Attributes: { count: { N: "1" } } }));
  },
}));

const { mockCapture } = vi.hoisted(() => ({ mockCapture: vi.fn() }));

vi.mock("../lib/posthog", () => ({
  getPostHogClient: vi.fn(() => ({
    capture: mockCapture,
    groupIdentify: vi.fn(),
    captureException: vi.fn(),
  })),
}));

import { TEMPLATE_EDITOR_TOOLS } from "@wraps.dev/mcp/api-tools";
import {
  type BaseOrgIds,
  cleanupBaseOrg,
  seedBaseOrg,
} from "../(ee)/__tests__/fixtures/real-db";
import { createAuthenticatedRoutes } from "../middleware/auth";
import { errorContract } from "../middleware/error-contract";
import { contactsRoutes } from "../routes/contacts";
import { createMcpRoutes } from "../routes/mcp";
import { templatesRoutes } from "../routes/templates";
import { topicsRoutes } from "../routes/topics";
import {
  FULL_ACCESS_PERMISSIONS,
  READ_ONLY_PERMISSIONS,
} from "../services/api-keys";

const PREFIX = `mcpr-${crypto.randomUUID().slice(0, 8)}`;
const SESSION_ID = `${PREFIX}-sess`;
const SESSION_TOKEN = `${PREFIX}-${randomBytes(16).toString("hex")}`;
const BOGUS_KEY = `wraps_live_${randomBytes(20).toString("hex")}`;
const API_KEY_REQUIRED = "The hosted MCP takes a wraps_ API key as Bearer.";
const PERMISSION_DENIED = "You don't have permission to perform this action";

type InnerCall = {
  method: string;
  path: string;
  headers: Headers;
  status: number;
  body: string;
};

/** Every in-process call a tool made, with the inner route's answer. */
const innerCalls: InnerCall[] = [];

const testApp = new Elysia()
  .use(errorContract)
  .use(contactsRoutes)
  .use(topicsRoutes)
  .use(templatesRoutes)
  .use(
    createMcpRoutes(
      (): ((req: Request) => Promise<Response>) => async (req) => {
        const res = await testApp.handle(req);
        innerCalls.push({
          method: req.method,
          path: new URL(req.url).pathname,
          headers: req.headers,
          status: res.status,
          body: await res.clone().text(),
        });
        return res;
      }
    )
  )
  // A group mounted after /mcp: if anything in createMcpRoutes leaked an
  // `auth` onto later groups, a bogus key would get through here.
  .use(createAuthenticatedRoutes("/canary").get("/", () => ({ ok: true })));

let ids: BaseOrgIds;
let orgAContactEmail: string;
let orgBContactEmail: string;
const keys: Record<string, string> = {};

async function insertKey(name: string, permissions: string[]): Promise<string> {
  const secret = `wraps_live_${randomBytes(20).toString("hex")}`;
  await db.insert(apiKey).values({
    id: `${PREFIX}-key-${name}`,
    organizationId: ids.org,
    name,
    keyHash: createHash("sha256").update(secret).digest("hex"),
    prefix: secret.slice(0, 14),
    permissions,
    createdBy: ids.user,
  });
  return secret;
}

let rpcId = 0;

/** One stateless MCP POST, as a remote client sends it. */
function mcpPost(
  token: string | null,
  message: Record<string, unknown>,
  extraHeaders: Record<string, string> = {}
): Promise<Response> {
  return testApp.handle(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        ...extraHeaders,
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    })
  );
}

type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};

async function rpc<T>(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {}
): Promise<T> {
  rpcId += 1;
  const res = await mcpPost(token, { id: rpcId, method, params }, extraHeaders);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result?: T; error?: unknown };
  expect(body.error).toBeUndefined();
  return body.result as T;
}

function callTool(
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  extraHeaders: Record<string, string> = {}
): Promise<ToolResult> {
  return rpc<ToolResult>(
    token,
    "tools/call",
    { name, arguments: args },
    extraHeaders
  );
}

async function topicRows() {
  return db
    .select({ id: topic.id, organizationId: topic.organizationId })
    .from(topic)
    .where(inArray(topic.organizationId, [ids.org, ids.otherOrg]));
}

beforeAll(async () => {
  vi.stubEnv("WRAPS_LICENSE_KEY", "");
  const fixture = await seedBaseOrg(PREFIX);
  ids = fixture.ids;
  // Topics need Pro: put org A on it so the plan gate is not what denies.
  await db
    .update(subscription)
    .set({ plan: "pro" })
    .where(eq(subscription.id, ids.subscription));
  orgAContactEmail = `${PREFIX}-c1@example.com`;
  orgBContactEmail = `${PREFIX}-c2@example.com`;

  keys.readonly = await insertKey("readonly", [...READ_ONLY_PERMISSIONS]);
  keys.write = await insertKey("write", [...FULL_ACCESS_PERMISSIONS]);

  const now = new Date();
  await db.insert(session).values({
    id: SESSION_ID,
    token: SESSION_TOKEN,
    userId: ids.user,
    activeOrganizationId: ids.org,
    expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
    createdAt: now,
    updatedAt: now,
  });
});

beforeEach(() => {
  innerCalls.length = 0;
  mockCapture.mockClear();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  const orgIds = [ids.org, ids.otherOrg];
  await db.delete(topic).where(inArray(topic.organizationId, orgIds));
  await db.delete(template).where(inArray(template.organizationId, orgIds));
  await db.delete(auditLog).where(inArray(auditLog.organizationId, orgIds));
  await db.delete(apiKey).where(inArray(apiKey.organizationId, orgIds));
  await db.delete(session).where(eq(session.id, SESSION_ID));
  await cleanupBaseOrg(PREFIX);
});

describe("POST /mcp auth", () => {
  it("answers 401 with no tool list when there is no Authorization header", async () => {
    const res = await mcpPost(null, { id: 1, method: "tools/list" });
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain("tools");
  });

  it("answers 401 with no tool list for a bogus wraps_ key", async () => {
    const res = await mcpPost(BOGUS_KEY, { id: 1, method: "tools/list" });
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain("tools");
  });

  it("refuses a valid session token with the API-key message", async () => {
    const res = await mcpPost(
      SESSION_TOKEN,
      { id: 1, method: "tools/list" },
      { "x-organization-id": ids.org }
    );
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe(API_KEY_REQUIRED);
  });
});

describe("POST /mcp protocol (read-only key)", () => {
  it("rejects a JSON-RPC batch with 400 before any inner call", async () => {
    const res = await testApp.handle(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          authorization: `Bearer ${keys.readonly}`,
        },
        body: JSON.stringify([
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "list_contacts", arguments: {} },
          },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "list_contacts", arguments: {} },
          },
        ]),
      })
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      jsonrpc: "2.0",
      error: { code: -32_600, message: "Batch requests are not supported." },
      id: null,
    });
    expect(innerCalls).toEqual([]);
  });

  it("answers initialize alone with server info", async () => {
    const result = await rpc<{
      serverInfo: { name: string };
      protocolVersion: string;
    }>(keys.readonly, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "mcp-route-test", version: "0.0.0" },
    });
    expect(result.serverInfo.name).toEqual(expect.any(String));
    expect(result.serverInfo.name.length).toBeGreaterThan(0);
    expect(result.protocolVersion).toEqual(expect.any(String));
  });

  it("lists the hosted tools on a bare tools/list, without send tools or the agent tools that add capability", async () => {
    const result = await rpc<{ tools: { name: string }[] }>(
      keys.readonly,
      "tools/list"
    );
    const names = result.tools.map((t) => t.name);
    expect(names).toContain("get_template");
    expect(names).toContain("list_contacts");
    expect(names).not.toContain("send_email");
    // Agent tools that only take capability away are served; the ones that
    // approve a held send or loosen a policy are not. The read-only key still
    // sees the write tools: scopes are enforced on call, not on listing.
    for (const served of [
      "kill_agent",
      "reject_agent_approval",
      "get_broadcast_content",
      "list_email_logs",
      "list_aws_accounts",
      "delete_contacts",
    ]) {
      expect(names).toContain(served);
    }
    for (const withheld of [
      "approve_agent_approval",
      "create_agent",
      "set_agent_policy",
    ]) {
      expect(names).not.toContain(withheld);
    }
  });

  it("answers a notification-only POST with 202", async () => {
    const res = await mcpPost(keys.readonly, {
      method: "notifications/initialized",
    });
    expect(res.status).toBe(202);
  });

  it("answers 406 when Accept lacks text/event-stream", async () => {
    const res = await mcpPost(
      keys.readonly,
      { id: 1, method: "tools/list" },
      { accept: "application/json" }
    );
    expect(res.status).toBe(406);
  });
});

describe("POST /mcp template editor tools (write key)", () => {
  const EDITOR_TOOLS = [
    "apply_template_ops",
    "get_library_file",
    "get_template_tree",
    "list_library_files",
    "put_library_file",
    "render_template",
  ];

  it.each([
    ["an org outside the template-editor rollout", "org-someone-else", false],
    ["an org with an empty allowlist", "", false],
    ["an allowlisted org", "ORG", true],
  ])("lists the editor tools for %s: %s", async (_label, allow, listed) => {
    vi.stubEnv(
      "WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS",
      allow === "ORG" ? ids.org : allow
    );
    resetRolloutCacheForTests();
    try {
      const result = await rpc<{ tools: { name: string }[] }>(
        keys.write,
        "tools/list"
      );
      const names = result.tools.map((t) => t.name);
      for (const tool of [...EDITOR_TOOLS, ...TEMPLATE_EDITOR_TOOLS]) {
        expect(names.includes(tool)).toBe(listed);
      }
      expect(names).toContain("get_template");
    } finally {
      vi.stubEnv("WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS", "");
      resetRolloutCacheForTests();
    }
  });
});

describe("POST /mcp tool calls run as the key's org", () => {
  it("list_contacts returns only the key's org, even with another org in x-organization-id", async () => {
    const outerHeaders: Record<string, string>[] = [
      {},
      { "x-organization-id": ids.otherOrg },
    ];
    for (const headers of outerHeaders) {
      const result = await callTool(
        keys.readonly,
        "list_contacts",
        {},
        headers
      );
      expect(result.isError).toBeFalsy();
      const emails = (
        result.structuredContent?.contacts as { email: string }[]
      ).map((c) => c.email);
      expect(emails).toContain(orgAContactEmail);
      expect(emails).not.toContain(orgBContactEmail);
    }
  });

  it("the inner call carries the tool's credential and the outer caller's IP and request id, and no other outer header", async () => {
    await callTool(
      keys.readonly,
      "list_contacts",
      {},
      {
        "x-organization-id": ids.otherOrg,
        "x-source-ip": "203.0.113.7",
        "x-forwarded-for": "198.51.100.1, 203.0.113.7",
        "x-request-id": `${PREFIX}-req`,
        "x-outer-only": "not-forwarded",
      }
    );
    const inner = innerCalls.find((c) => c.path === "/v1/contacts");
    expect(inner?.status).toBe(200);
    expect(inner?.headers.get("authorization")).toBe(`Bearer ${keys.readonly}`);
    expect(inner?.headers.get("x-organization-id")).toBe(ids.org);
    expect(inner?.headers.get("x-source-ip")).toBe("203.0.113.7");
    expect(inner?.headers.get("x-forwarded-for")).toBe(
      "198.51.100.1, 203.0.113.7"
    );
    expect(inner?.headers.get("x-request-id")).toBe(`${PREFIX}-req`);
    expect(inner?.headers.get("x-outer-only")).toBeNull();
  });

  it("create_topic with a read-only key is denied by the scope check and writes nothing", async () => {
    const result = await callTool(keys.readonly, "create_topic", {
      name: `${PREFIX} denied topic`,
    });
    expect(result.isError).toBe(true);
    const text = result.content[0]?.text ?? "";
    expect(text.startsWith("Permission denied")).toBe(true);
    // The inner 403 is requirePermission's, not the plan gate's.
    const inner = innerCalls.find(
      (c) => c.method === "POST" && c.path === "/v1/topics"
    );
    expect(inner?.status).toBe(403);
    expect(JSON.parse(inner?.body ?? "{}").error).toBe(PERMISSION_DENIED);
    expect(await topicRows()).toEqual([]);
  });

  it("create_topic with a write-scoped key creates the topic in the key's org", async () => {
    const result = await callTool(keys.write, "create_topic", {
      name: `${PREFIX} created topic`,
    });
    expect(result.isError).toBeFalsy();
    const rows = await topicRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.organizationId).toBe(ids.org);
  });
});

describe("POST /mcp telemetry", () => {
  it("one tools/call produces one hosted_mcp_tool_called for the key's org", async () => {
    await callTool(keys.readonly, "list_contacts");
    const events = mockCapture.mock.calls
      .map(([arg]) => arg)
      .filter((e) => e.event === "hosted_mcp_tool_called");
    expect(events).toHaveLength(1);
    expect(events[0].distinctId).toBe(ids.org);
    expect(events[0].properties).toMatchObject({
      organization_id: ids.org,
      tool: "list_contacts",
      outcome: "ok",
      source: "hosted",
    });
  });

  it("a read-only key calling a write tool records outcome tool_error", async () => {
    const result = await callTool(keys.readonly, "create_topic", {
      name: `${PREFIX} denied telemetry topic`,
    });
    expect(result.isError).toBe(true);
    const events = mockCapture.mock.calls
      .map(([arg]) => arg)
      .filter((e) => e.event === "hosted_mcp_tool_called");
    expect(events).toHaveLength(1);
    expect(events[0].properties).toMatchObject({
      tool: "create_topic",
      outcome: "tool_error",
    });
  });

  it("create_template through the hosted MCP records activation source mcp", async () => {
    const result = await callTool(keys.write, "create_template", {
      name: `${PREFIX} template`,
      slug: `${PREFIX}-template`,
      subject: "Welcome",
      compiledHtml: "<html>hi</html>",
    });
    expect(result.isError).toBeFalsy();
    const activation = mockCapture.mock.calls
      .map(([arg]) => arg)
      .find((e) => e.event === "activation_first_template");
    expect(activation?.properties).toMatchObject({
      organization_id: ids.org,
      source: "mcp",
    });
  });
});

describe("mounting /mcp leaves other groups' auth intact", () => {
  it("GET /v1/contacts with a bogus wraps_ key still answers 401", async () => {
    const res = await testApp.handle(
      new Request("http://localhost/v1/contacts", {
        headers: { authorization: `Bearer ${BOGUS_KEY}` },
      })
    );
    expect(res.status).toBe(401);
  });

  it("GET /canary, mounted after /mcp, answers 401 to a bogus wraps_ key", async () => {
    const res = await testApp.handle(
      new Request("http://localhost/canary", {
        headers: { authorization: `Bearer ${BOGUS_KEY}` },
      })
    );
    expect(res.status).toBe(401);
  });

  it("GET /canary, mounted after /mcp, answers 200 to a valid key", async () => {
    const res = await testApp.handle(
      new Request("http://localhost/canary", {
        headers: { authorization: `Bearer ${keys.readonly}` },
      })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });
});

describe("GET /mcp", () => {
  it("answers 405 with Allow: POST for a valid key", async () => {
    const res = await testApp.handle(
      new Request("http://localhost/mcp", {
        headers: { authorization: `Bearer ${keys.readonly}` },
      })
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("answers 401 without a key", async () => {
    const res = await testApp.handle(new Request("http://localhost/mcp"));
    expect(res.status).toBe(401);
  });
});

describe("DELETE /mcp", () => {
  it("answers 405 with Allow: POST for a valid key", async () => {
    const res = await testApp.handle(
      new Request("http://localhost/mcp", {
        method: "DELETE",
        headers: { authorization: `Bearer ${keys.readonly}` },
      })
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("answers 401 without a key", async () => {
    const res = await testApp.handle(
      new Request("http://localhost/mcp", { method: "DELETE" })
    );
    expect(res.status).toBe(401);
  });
});
