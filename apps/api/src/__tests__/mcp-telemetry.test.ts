/**
 * Hosted MCP telemetry: which PostHog event a request produces, its outcome,
 * and that no customer data from `params.arguments` leaves with it.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockCapture } = vi.hoisted(() => ({ mockCapture: vi.fn() }));

vi.mock("../lib/posthog", () => ({
  getPostHogClient: vi.fn(() => ({ capture: mockCapture })),
}));

vi.mock("../lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { captureMcpRequest } from "../lib/mcp-telemetry";

const ORG = "org-mcp-telemetry";
const KEY = "key-1";
const SENTINEL = "SENTINEL-customer@example.com";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function toolCall(name: unknown) {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: { email: SENTINEL } },
  };
}

async function run(body: unknown, response: Response | (() => Promise<never>)) {
  return captureMcpRequest({
    body,
    organizationId: ORG,
    apiKeyId: KEY,
    run: typeof response === "function" ? response : async () => response,
  });
}

function captured() {
  return mockCapture.mock.calls.map(([arg]) => arg);
}

beforeEach(() => {
  mockCapture.mockReset();
});

describe("hosted_mcp_tool_called", () => {
  it("captures an ok call with org, key, tool, duration and source", async () => {
    await run(
      toolCall("list_contacts"),
      json({ jsonrpc: "2.0", id: 1, result: { content: [] } })
    );

    expect(captured()).toHaveLength(1);
    const event = captured()[0];
    expect(event.event).toBe("hosted_mcp_tool_called");
    expect(event.distinctId).toBe(ORG);
    expect(event.groups).toEqual({ organization: ORG });
    expect(event.properties).toMatchObject({
      organization_id: ORG,
      api_key_id: KEY,
      tool: "list_contacts",
      outcome: "ok",
      source: "hosted",
    });
    expect(Number.isInteger(event.properties.duration_ms)).toBe(true);
  });

  it("records tool_error when the result has isError", async () => {
    await run(
      toolCall("list_contacts"),
      json({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [] } })
    );
    expect(captured()[0].properties.outcome).toBe("tool_error");
  });

  it.each([
    [
      "a top-level error",
      () =>
        json({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32602, message: "bad" },
        }),
    ],
    ["a non-200 status", () => json({ result: {} }, 406)],
    ["an unparsable body", () => new Response("not json", { status: 200 })],
  ])("records protocol_error for %s", async (_label, make) => {
    await run(toolCall("list_contacts"), make());
    expect(captured()[0].properties.outcome).toBe("protocol_error");
  });

  it("captures protocol_error and rethrows when the handler throws", async () => {
    await expect(
      run(toolCall("list_contacts"), async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
    expect(captured()).toHaveLength(1);
    expect(captured()[0].properties.outcome).toBe("protocol_error");
  });

  it("uses unknown for a missing tool name and cuts long names to 100 chars", async () => {
    await run(toolCall(undefined), json({ result: {} }));
    await run(toolCall("x".repeat(300)), json({ result: {} }));
    expect(captured()[0].properties.tool).toBe("unknown");
    expect(captured()[1].properties.tool).toBe("x".repeat(100));
  });

  it("never sends params.arguments or error text", async () => {
    await run(
      toolCall("list_contacts"),
      json({
        result: { isError: true, content: [{ type: "text", text: SENTINEL }] },
      })
    );
    await run(
      toolCall("list_contacts"),
      json({ error: { code: 1, message: SENTINEL } })
    );
    expect(JSON.stringify(captured())).not.toContain(SENTINEL);
  });
});

describe("tools/call without an id (a notification)", () => {
  it("captures nothing, on a 202 and on a throw", async () => {
    const { id: _id, ...noId } = toolCall("list_contacts");
    await run(noId, new Response(null, { status: 202 }));
    await expect(
      run(noId, async () => {
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");
    expect(mockCapture).not.toHaveBeenCalled();
  });
});

describe("hosted_mcp_initialized", () => {
  it("captures nothing when the initialize is rejected", async () => {
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
    await run(init, json({ jsonrpc: "2.0", id: 1, error: { code: -32602 } }));
    await run(init, json({ result: {} }, 406));
    expect(mockCapture).not.toHaveBeenCalled();
  });

  it("uses null client_name and client_version when clientInfo is absent", async () => {
    await run(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      json({ result: {} })
    );
    expect(captured()[0].properties).toMatchObject({
      client_name: null,
      client_version: null,
    });
  });

  it("captures client info and protocol version", async () => {
    await run(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          clientInfo: { name: "claude-code", version: "2.1.0" },
        },
      },
      json({ result: {} })
    );
    expect(captured()).toHaveLength(1);
    expect(captured()[0].event).toBe("hosted_mcp_initialized");
    expect(captured()[0].distinctId).toBe(ORG);
    expect(captured()[0].groups).toEqual({ organization: ORG });
    expect(captured()[0].properties).toMatchObject({
      organization_id: ORG,
      api_key_id: KEY,
      client_name: "claude-code",
      client_version: "2.1.0",
      protocol_version: "2025-06-18",
    });
  });

  it("uses null when clientInfo and protocolVersion are missing or not strings", async () => {
    await run(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { clientInfo: { name: 5 } },
      },
      json({ result: {} })
    );
    expect(captured()[0].properties).toMatchObject({
      client_name: null,
      client_version: null,
      protocol_version: null,
    });
  });
});

describe("other requests", () => {
  it.each([
    ["tools/list", { jsonrpc: "2.0", id: 1, method: "tools/list" }],
    ["a notification", { jsonrpc: "2.0", method: "notifications/initialized" }],
    ["ping", { jsonrpc: "2.0", id: 1, method: "ping" }],
    ["a body with no method", { jsonrpc: "2.0", id: 1 }],
    ["a non-object body", "tools/call"],
  ])("captures nothing for %s", async (_label, body) => {
    await run(body, json({ result: {} }));
    expect(mockCapture).not.toHaveBeenCalled();
  });
});

describe("resilience", () => {
  it("returns the response even when capture throws", async () => {
    mockCapture.mockImplementation(() => {
      throw new Error("posthog down");
    });
    const res = await run(
      toolCall("list_contacts"),
      json({ result: { ok: 1 } })
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: { ok: 1 } });
  });

  it("leaves the response body readable for the caller", async () => {
    const res = await run(
      toolCall("list_contacts"),
      json({ result: { ok: 1 } })
    );
    expect(await res.json()).toEqual({ result: { ok: 1 } });
    expect(captured()).toHaveLength(1);
  });
});
