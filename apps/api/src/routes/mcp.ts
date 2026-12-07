/**
 * Hosted MCP Routes
 *
 * POST /mcp - Stateless Streamable HTTP MCP endpoint (JSON responses, no sessions)
 *   serving the API-backed Wraps tools. Auth is a `wraps_` API key as Bearer.
 * GET /mcp, DELETE /mcp - 405 (no SSE stream, no sessions to end)
 *
 * Each tool call runs in-process through the app's own `handle`, so it passes
 * `authenticate`, `requirePermission` and org scoping like a direct API call.
 *
 * Auth bypass guard: this module adds no scoped or global derive, resolve or
 * hook of its own and sets `auth` only through `createAuthenticatedRoutes`.
 * A later route group's auth derive reuses an `auth` already on the context
 * (middleware/auth.ts), so a scoped `auth` here would let it skip
 * `authenticate`. Mount it last in index.ts.
 */

import { orgInRollout } from "@wraps/auth/rollout";
import {
  handleHostedMcpRequest,
  TEMPLATE_EDITOR_TOOLS,
  type WrapsApiTarget,
} from "@wraps.dev/mcp/api-tools";

import { errorCodeFor } from "../lib/error-handler";
import { captureMcpRequest } from "../lib/mcp-telemetry";
import { createAuthenticatedRoutes, getAuth } from "../middleware/auth";
import { rateLimitMiddleware } from "../middleware/rate-limit";

export type AppHandle = (req: Request) => Promise<Response>;

const API_KEY_REQUIRED = "The hosted MCP takes a wraps_ API key as Bearer.";

const METHOD_NOT_ALLOWED = 405;

const BAD_REQUEST = 400;

/** JSON-RPC 2.0 "Invalid Request". */
const INVALID_REQUEST = -32_600;

/** Outer headers every inner call carries, so IP limits and audit stay per caller. */
const FORWARDED_HEADERS = [
  "x-source-ip",
  "x-forwarded-for",
  "x-request-id",
] as const;

/** Strips an optional `Bearer ` prefix exactly as `authenticate` does. */
function bearerToken(authorization: string): string {
  return authorization.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : authorization;
}

/**
 * The `fetch` the tools call the API with: it hands each request to the app
 * in-process. The inner request keeps the tool's own headers (its
 * `authorization` and `x-organization-id` among them) and gains only the
 * outer `x-source-ip`, `x-forwarded-for` and `x-request-id`.
 */
function inProcessFetch(
  outer: Request,
  getHandle: () => AppHandle
): typeof fetch {
  return (input, init) => {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    );
    for (const name of FORWARDED_HEADERS) {
      const value = outer.headers.get(name);
      if (value === null) {
        headers.delete(name);
      } else {
        headers.set(name, value);
      }
    }
    return getHandle()(new Request(input, { ...init, headers }));
  };
}

function methodNotAllowed(): Response {
  return new Response(
    JSON.stringify({
      error:
        "The hosted MCP is stateless: send each JSON-RPC message with POST.",
      code: errorCodeFor(METHOD_NOT_ALLOWED, ""),
    }),
    {
      status: METHOD_NOT_ALLOWED,
      headers: { allow: "POST", "content-type": "application/json" },
    }
  );
}

/**
 * Build the `/mcp` route group.
 *
 * @param getHandle - Returns the app's `handle`. A getter, because the app
 *   that mounts these routes is the one the tools call into.
 */
export function createMcpRoutes(getHandle: () => AppHandle) {
  return createAuthenticatedRoutes("/mcp")
    .use(rateLimitMiddleware)
    .post(
      "/",
      (ctx) => {
        const auth = getAuth(ctx);
        // Session tokens wait for Stage B OAuth: keys only for now.
        if (auth.apiKeyId === null) {
          ctx.set.status = 401;
          return { error: API_KEY_REQUIRED };
        }

        const target: WrapsApiTarget = {
          token: bearerToken(ctx.request.headers.get("authorization") ?? ""),
          tokenType: "api-key",
          apiBase: new URL(ctx.request.url).origin,
          // Always the key's org, never a caller-supplied header.
          orgId: auth.organizationId,
          source: "hosted",
        };

        // No batches: protocol 2025-06-18 dropped them, and the transport
        // would take up to 100 messages per POST, so one rate-limit count
        // could fan out to 100 inner calls.
        if (Array.isArray(ctx.body)) {
          ctx.set.status = BAD_REQUEST;
          return {
            jsonrpc: "2.0",
            error: {
              code: INVALID_REQUEST,
              message: "Batch requests are not supported.",
            },
            id: null,
          };
        }

        // Elysia has already read the body, so hand the transport the parsed JSON.
        return captureMcpRequest({
          body: ctx.body,
          organizationId: auth.organizationId,
          apiKeyId: auth.apiKeyId,
          run: () =>
            handleHostedMcpRequest(ctx.request, target, {
              fetch: inProcessFetch(ctx.request, getHandle),
              parsedBody: ctx.body,
              // Hidden here too: the REST routes behind these tools 404 for
              // an org outside the rollout, so a listed tool would only fail.
              excludeTools: orgInRollout(auth.organizationId, "template-editor")
                ? []
                : TEMPLATE_EDITOR_TOOLS,
            }),
        });
      },
      { detail: { hide: true } }
    )
    .get("/", methodNotAllowed, { detail: { hide: true } })
    .delete("/", methodNotAllowed, { detail: { hide: true } });
}
