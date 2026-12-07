/**
 * POST /v1/templates/compile: the dashboard's path to the template renderer
 * (plan 097, design §5.13.1).
 *
 * apps/web's template store compiles through here, forwarding the user's
 * session, so one renderer and one invoke grant serve both apps. Session
 * tokens only: an API key gets 403, and the route is hidden from OpenAPI, so
 * it is not part of the public API or the wraps-js client.
 *
 * It reads and writes no template rows; it compiles the module set it is
 * given for the caller's org and returns the `CompileResult`.
 */
import { DEFAULT_COMPILE_TIMEOUT_MS } from "@wraps/template-store";
import { z } from "zod";
import { COMPILE_PER_MINUTE, overCompileBudget } from "../lib/compile-budget";
import {
  moduleSetSchema,
  RENDERER_MAX_TIMEOUT_MS,
} from "../lib/renderer-protocol";
import { requirePermission } from "../lib/require-permission";
import {
  compileWithRenderer,
  RendererError,
  type RendererFailure,
} from "../lib/template-compiler";
import { createAuthenticatedRoutes, getAuth } from "../middleware/auth";
import { rateLimitMiddleware } from "../middleware/rate-limit";

const bodySchema = z
  .object({
    moduleSet: moduleSetSchema,
    timeoutMs: z
      .number()
      .int()
      .positive()
      .max(RENDERER_MAX_TIMEOUT_MS)
      .optional(),
  })
  .strict();

// Re-exported for templates-compile.test.ts, which predates the move.
export { COMPILE_PER_MINUTE } from "../lib/compile-budget";

/** HTTP status per renderer failure; the render route (plan 089b) uses it too. */
export const RENDERER_FAILURE_STATUS: Record<RendererFailure, number> = {
  not_configured: 503,
  over_cap: 413,
  throttled: 503,
  function_missing: 503,
  grant_missing: 503,
  invoke_failed: 502,
  timeout: 504,
  crashed: 502,
  malformed: 502,
  refused: 502,
  verification: 502,
  parse_disagrees: 502,
};

export const templatesCompileRoutes = createAuthenticatedRoutes("/v1/templates")
  .use(rateLimitMiddleware)
  .post(
    "/compile",
    async (ctx) => {
      const auth = getAuth(ctx);
      if (auth.apiKeyId !== null) {
        ctx.set.status = 403;
        return { error: "This endpoint accepts dashboard sessions only" };
      }
      const gate = await requirePermission(ctx, "templates", ["write"]);
      if (!gate.ok) {
        return gate.body;
      }
      if (await overCompileBudget(auth.organizationId)) {
        ctx.set.status = 429;
        return {
          error: `Compile rate limit exceeded: ${COMPILE_PER_MINUTE} per minute`,
        };
      }
      const parsed = bodySchema.safeParse(ctx.body);
      if (!parsed.success) {
        ctx.set.status = 400;
        return { error: "Invalid compile request" };
      }
      try {
        return await compileWithRenderer(
          auth.organizationId,
          parsed.data.moduleSet,
          { timeoutMs: parsed.data.timeoutMs ?? DEFAULT_COMPILE_TIMEOUT_MS }
        );
      } catch (err) {
        if (err instanceof RendererError) {
          // Already logged by the adapter, with its own message per failure.
          ctx.set.status = RENDERER_FAILURE_STATUS[err.kind];
          return { error: err.message };
        }
        throw err;
      }
    },
    { detail: { hide: true } }
  );
