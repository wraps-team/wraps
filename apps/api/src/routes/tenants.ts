/**
 * Tenants Routes
 *
 * GET    /v1/tenants        - List live tenants, newest first (cursor)
 * GET    /v1/tenants/:name  - Get a tenant
 * POST   /v1/tenants        - Register a tenant, or restore a deleted one
 * PATCH  /v1/tenants/:name  - Change a tenant's fields
 * DELETE /v1/tenants/:name  - Delete a tenant that has no rows
 *
 * Unreleased: every handler calls `requireRollout` first, then
 * `requirePermission`, then validates with zod. No Elysia schema, no plan gate
 * and no `rateLimitMiddleware`: each of them answers before the rollout gate
 * and reveals the route. Hidden from OpenAPI for the same reason.
 */

import { encodeCursor, listTenants, type Tenant } from "@wraps/db";
import { z } from "zod";
import { auditIp } from "../lib/audit-ip";
import { parseCursorParam } from "../lib/cursor";
import { requirePermission } from "../lib/require-permission";
import { requireRollout } from "../lib/require-rollout";
import { createAuthenticatedRoutes, getAuth } from "../middleware/auth";
import type { AuditActor } from "../services/audited";
import {
  createTenantForOrg,
  deleteTenantForOrg,
  getTenantForOrg,
  type TenantResult,
  updateTenantForOrg,
} from "../services/tenants";

const HIDDEN = { detail: { hide: true } } as const;

const MAX_LOGO_LENGTH = 2048;

/** The same rule as the SDK's `email.tenants`. */
const nameSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9_-]{1,64}$/,
    "use 1 to 64 letters, digits, hyphens or underscores"
  );

// These values end up in mail headers and on public pages. Control characters
// include line breaks and NUL, which Postgres can't store; the rest are the
// line separators and the characters that override the reading direction.
const plainText = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(
    /^[^\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]*$/u,
    "line breaks, control characters and direction overrides are not allowed"
  );

/** `plainText` that shows something: not only zero-width characters. */
const visibleText = plainText.regex(
  /[\p{L}\p{N}\p{P}\p{S}]/u,
  "use at least one visible character"
);

/** Stored as the URL parser writes it, not as it was sent. */
const logoSchema = z
  .string()
  .max(MAX_LOGO_LENGTH)
  .transform((value, ctx) => {
    const url = URL.canParse(value) ? new URL(value) : null;
    if (
      url?.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.href.length <= MAX_LOGO_LENGTH
    ) {
      return url.href;
    }
    ctx.addIssue({
      code: "custom",
      message: `use an https:// URL of at most ${MAX_LOGO_LENGTH} characters, without a username or password`,
    });
    return z.NEVER;
  });

const emailSchema = z.email().max(254);

const FIELDS = {
  displayName: visibleText.nullable().optional(),
  logo: logoSchema.nullable().optional(),
  brandColor: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/, "use a color like #1a2b3c")
    .nullable()
    .optional(),
  defaultFrom: emailSchema.nullable().optional(),
  // A comma, "@" and ":" are allowed ("Acme, Inc."), so this is not safe to put
  // in a header as it is: a sender must write it as a quoted string.
  defaultFromName: visibleText
    .regex(/^[^<>"\\]*$/, 'the characters < > " and \\ are not allowed')
    .nullable()
    .optional(),
  defaultReplyTo: emailSchema.nullable().optional(),
  defaultAwsAccountId: plainText.nullable().optional(),
};

// Strict: an unknown field is refused, so a typo isn't lost.
const updateBody = z.strictObject(FIELDS);
const createBody = z.strictObject({
  ...FIELDS,
  name: nameSchema,
  restore: z.boolean().optional(),
});

const nameParams = z.object({ name: nameSchema });

const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().optional(),
});

type Ctx = {
  request: Request;
  set: { status?: number | string };
};

function invalid(ctx: Ctx, error: z.ZodError) {
  ctx.set.status = 422;
  return {
    error: error.issues
      .map((issue) =>
        [issue.path.join("."), issue.message].filter(Boolean).join(": ")
      )
      .join("; "),
  };
}

async function gate(ctx: Ctx, action: "read" | "write" | "delete") {
  const rollout = requireRollout(ctx, "tenants");
  return rollout.ok ? requirePermission(ctx, "contacts", [action]) : rollout;
}

function actorFrom(ctx: Ctx, userId: string | null): AuditActor {
  return {
    userId,
    ipAddress: auditIp(ctx.request),
    userAgent: ctx.request.headers.get("user-agent"),
  };
}

/** Without the row's `id`: in the SDK a tenant's `id` is Amazon's. */
function toTenantResponse(tenant: Tenant) {
  return {
    name: tenant.name,
    displayName: tenant.displayName,
    logo: tenant.logo,
    brandColor: tenant.brandColor,
    defaultFrom: tenant.defaultFrom,
    defaultFromName: tenant.defaultFromName,
    defaultReplyTo: tenant.defaultReplyTo,
    defaultAwsAccountId: tenant.defaultAwsAccountId,
    createdAt: tenant.createdAt.toISOString(),
    updatedAt: tenant.updatedAt.toISOString(),
  };
}

function answer(ctx: Ctx, result: TenantResult) {
  if (!result.ok) {
    ctx.set.status = result.status;
    return {
      error: result.error,
      ...(result.counts ? { counts: result.counts } : {}),
    };
  }
  if (result.action === "created") {
    ctx.set.status = 201;
  }
  return toTenantResponse(result.tenant);
}

export const tenantsRoutes = createAuthenticatedRoutes("/v1/tenants")
  .get(
    "/",
    async (ctx) => {
      const allowed = await gate(ctx, "read");
      if (!allowed.ok) {
        return allowed.body;
      }
      const query = listQuery.safeParse(ctx.query);
      if (!query.success) {
        return invalid(ctx, query.error);
      }
      const { limit } = query.data;
      const rows = await listTenants({
        organizationId: getAuth(ctx).organizationId,
        limit,
        cursor: parseCursorParam(query.data.cursor, ctx.set),
      });
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        tenants: page.map(toTenantResponse),
        nextCursor:
          last && rows.length > limit
            ? encodeCursor(last.createdAt, last.id)
            : null,
      };
    },
    HIDDEN
  )
  .get(
    "/:name",
    async (ctx) => {
      const allowed = await gate(ctx, "read");
      if (!allowed.ok) {
        return allowed.body;
      }
      const params = nameParams.safeParse(ctx.params);
      if (!params.success) {
        return invalid(ctx, params.error);
      }
      return answer(
        ctx,
        await getTenantForOrg(getAuth(ctx).organizationId, params.data.name)
      );
    },
    HIDDEN
  )
  .post(
    "/",
    async (ctx) => {
      const allowed = await gate(ctx, "write");
      if (!allowed.ok) {
        return allowed.body;
      }
      const body = createBody.safeParse(ctx.body);
      if (!body.success) {
        return invalid(ctx, body.error);
      }
      const { name, restore = false, ...fields } = body.data;
      // Undoing a delete takes the permission that deleted. Checked before any
      // lookup, so the answer doesn't depend on the name.
      if (restore) {
        const mayRestore = await requirePermission(ctx, "contacts", ["delete"]);
        if (!mayRestore.ok) {
          return mayRestore.body;
        }
      }
      return answer(
        ctx,
        await createTenantForOrg(
          getAuth(ctx).organizationId,
          actorFrom(ctx, allowed.userId),
          name,
          fields,
          restore
        )
      );
    },
    HIDDEN
  )
  .patch(
    "/:name",
    async (ctx) => {
      const allowed = await gate(ctx, "write");
      if (!allowed.ok) {
        return allowed.body;
      }
      const params = nameParams.safeParse(ctx.params);
      if (!params.success) {
        return invalid(ctx, params.error);
      }
      const body = updateBody.safeParse(ctx.body);
      if (!body.success) {
        return invalid(ctx, body.error);
      }
      return answer(
        ctx,
        await updateTenantForOrg(
          getAuth(ctx).organizationId,
          actorFrom(ctx, allowed.userId),
          params.data.name,
          body.data
        )
      );
    },
    HIDDEN
  )
  .delete(
    "/:name",
    async (ctx) => {
      const allowed = await gate(ctx, "delete");
      if (!allowed.ok) {
        return allowed.body;
      }
      const params = nameParams.safeParse(ctx.params);
      if (!params.success) {
        return invalid(ctx, params.error);
      }
      const result = await deleteTenantForOrg(
        getAuth(ctx).organizationId,
        actorFrom(ctx, allowed.userId),
        params.data.name
      );
      return result.ok ? { success: true } : answer(ctx, result);
    },
    HIDDEN
  );
