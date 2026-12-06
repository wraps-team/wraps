/**
 * Hosted MCP telemetry.
 *
 * Sends `hosted_mcp_tool_called` and `hosted_mcp_initialized` to PostHog around a hosted MCP
 * request. Never throws: telemetry failures are logged and swallowed.
 *
 * Privacy: sends only the tool name, outcome, duration and client info. Never
 * `params.arguments`, results or error messages, which carry customer data.
 */

import { log } from "./logger";
import { getPostHogClient } from "./posthog";

const MAX_LEN = 100;
const HTTP_OK = 200;

export type McpOutcome = "ok" | "tool_error" | "protocol_error";

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cut(value: unknown): string | null {
  return typeof value === "string" ? value.slice(0, MAX_LEN) : null;
}

/** The JSON-RPC `method` of a non-batch request object, else null. */
export function mcpMethod(body: unknown): string | null {
  return isObject(body) && typeof body.method === "string" ? body.method : null;
}

function paramsOf(body: unknown): JsonObject {
  return isObject(body) && isObject(body.params) ? body.params : {};
}

/** Outcome from the transport's status and JSON body. */
export function outcomeFromResponse(status: number, text: string): McpOutcome {
  if (status !== HTTP_OK) {
    return "protocol_error";
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "protocol_error";
  }
  if (!isObject(parsed) || "error" in parsed) {
    return "protocol_error";
  }
  const result = parsed.result;
  return isObject(result) && result.isError === true ? "tool_error" : "ok";
}

async function readOutcome(response: Response): Promise<McpOutcome> {
  try {
    return outcomeFromResponse(response.status, await response.clone().text());
  } catch {
    return "protocol_error";
  }
}

function capture(
  event: string,
  organizationId: string,
  properties: Record<string, unknown>
) {
  try {
    getPostHogClient().capture({
      distinctId: organizationId,
      event,
      properties: { organization_id: organizationId, ...properties },
      groups: { organization: organizationId },
    });
  } catch (error) {
    log.warn("mcp telemetry failed", {
      error: String(error),
      step: "captureMcpRequest",
    });
  }
}

/**
 * Run a hosted MCP request, capture the matching event, and return the
 * response untouched. A throw from `run` is captured as `protocol_error` and
 * rethrown.
 */
export async function captureMcpRequest({
  body,
  organizationId,
  apiKeyId,
  run,
}: {
  body: unknown;
  organizationId: string;
  apiKeyId: string | null;
  run: () => Promise<Response>;
}): Promise<Response> {
  const method = mcpMethod(body);
  const params = paramsOf(body);
  const id = isObject(body) ? body.id : undefined;

  // A tools/call without a string or number id is a notification: the
  // transport answers 202 and never runs the tool.
  const hasId = typeof id === "string" || typeof id === "number";

  const send = (outcome: McpOutcome, startedAt: number) => {
    if (method === "tools/call" && hasId) {
      capture("hosted_mcp_tool_called", organizationId, {
        api_key_id: apiKeyId,
        tool: cut(params.name) ?? "unknown",
        outcome,
        duration_ms: Math.round(performance.now() - startedAt),
        source: "hosted",
      });
    }
  };

  const startedAt = performance.now();
  let response: Response;
  try {
    response = await run();
  } catch (error) {
    send("protocol_error", startedAt);
    throw error;
  }

  if (method === "tools/call") {
    const outcome = await readOutcome(response);
    send(outcome, startedAt);
  } else if (
    method === "initialize" &&
    (await readOutcome(response)) === "ok"
  ) {
    const clientInfo = isObject(params.clientInfo) ? params.clientInfo : {};
    capture("hosted_mcp_initialized", organizationId, {
      api_key_id: apiKeyId,
      client_name: cut(clientInfo.name),
      client_version: cut(clientInfo.version),
      protocol_version: cut(params.protocolVersion),
    });
  }
  return response;
}
