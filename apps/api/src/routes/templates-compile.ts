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
import { isSelfHosted } from "../(ee)/lib/license";
import { log } from "../lib/logger";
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
import {
  formatMinuteKey,
  incrementCounter,
  rateLimitMiddleware,
} from "../middleware/rate-limit";

/** Per org, on top of the plan's request limit: each call is a renderer invoke. */
export const COMPILE_PER_MINUTE = 60;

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

const STATUS: Record<RendererFailure, number> = {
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

/** True when the org is over its compile budget this minute. Fails open, like the plan limiter. */
async function overCompileBudget(organizationId: string): Promise<boolean> {
  if (isSelfHosted()) {
    return false;
  }
  try {
    const count = await incrementCounter(
      organizationId,
      `compile:${formatMinuteKey(new Date())}`,
      60
    );
    return count > COMPILE_PER_MINUTE;
  } catch (error) {
    log.error("Compile rate limiter failing open", error, { organizationId });
    return false;
  }
}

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
          ctx.set.status = STATUS[err.kind];
          return { error: err.message };
        }
        throw err;
      }
    },
    { detail: { hide: true } }
  );
