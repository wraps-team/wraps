/**
 * Realtime connect tickets for the template editor's WebSocket
 * (infra/realtime.ts).
 *
 * `POST /v1/realtime/tickets` `{ templateId }` -> `{ ticket, url, expiresAt }`.
 * The gates run here, once, in the order every template ops route uses:
 * rollout, then `templates:read`, then the org-owned template. The socket's
 * `$connect` handler then trusts the ticket (signed, single use, 60 s) and
 * never touches the database.
 *
 * Self-host and local dev have no gateway and no ticket secret: the route
 * answers 503 `realtime_unavailable` there, after the gates, and the editor
 * keeps polling `GET /v1/templates/:id/ops/head`.
 */
import { and, db, eq, template } from "@wraps/db";
import { z } from "zod";
import { requirePermission } from "../lib/require-permission";
import { requireRollout } from "../lib/require-rollout";
import { createAuthenticatedRoutes, getAuth } from "../middleware/auth";
import { rateLimitMiddleware } from "../middleware/rate-limit";
import { mintTicket, ticketSecret } from "../realtime/ticket";

const HIDDEN = { detail: { hide: true } } as const;

/** Same bounds as the template ops routes' `:id`. */
const ticketBody = z.object({ templateId: z.string().min(1).max(64) });

type Ctx = { set: { status?: number | string } };

function fail(ctx: Ctx, status: number, body: Record<string, unknown>) {
  ctx.set.status = status;
  return body;
}

export const realtimeRoutes = createAuthenticatedRoutes("/v1/realtime")
  .use(rateLimitMiddleware)
  .post(
    "/tickets",
    async (ctx) => {
      const rollout = requireRollout(ctx, "template-editor");
      if (!rollout.ok) {
        return rollout.body;
      }
      const permission = await requirePermission(ctx, "templates", ["read"]);
      if (!permission.ok) {
        return permission.body;
      }
      const auth = getAuth(ctx);
      const body = ticketBody.safeParse(ctx.body);
      if (!body.success) {
        return fail(ctx, 422, {
          error: "invalid_request",
          message: "templateId is required",
        });
      }
      const [row] = await db
        .select({ id: template.id })
        .from(template)
        .where(
          and(
            eq(template.id, body.data.templateId),
            eq(template.organizationId, auth.organizationId)
          )
        )
        .limit(1);
      if (!row) {
        return fail(ctx, 404, {
          error: "not_found",
          message: "Template not found",
        });
      }
      // After the gates, so a refused org still gets the unknown-route 404
      // and a caller without read permission still gets 403.
      const secret = ticketSecret(process.env.REALTIME_TICKET_SECRET);
      const url = process.env.REALTIME_URL;
      if (!(secret && url)) {
        return fail(ctx, 503, {
          error: "realtime_unavailable",
          message: "Realtime is not available here; poll for changes instead",
        });
      }
      const user = auth.apiKeyId ? `key:${auth.apiKeyId}` : auth.userId;
      if (!user) {
        // A session always has a user; refuse rather than mint an anonymous ticket.
        return fail(ctx, 403, {
          error: "You don't have permission to perform this action",
        });
      }
      const now = Math.floor(Date.now() / 1000);
      const { ticket, exp } = await mintTicket(
        { org: auth.organizationId, user, tpl: row.id },
        secret,
        now
      );
      return { ticket, url, expiresAt: new Date(exp * 1000).toISOString() };
    },
    HIDDEN
  );
