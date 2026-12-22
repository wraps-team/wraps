/**
 * POST /v1/templates/migrate-variables: rewrites a template's hand-written
 * `{{name}}` strings as JSX over its props, with the engine's
 * `migrateVariables`, so the CLI needs no parser of its own.
 *
 * It reads no rows and runs no template code: the codemod only reads the
 * syntax tree. The source and its path are the caller's and are never logged. Hidden from
 * OpenAPI while the template editor is in rollout.
 */
import {
  LIMITS,
  migrateVariables,
  TemplateParseError,
} from "@wraps/template-engine";
import { z } from "zod";
import { requirePermission } from "../lib/require-permission";
import { requireRollout } from "../lib/require-rollout";
import { createAuthenticatedRoutes } from "../middleware/auth";
import { rateLimitMiddleware } from "../middleware/rate-limit";

const bodySchema = z
  .object({
    source: z.string().max(LIMITS.sourceBytes),
    // Where the file is under `wraps/`: only a template entry is rewritten.
    path: z.string().max(256),
    engineOnly: z.boolean().optional(),
  })
  .strict();

export const templatesMigrateRoutes = createAuthenticatedRoutes("/v1/templates")
  .use(rateLimitMiddleware)
  .post(
    "/migrate-variables",
    async (ctx) => {
      // The rollout gate first, and no Elysia body schema: a refused org gets
      // the unknown-route 404 whatever it sends.
      const rollout = requireRollout(ctx, "template-editor");
      if (!rollout.ok) {
        return rollout.body;
      }
      const permission = await requirePermission(ctx, "templates", ["read"]);
      if (!permission.ok) {
        return permission.body;
      }
      const parsed = bodySchema.safeParse(ctx.body);
      if (!parsed.success) {
        ctx.set.status = 400;
        return { error: "Invalid migrate request" };
      }
      try {
        return migrateVariables(parsed.data.source, {
          path: parsed.data.path,
          engineOnly: parsed.data.engineOnly,
        });
      } catch (err) {
        // The source doesn't parse or is over a cap. The message goes back to
        // whoever sent the source.
        if (err instanceof TemplateParseError) {
          ctx.set.status = 422;
          return { error: err.message };
        }
        throw err;
      }
    },
    { detail: { hide: true } }
  );
