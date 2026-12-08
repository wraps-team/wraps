/**
 * Templates Routes
 *
 * CRUD, publish, and duplicate for email/SMS templates over the public API.
 *
 * GET    /v1/templates              - List templates (paginated)
 * GET    /v1/templates/:id          - Get one template
 * POST   /v1/templates              - Create a template
 * PATCH  /v1/templates/:id          - Partial update
 * POST   /v1/templates/:id/publish  - Publish to SES
 * POST   /v1/templates/:id/duplicate - Duplicate a template
 * DELETE /v1/templates/:id          - Delete one template (needs confirm=true)
 * DELETE /v1/templates              - Delete up to 100 templates (confirm=true, body { ids })
 *
 * A delete is refused with 409 while a draft, scheduled, queued or processing
 * broadcast, or an enabled workflow, still uses the template. The FKs on
 * messageSend/batchSend.emailTemplateId are onDelete "set null", so without
 * that check a delete would silently detach drafts and live sends. The bulk
 * delete is all-or-nothing. See services/template-delete.ts and the shared
 * rule in @wraps/db `template-delete-blockers`.
 *
 * Every write goes through @wraps/template-store, which compiles the source
 * with the template engine when it can (and then stores the engine's
 * compiledHtml/compiledText/variables), keeps sourceHash and bundleHash
 * right, and enforces PATCH's ifMatch. A template that imports files the
 * server doesn't have keeps the compiledHtml/compiledText the caller sent;
 * publish refuses a template with no `compiledHtml`, exactly as the
 * dashboard does.
 */

import { toPlainText } from "@react-email/render";
import {
  and,
  awsAccount,
  db,
  desc,
  describeBlocker,
  encodeCursor,
  eq,
  escapeIlike,
  maySesTemplateBeUpdated,
  or,
  recordSesTemplateCreated,
  type TemplateBlocker,
  type TemplateVariableSchemaEntry,
  template,
  templateVariable,
} from "@wraps/db";
import {
  generateSESTemplateName,
  SESTemplateNotOwnedError,
  sesTemplateRefusalMessage,
  transformVariablesForSes,
  upsertSESTemplate,
} from "@wraps/email";
import { normalizePlainTextForSes } from "@wraps/template-render";
import {
  createTemplate,
  duplicateTemplate,
  markPublished,
  patchTemplate,
} from "@wraps/template-store";
import { ilike, inArray, lt } from "drizzle-orm";
import { t } from "elysia";
import {
  activationSourceFromRequest,
  trackFirstResourceCreated,
} from "../lib/activation-tracking";
import { auditIp } from "../lib/audit-ip";
import { parseCursorParam } from "../lib/cursor";
import { log } from "../lib/logger";
import { requirePermission } from "../lib/require-permission";
import { templateStoreContext } from "../lib/template-compiler";
import { createAuthenticatedRoutes, getAuth } from "../middleware/auth";
import { rateLimitMiddleware } from "../middleware/rate-limit";
import { getCredentials } from "../services/credentials";
import { deleteTemplates } from "../services/template-delete";

const errorResponse = t.Object({ error: t.String() });

const DELETE_CONFIRM_REQUIRED =
  "Confirmation required: pass confirm=true to delete this template. Deleting it cannot be undone, and its published SES copy is removed too if Wraps has a record of creating it.";

async function slugTakenInOrg(
  slug: string,
  organizationId: string
): Promise<boolean> {
  const [existing] = await db
    .select({ id: template.id })
    .from(template)
    .where(
      and(eq(template.organizationId, organizationId), eq(template.slug, slug))
    )
    .limit(1);
  return existing !== undefined;
}

// ── Response shapes ──────────────────────────────────────────────────────

const LIST_ITEM = t.Object({
  id: t.String(),
  name: t.String(),
  description: t.Union([t.String(), t.Null()]),
  subject: t.Union([t.String(), t.Null()]),
  previewText: t.Union([t.String(), t.Null()]),
  emailType: t.String(),
  channel: t.String(),
  status: t.String(),
  slug: t.Union([t.String(), t.Null()]),
  publishedAt: t.Union([t.String(), t.Null()]),
  createdAt: t.String(),
  updatedAt: t.String(),
});

const VARIABLE_SCHEMA_ENTRY = t.Object({
  name: t.String({
    description:
      "The variable as the template names it, e.g. contact.firstName",
  }),
  sesName: t.String({
    description:
      "The flattened key SES renders it from (contact.firstName → contactFirstName); nested or dotted data keys are flattened to it",
  }),
  type: t.Union(
    [
      t.Literal("string"),
      t.Literal("number"),
      t.Literal("boolean"),
      t.Literal("unknown"),
    ],
    {
      description:
        "From the template's Props type; unknown when the type doesn't say",
    }
  ),
  required: t.Boolean({
    description:
      "True when Props declares it non-optional, the HTML renders it at least once outside the then-branch of an {{#if}} on its own name (a use in that {{else}} branch counts), no occurrence has a |fallback, and Wraps doesn't fill it on batch sends (unsubscribeUrl, preferencesUrl, organizationName, email, contactEmail, contactFirstName, contactLastName, contactCompany, contactJobTitle, contactProperties*). The subject is not considered",
  }),
  example: t.Optional(
    t.Union([t.String(), t.Number(), t.Boolean()], {
      description: "The template's testData value for it",
    })
  ),
  fallback: t.Optional(
    t.String({
      description:
        "The |fallback default on the variable's first occurrence in the HTML, HTML-escaped as in the HTML; omitted when that occurrence has none",
    })
  ),
  label: t.Optional(
    t.String({
      description: "From the organization's template variable of the same name",
    })
  ),
});

const DETAIL_ITEM = t.Object({
  id: t.String(),
  name: t.String(),
  description: t.Union([t.String(), t.Null()]),
  subject: t.Union([t.String(), t.Null()]),
  previewText: t.Union([t.String(), t.Null()]),
  emailType: t.String(),
  channel: t.String(),
  status: t.String(),
  slug: t.Union([t.String(), t.Null()]),
  publishedAt: t.Union([t.String(), t.Null()]),
  createdAt: t.String(),
  updatedAt: t.String(),
  sourceHash: t.Union([t.String(), t.Null()]),
  variables: t.Array(t.Unknown()),
  lastEditedFrom: t.Union([t.String(), t.Null()]),
  source: t.Optional(t.Union([t.String(), t.Null()])),
  compiledHtml: t.Optional(t.Union([t.String(), t.Null()])),
  compiledText: t.Optional(t.Union([t.String(), t.Null()])),
  variableSchema: t.Union([t.Array(VARIABLE_SCHEMA_ENTRY), t.Null()], {
    description:
      "One entry per variable in the stored HTML; null when the schema is unknown for this template",
  }),
});

const CONFLICT_RESPONSE = t.Object({
  error: t.String(),
  message: t.String(),
});

const PATCH_CONFLICT_RESPONSE = t.Object({
  error: t.String(),
  message: t.String(),
  lastEditedFrom: t.Union([t.String(), t.Null()]),
  updatedAt: t.String(),
});

// ── Shared read path (id, org-scoped) ────────────────────────────────────

const DETAIL_COLUMNS = {
  id: template.id,
  name: template.name,
  description: template.description,
  subject: template.subject,
  previewText: template.previewText,
  emailType: template.emailType,
  channel: template.channel,
  status: template.status,
  slug: template.slug,
  publishedAt: template.publishedAt,
  createdAt: template.createdAt,
  updatedAt: template.updatedAt,
  source: template.source,
  sourceHash: template.sourceHash,
  variables: template.variables,
  compiledHtml: template.compiledHtml,
  compiledText: template.compiledText,
  lastEditedFrom: template.lastEditedFrom,
  sesTemplateName: template.sesTemplateName,
  content: template.content,
  // Read by publish with compiledHtml, for markPublished; not in responses.
  bundleHash: template.bundleHash,
  variableSchema: template.variableSchema,
  // Read by publish to word a refused publish; not in responses.
  pushedFromCli: template.pushedFromCli,
} as const;

const COMPILES_NOTE =
  "The API compiles the source with the template engine when it can; pass compiledHtml/compiledText for templates that import files the server doesn't have.";

type DetailRow = Awaited<ReturnType<typeof findOrgTemplate>>;

async function findOrgTemplate(id: string, organizationId: string) {
  const [row] = await db
    .select(DETAIL_COLUMNS)
    .from(template)
    .where(
      and(eq(template.id, id), eq(template.organizationId, organizationId))
    )
    .limit(1);
  return row ?? null;
}

type LabelledEntry = TemplateVariableSchemaEntry & { label?: string };

/**
 * The stored schema with each entry's `label` from the org's
 * `template_variable` row of the same name. No query for a null or empty
 * schema.
 */
async function withVariableLabels(
  schema: TemplateVariableSchemaEntry[] | null,
  organizationId: string
): Promise<LabelledEntry[] | null> {
  if (schema === null || schema.length === 0) {
    return schema;
  }
  const names = [...new Set(schema.map((e) => e.name))];
  const rows = await db
    .select({ name: templateVariable.name, label: templateVariable.label })
    .from(templateVariable)
    .where(
      and(
        eq(templateVariable.organizationId, organizationId),
        inArray(templateVariable.name, names)
      )
    );
  const labels = new Map(rows.map((r) => [r.name, r.label]));
  return schema.map((e) => {
    const label = labels.get(e.name);
    return label === undefined ? e : { ...e, label };
  });
}

function toDetailResponse(
  row: NonNullable<DetailRow>,
  includeSource: boolean,
  variableSchema: LabelledEntry[] | null
) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    subject: row.subject,
    previewText: row.previewText,
    emailType: row.emailType,
    channel: row.channel,
    status: row.status,
    slug: row.slug,
    publishedAt: row.publishedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    sourceHash: row.sourceHash,
    variables: row.variables ?? [],
    lastEditedFrom: row.lastEditedFrom,
    variableSchema,
    ...(includeSource
      ? {
          source: row.source,
          compiledHtml: row.compiledHtml,
          compiledText: row.compiledText,
        }
      : {}),
  };
}

function toListItem(row: {
  id: string;
  name: string;
  description: string | null;
  subject: string | null;
  previewText: string | null;
  emailType: string;
  channel: string;
  status: string;
  slug: string | null;
  publishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    subject: row.subject,
    previewText: row.previewText,
    emailType: row.emailType,
    channel: row.channel,
    status: row.status,
    slug: row.slug,
    publishedAt: row.publishedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// ── Delete helpers ───────────────────────────────────────────────────────

const DELETE_CONFLICT_RESPONSE = t.Object({
  error: t.String(),
  blockingIds: t.Array(t.String(), {
    description:
      "Template ids that a draft, scheduled, queued or processing broadcast, or an enabled workflow, uses",
  }),
});

const DELETE_SINGLE_RESPONSE = t.Object({
  success: t.Literal(true),
  id: t.String(),
});

const DELETE_BULK_RESPONSE = t.Object({
  deleted: t.Number({ description: "Number of templates deleted" }),
  notFound: t.Array(t.String(), {
    description:
      "Ids that are not templates of this organization (skipped, nothing deleted for them)",
  }),
});

function deleteConflictBody(blockers: TemplateBlocker[]) {
  const blockingIds = [...new Set(blockers.map((b) => b.templateId))];
  const shown = blockers.slice(0, 5).map(describeBlocker).join(", ");
  const more = blockers.length > 5 ? ` and ${blockers.length - 5} more` : "";
  return {
    error: `Cannot delete: still in use by ${shown}${more}. Nothing was deleted. Point each draft broadcast that uses it at another template, or clear its template. Wait for or cancel each scheduled, queued or processing broadcast that uses it. Pause each enabled workflow in the dashboard, or, for a workflow defined in code, remove the template from its steps and run \`wraps email workflows push\` again (if the push reports a dashboard edit, ask the user before using \`--force\`, which overwrites those edits). Then retry.`,
    blockingIds,
  };
}

export const templatesRoutes = createAuthenticatedRoutes("/v1/templates")
  .use(rateLimitMiddleware)
  .get(
    "/",
    async (ctx) => {
      const gate = await requirePermission(ctx, "templates", ["read"]);
      if (!gate.ok) {
        return gate.body;
      }
      const authContext = getAuth(ctx);
      const { cursor, status, channel, search } = ctx.query;
      const limit = ctx.query.limit ?? 20;

      const conditions = [
        eq(template.organizationId, authContext.organizationId),
      ];
      if (status) {
        conditions.push(eq(template.status, status));
      }
      if (channel) {
        conditions.push(eq(template.channel, channel));
      }
      if (search) {
        conditions.push(ilike(template.name, `%${escapeIlike(search)}%`));
      }
      const decoded = parseCursorParam(cursor, ctx.set);
      if (decoded) {
        const keyset = or(
          lt(template.updatedAt, decoded.createdAt),
          and(
            eq(template.updatedAt, decoded.createdAt),
            lt(template.id, decoded.id)
          )
        );
        if (keyset) {
          conditions.push(keyset);
        }
      }

      // biome-ignore lint/plugin: conditions' first entry is always the org predicate built above — the org-scope plugin can't trace it through the spread.
      const rows = await db
        .select({
          id: template.id,
          name: template.name,
          description: template.description,
          subject: template.subject,
          previewText: template.previewText,
          emailType: template.emailType,
          channel: template.channel,
          status: template.status,
          slug: template.slug,
          publishedAt: template.publishedAt,
          createdAt: template.createdAt,
          updatedAt: template.updatedAt,
        })
        .from(template)
        .where(and(...conditions))
        .orderBy(desc(template.updatedAt), desc(template.id))
        .limit(limit + 1);

      const hasNextPage = rows.length > limit;
      const page = hasNextPage ? rows.slice(0, limit) : rows;
      const last = page.at(-1);
      const nextCursor =
        hasNextPage && last ? encodeCursor(last.updatedAt, last.id) : null;

      return { data: page.map(toListItem), nextCursor };
    },
    {
      query: t.Object({
        limit: t.Optional(t.Number({ default: 20, minimum: 1, maximum: 100 })),
        cursor: t.Optional(t.String()),
        status: t.Optional(
          t.Union([
            t.Literal("DRAFT"),
            t.Literal("PUBLISHED"),
            t.Literal("ARCHIVED"),
          ])
        ),
        channel: t.Optional(t.Union([t.Literal("email"), t.Literal("sms")])),
        search: t.Optional(t.String({ maxLength: 200 })),
      }),
      response: {
        403: errorResponse,
        200: t.Object({
          data: t.Array(LIST_ITEM),
          nextCursor: t.Union([t.String(), t.Null()]),
        }),
      },
      detail: {
        tags: ["templates"],
        summary: "List templates",
        description:
          "Lists templates for the organization, paginated (cursor-based) and optionally filtered by status, channel, or a name search. Never returns source, content, compiledHtml, compiledText, createdBy, or lastEditedBy — use GET /:id for the full record.",
      },
    }
  )
  .get(
    "/:id",
    async (ctx) => {
      const gate = await requirePermission(ctx, "templates", ["read"]);
      if (!gate.ok) {
        return gate.body;
      }
      const authContext = getAuth(ctx);
      const { params, query, set } = ctx;

      const row = await findOrgTemplate(params.id, authContext.organizationId);
      if (!row) {
        set.status = 404;
        throw new Error("Template not found");
      }

      const includeSource = query.source ?? true;
      return toDetailResponse(
        row,
        includeSource,
        await withVariableLabels(row.variableSchema, authContext.organizationId)
      );
    },
    {
      params: t.Object({ id: t.String({ maxLength: 36 }) }),
      query: t.Object({
        source: t.Optional(t.Boolean({ default: true })),
      }),
      response: { 200: DETAIL_ITEM, 403: errorResponse },
      detail: {
        tags: ["templates"],
        summary: "Get a template",
        description:
          "Returns full template detail, org-scoped. `source=false` omits source, compiledHtml, and compiledText — sourceHash is still returned so a caller can tell whether the source changed.",
      },
    }
  )
  .post(
    "/",
    async (ctx) => {
      const gate = await requirePermission(ctx, "templates", ["write"]);
      if (!gate.ok) {
        return gate.body;
      }
      const authContext = getAuth(ctx);
      const { body, set } = ctx;

      if (
        body.slug &&
        (await slugTakenInOrg(body.slug, authContext.organizationId))
      ) {
        set.status = 409;
        return { error: "conflict", message: "slug already exists" };
      }

      const channel = body.channel ?? "email";
      const created = await createTemplate(
        templateStoreContext(authContext, "api"),
        {
          name: body.name,
          slug: body.slug ?? null,
          description: body.description ?? null,
          subject: body.subject ?? null,
          previewText: body.previewText ?? null,
          emailType: body.emailType ?? "marketing",
          channel,
          content: channel === "sms" ? { type: "doc", content: [] } : {},
          source: body.source ?? null,
          compiledHtml: body.compiledHtml ?? null,
          compiledText: body.compiledText ?? null,
          variables: (body.variables ?? []) as Record<string, unknown>[],
        }
      );
      const id = created.id;

      await trackFirstResourceCreated(
        authContext.organizationId,
        "template",
        activationSourceFromRequest(ctx.request, "api"),
        authContext.userId,
        body.name
      );

      const row = (await findOrgTemplate(
        id,
        authContext.organizationId
      )) as NonNullable<DetailRow>;
      set.status = 201;
      return toDetailResponse(
        row,
        true,
        await withVariableLabels(row.variableSchema, authContext.organizationId)
      );
    },
    {
      body: t.Object({
        name: t.String({ minLength: 1, maxLength: 200 }),
        slug: t.Optional(t.String({ pattern: "^[a-z0-9-]{1,100}$" })),
        subject: t.Optional(t.String()),
        previewText: t.Optional(t.String()),
        description: t.Optional(t.String()),
        emailType: t.Optional(
          t.Union([t.Literal("marketing"), t.Literal("transactional")])
        ),
        channel: t.Optional(t.Union([t.Literal("email"), t.Literal("sms")])),
        source: t.Optional(t.String({ description: "React Email TSX source" })),
        compiledHtml: t.Optional(t.String()),
        compiledText: t.Optional(t.String()),
        variables: t.Optional(
          t.Array(
            t.Object({
              name: t.String(),
              fallback: t.Optional(t.String()),
            })
          )
        ),
      }),
      response: {
        201: DETAIL_ITEM,
        403: errorResponse,
        409: CONFLICT_RESPONSE,
      },
      detail: {
        tags: ["templates"],
        summary: "Create a template",
        description: `Creates a DRAFT template, always in react-email format. ${COMPILES_NOTE} Publish refuses a template with no compiledHtml.`,
      },
    }
  )
  .patch(
    "/:id",
    async (ctx) => {
      const gate = await requirePermission(ctx, "templates", ["write"]);
      if (!gate.ok) {
        return gate.body;
      }
      const authContext = getAuth(ctx);
      const { params, body, set } = ctx;

      const existing = await findOrgTemplate(
        params.id,
        authContext.organizationId
      );
      if (!existing) {
        set.status = 404;
        throw new Error("Template not found");
      }

      if (body.ifUnmodifiedSince) {
        const ifUnmodifiedSince = new Date(body.ifUnmodifiedSince);
        if (existing.updatedAt.getTime() > ifUnmodifiedSince.getTime()) {
          set.status = 409;
          return {
            error: "conflict",
            message: "Template was modified after ifUnmodifiedSince",
            lastEditedFrom: existing.lastEditedFrom,
            updatedAt: existing.updatedAt.toISOString(),
          };
        }
      }

      const result = await patchTemplate(
        templateStoreContext(authContext, "api"),
        {
          id: params.id,
          fields: {
            name: body.name,
            description: body.description,
            subject: body.subject,
            previewText: body.previewText,
            emailType: body.emailType,
            channel: body.channel,
            compiledHtml: body.compiledHtml,
            compiledText: body.compiledText,
            variables: body.variables as Record<string, unknown>[] | undefined,
          },
          source: body.source,
          ifMatch: body.ifMatch,
        }
      );
      if (result.kind === "not_found") {
        set.status = 404;
        throw new Error("Template not found");
      }
      if (result.kind === "conflict") {
        set.status = 409;
        return {
          error: "conflict",
          message: "Template source changed since ifMatch",
          lastEditedFrom: result.current.lastEditedFrom,
          updatedAt: result.current.updatedAt.toISOString(),
        };
      }

      const row = (await findOrgTemplate(
        params.id,
        authContext.organizationId
      )) as NonNullable<DetailRow>;
      return toDetailResponse(
        row,
        true,
        await withVariableLabels(row.variableSchema, authContext.organizationId)
      );
    },
    {
      params: t.Object({ id: t.String({ maxLength: 36 }) }),
      body: t.Object({
        name: t.Optional(t.String({ minLength: 1, maxLength: 200 })),
        subject: t.Optional(t.String()),
        previewText: t.Optional(t.String()),
        description: t.Optional(t.String()),
        emailType: t.Optional(
          t.Union([t.Literal("marketing"), t.Literal("transactional")])
        ),
        channel: t.Optional(t.Union([t.Literal("email"), t.Literal("sms")])),
        source: t.Optional(t.String({ description: "React Email TSX source" })),
        compiledHtml: t.Optional(t.String()),
        compiledText: t.Optional(t.String()),
        variables: t.Optional(
          t.Array(
            t.Object({
              name: t.String(),
              fallback: t.Optional(t.String()),
            })
          )
        ),
        ifUnmodifiedSince: t.Optional(
          t.String({
            format: "date-time",
            description:
              "Optimistic-concurrency guard. When present and the stored updatedAt is later, the update is rejected with 409 instead of overwriting.",
          })
        ),
        ifMatch: t.Optional(
          t.Union([t.String(), t.Null()], {
            description:
              'The sourceHash you last read. When present and the stored source\'s hash differs, the update is rejected with 409 (message "Template source changed since ifMatch") instead of overwriting. "empty" succeeds only while the template has no source (use it for the first write to a template created without one). Null or absent: last write wins.',
          })
        ),
      }),
      response: {
        200: DETAIL_ITEM,
        403: errorResponse,
        409: PATCH_CONFLICT_RESPONSE,
      },
      detail: {
        tags: ["templates"],
        summary: "Update a template",
        description: `Partial update, org-scoped. Last-write-wins unless ifMatch (the sourceHash you last read) or ifUnmodifiedSince is sent. When source changes, a new templateVersion row is written (skipped if the source is unchanged from the latest version). ${COMPILES_NOTE}`,
      },
    }
  )
  .post(
    "/:id/publish",
    async (ctx) => {
      const gate = await requirePermission(ctx, "templates", ["publish"]);
      if (!gate.ok) {
        return gate.body;
      }
      const authContext = getAuth(ctx);
      const { params, body, set } = ctx;

      // 1. Load the template, org-scoped.
      const tmpl = await findOrgTemplate(params.id, authContext.organizationId);
      if (!tmpl) {
        set.status = 404;
        throw new Error("Template not found");
      }

      // 2. Subject is required to publish.
      if (!tmpl.subject) {
        set.status = 400;
        throw new Error(
          "Template subject is required for publishing. Please set a subject line."
        );
      }

      // 3. Pick the AWS account (explicit, org-scoped, or the org's only one).
      let account: { id: string; region: string } | undefined;
      if (body?.awsAccountId) {
        const [row] = await db
          .select({ id: awsAccount.id, region: awsAccount.region })
          .from(awsAccount)
          .where(
            and(
              eq(awsAccount.id, body.awsAccountId),
              eq(awsAccount.organizationId, authContext.organizationId)
            )
          )
          .limit(1);
        if (!row) {
          set.status = 404;
          throw new Error("AWS account not found");
        }
        account = row;
      } else {
        const [row] = await db
          .select({ id: awsAccount.id, region: awsAccount.region })
          .from(awsAccount)
          .where(eq(awsAccount.organizationId, authContext.organizationId))
          .limit(1);
        if (!row) {
          set.status = 400;
          throw new Error(
            "No AWS account connected. Please connect an AWS account first."
          );
        }
        account = row;
      }

      // 4. compiledHtml is required — cheap checks before assuming the role.
      if (!tmpl.compiledHtml) {
        set.status = 400;
        throw new Error(
          "Template must be compiled before publishing. Provide compiledHtml."
        );
      }

      const credentials = await getCredentials(
        account.id,
        authContext.organizationId
      );

      // 5. Transform variables for SES compatibility.
      const rawHtml = tmpl.compiledHtml;
      const rawText = tmpl.compiledText ?? toPlainText(rawHtml);
      const sesHtml = transformVariablesForSes(rawHtml);
      // normalizePlainTextForSes: html-to-text uppercases heading content,
      // corrupting {{#if firstName}} into {{#IF FIRSTNAME}} — SES rejects the
      // text part at send time.
      const sesText = transformVariablesForSes(
        normalizePlainTextForSes(rawText, rawHtml)
      );
      const sesSubject = transformVariablesForSes(tmpl.subject);

      // 6. Generate the SES template name. After a rename the old SES
      // template stays where it is (sends may still use it), and so does its
      // claim.
      const sesTemplateName = generateSESTemplateName(tmpl.id, tmpl.name);
      if (tmpl.sesTemplateName && tmpl.sesTemplateName !== sesTemplateName) {
        log.info("Template publish: previous SES template left in place", {
          organizationId: authContext.organizationId,
          templateId: tmpl.id,
          previousSesTemplateName: tmpl.sesTemplateName,
          sesTemplateName,
        });
      }

      // 7. Create the SES template, or update it if Wraps holds a claim on
      // this name in this account and region. Record the claim as soon as
      // our Create succeeds, before anything else can fail.
      const target = {
        organizationId: authContext.organizationId,
        awsAccountId: account.id,
        region: account.region,
        templateName: sesTemplateName,
      };
      let outcome: "created" | "updated";
      try {
        outcome = await upsertSESTemplate(
          credentials,
          account.region,
          {
            templateName: sesTemplateName,
            subject: sesSubject,
            htmlPart: sesHtml,
            textPart: sesText,
          },
          { mayUpdate: () => maySesTemplateBeUpdated(target) }
        );
      } catch (error) {
        if (error instanceof SESTemplateNotOwnedError) {
          set.status = 409;
          throw new Error(sesTemplateRefusalMessage(error, tmpl));
        }
        throw error;
      }
      if (outcome === "created") {
        await recordSesTemplateCreated({ ...target, templateId: tmpl.id });
      }

      // 8. Update the row. SES already succeeded — DB is the source of truth.
      const now = new Date();
      await markPublished(templateStoreContext(authContext, "api"), {
        id: params.id,
        // The bundle whose HTML went to SES, read with it in step 1.
        bundleHash: tmpl.bundleHash,
        fields: {
          status: "PUBLISHED",
          sesTemplateName,
          publishedAt: now,
          compiledHtml: sesHtml,
          compiledText: sesText,
          updatedAt: now,
        },
      });

      return {
        success: true,
        sesTemplateName,
        publishedAt: now.toISOString(),
      };
    },
    {
      params: t.Object({ id: t.String({ maxLength: 36 }) }),
      body: t.Optional(
        t.Object({
          awsAccountId: t.Optional(
            t.String({ description: "AWS account row id", maxLength: 36 })
          ),
        })
      ),
      response: {
        200: t.Object({
          success: t.Boolean(),
          sesTemplateName: t.String(),
          publishedAt: t.String(),
        }),
        403: errorResponse,
        409: errorResponse,
      },
      detail: {
        tags: ["templates"],
        summary: "Publish a template to SES",
        description: `Creates the SES email template for this template's compiledHtml/compiledText, then marks it PUBLISHED. Requires compiledHtml. Wraps updates an existing SES template of that name only if Wraps created it in that AWS account and region; otherwise the request is refused with 409 and SES is left unchanged (rename the template, or push it again with the CLI if it was pushed from there). After a rename, the SES template under the old name is left in place. ${COMPILES_NOTE}`,
      },
    }
  )
  .post(
    "/:id/duplicate",
    async (ctx) => {
      const gate = await requirePermission(ctx, "templates", ["write"]);
      if (!gate.ok) {
        return gate.body;
      }
      const authContext = getAuth(ctx);
      const { params, set } = ctx;

      const duplicate = await duplicateTemplate(
        templateStoreContext(authContext, "api"),
        {
          id: params.id,
          copy: (original) => ({
            name: `${original.name} (Copy)`,
            description: original.description,
            subject: original.subject,
            emailType: original.emailType,
            channel: original.channel,
            previewText: original.previewText,
            content: original.content,
            variables: original.variables,
            testData: original.testData,
            source: original.source,
            sourceFormat: original.sourceFormat,
            aiGenerated: original.aiGenerated,
          }),
        }
      );
      if (!duplicate) {
        set.status = 404;
        throw new Error("Template not found");
      }
      const id = duplicate.id;

      const row = (await findOrgTemplate(
        id,
        authContext.organizationId
      )) as NonNullable<DetailRow>;
      set.status = 201;
      return toDetailResponse(
        row,
        true,
        await withVariableLabels(row.variableSchema, authContext.organizationId)
      );
    },
    {
      params: t.Object({ id: t.String({ maxLength: 36 }) }),
      response: { 201: DETAIL_ITEM, 403: errorResponse },
      detail: {
        tags: ["templates"],
        summary: "Duplicate a template",
        description: `Copies name (with " (Copy)" appended), content, and channel/previewText (the dashboard's duplicate route omits these two — fixed here). slug, sesTemplateName, and publishedAt are never copied; the duplicate is always a DRAFT. ${COMPILES_NOTE}`,
      },
    }
  )
  .delete(
    "/:id",
    async (ctx) => {
      const gate = await requirePermission(ctx, "templates", ["delete"]);
      if (!gate.ok) {
        return gate.body;
      }
      const authContext = getAuth(ctx);
      const { params, query, set, request } = ctx;

      if (query.confirm !== "true") {
        set.status = 400;
        return { error: DELETE_CONFIRM_REQUIRED };
      }

      const result = await deleteTemplates({
        organizationId: authContext.organizationId,
        userId: gate.userId,
        ids: [params.id],
        resourceId: params.id,
        ipAddress: auditIp(request),
        userAgent: request.headers.get("user-agent"),
      });

      if (result.kind === "blocked") {
        set.status = 409;
        return deleteConflictBody(result.blockers);
      }
      if (result.deleted.length === 0) {
        set.status = 404;
        return { error: "Template not found" };
      }
      return { success: true as const, id: params.id };
    },
    {
      params: t.Object({ id: t.String({ maxLength: 36 }) }),
      query: t.Object({
        confirm: t.Optional(
          t.String({ description: "Must be the string true" })
        ),
      }),
      response: {
        200: DELETE_SINGLE_RESPONSE,
        400: errorResponse,
        403: errorResponse,
        404: errorResponse,
        409: DELETE_CONFLICT_RESPONSE,
      },
      detail: {
        tags: ["templates"],
        summary: "Delete a template",
        description:
          "Deletes one template, org-scoped, along with its versions. Destructive: pass confirm=true, or the request is refused with 400 before anything changes. Refused with 409 (and nothing deleted) while a draft, scheduled, queued or processing broadcast (a paused broadcast counts as processing), or an enabled workflow (a send_email or send_sms step, or a cascade channel), still uses the template; blockingIds lists the template ids that are blocked. Completed, failed and cancelled broadcasts, and draft, paused and archived workflows, do not block. A published SES copy is removed best-effort, only from the AWS accounts where Wraps has a record of creating it; any other SES template of that name is left in place. Requires templates delete permission (campaigns:write for API keys).",
      },
    }
  )
  .delete(
    "/",
    async (ctx) => {
      const gate = await requirePermission(ctx, "templates", ["delete"]);
      if (!gate.ok) {
        return gate.body;
      }
      const authContext = getAuth(ctx);
      const { body, query, set, request } = ctx;

      if (query.confirm !== "true") {
        set.status = 400;
        return { error: DELETE_CONFIRM_REQUIRED };
      }
      if (body.ids.length === 0) {
        set.status = 400;
        return { error: "No template IDs provided" };
      }
      if (body.ids.length > 100) {
        set.status = 400;
        return { error: "Maximum 100 templates can be deleted at once" };
      }

      const ids = [...new Set(body.ids)];
      const result = await deleteTemplates({
        organizationId: authContext.organizationId,
        userId: gate.userId,
        ids,
        resourceId: null,
        ipAddress: auditIp(request),
        userAgent: request.headers.get("user-agent"),
      });

      if (result.kind === "blocked") {
        set.status = 409;
        return deleteConflictBody(result.blockers);
      }

      const deletedIds = new Set(result.deleted.map((row) => row.id));
      return {
        deleted: deletedIds.size,
        notFound: ids.filter((id) => !deletedIds.has(id)),
      };
    },
    {
      query: t.Object({
        confirm: t.Optional(
          t.String({ description: "Must be the string true" })
        ),
      }),
      body: t.Object({
        ids: t.Array(t.String({ maxLength: 36 }), {
          description: "Template IDs to delete (1-100)",
        }),
      }),
      response: {
        200: DELETE_BULK_RESPONSE,
        400: errorResponse,
        403: errorResponse,
        409: DELETE_CONFLICT_RESPONSE,
      },
      detail: {
        tags: ["templates"],
        summary: "Bulk delete templates",
        description:
          "Deletes up to 100 templates in one request (body { ids }), org-scoped. Destructive: pass confirm=true, or the request is refused with 400. All-or-nothing: if any template is still used by a draft, scheduled, queued or processing broadcast, or an enabled workflow, the whole request returns 409 with blockingIds and deletes nothing. Ids that are not templates of this organization are listed in notFound and skipped. Requires templates delete permission (campaigns:write for API keys).",
      },
    }
  );
