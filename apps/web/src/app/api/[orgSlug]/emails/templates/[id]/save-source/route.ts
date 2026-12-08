import { auth } from "@wraps/auth";
import { auditLog, db, template } from "@wraps/db";
import { saveTemplateSource } from "@wraps/template-store";
import { and, eq } from "drizzle-orm";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireRoutePermission } from "@/app/api/shared/route-permission";
import { auditLogEntry, getAuditContext } from "@/lib/audit";
import { createRequestLogger } from "@/lib/logger";
import { getOrganizationWithMembership } from "@/lib/organization";
import { templateStoreContext } from "@/lib/template-compiler";

const saveSourceSchema = z
  .object({
    source: z.string().min(1),
    compiledHtml: z.string().min(1),
    compiledText: z.string().optional().default(""),
    variables: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .default([]),
    testData: z.record(z.string(), z.unknown()).optional().default({}),
    /**
     * The sourceHash the editor last loaded. When present and the stored
     * source has moved on, the save is refused with 409. `"empty"`
     * (`IF_MATCH_EMPTY` from `@wraps/template-store/if-match`) means the
     * editor loaded no source: the save is refused with 409 once a source
     * exists. Null or absent keeps last-write-wins.
     */
    ifMatch: z.string().nullable().optional(),
  })
  .strict();

type RouteContext = {
  params: Promise<{
    orgSlug: string;
    id: string;
  }>;
};

// POST /api/[orgSlug]/emails/templates/[id]/save-source - Save edited source + compiled output
export async function POST(request: Request, context: RouteContext) {
  const { orgSlug, id } = await context.params;
  const log = createRequestLogger({
    path: `/api/${orgSlug}/emails/templates/${id}/save-source`,
    method: "POST",
    orgSlug,
  });

  try {
    // Authenticate user
    const session = await auth.api.getSession({
      headers: await headers(),
    });

    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Verify organization membership
    const orgWithMembership = await getOrganizationWithMembership(
      orgSlug,
      session.user.id
    );

    if (!orgWithMembership) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const denied = requireRoutePermission(
      orgWithMembership.userRole,
      "templates",
      ["write"]
    );
    if (denied) return denied;

    // Verify template exists and is a code template
    const existing = await db.query.template.findFirst({
      where: and(
        eq(template.id, id),
        eq(template.organizationId, orgWithMembership.id)
      ),
      columns: { id: true, sourceFormat: true },
    });

    if (!existing) {
      return NextResponse.json(
        { error: "Template not found" },
        { status: 404 }
      );
    }

    if (existing.sourceFormat !== "react-email") {
      return NextResponse.json(
        { error: "Only react-email templates can be saved via this endpoint" },
        { status: 400 }
      );
    }

    const rawBody = await request.json();
    const parsed = saveSourceSchema.safeParse(rawBody);

    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid request body", details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const { source, compiledHtml, compiledText, variables, testData, ifMatch } =
      parsed.data;

    // Reject oversized testData payloads (DoS protection — the column is
    // jsonb with no built-in size limit and the schema accepts any shape).
    const TEST_DATA_MAX_BYTES = 64 * 1024;
    if (JSON.stringify(testData).length > TEST_DATA_MAX_BYTES) {
      return NextResponse.json(
        { error: "testData exceeds the 64KB limit" },
        { status: 413 }
      );
    }

    const auditCtx = await getAuditContext();

    // The store compiles the source when it can (the engine's output then
    // replaces the editor's), sets sourceHash, enforces ifMatch and writes
    // a version row when the source changed; the audit row joins its
    // transaction.
    const result = await db.transaction(async (tx) => {
      const saved = await saveTemplateSource(
        templateStoreContext({
          organizationId: orgWithMembership.id,
          userId: session.user.id,
          db: tx,
          log,
        }),
        {
          id,
          source,
          compiledHtml,
          compiledText,
          variables: variables as Record<string, unknown>[],
          testData,
          ifMatch,
        }
      );
      if (saved.kind !== "ok") {
        return saved;
      }
      await tx.insert(auditLog).values(
        auditLogEntry(auditCtx, {
          organizationId: orgWithMembership.id,
          actorId: session.user.id,
          actorEmail: session.user.email,
          action: "template.updated",
          resource: "template",
          resourceId: id,
          metadata: {
            templateId: id,
            name: saved.template.name,
            via: "code-editor",
          },
        })
      );
      return saved;
    });

    if (result.kind === "conflict") {
      return NextResponse.json(
        {
          error: "conflict",
          sourceHash: result.current.sourceHash,
          updatedAt: result.current.updatedAt.toISOString(),
          lastEditedFrom: result.current.lastEditedFrom,
        },
        { status: 409 }
      );
    }
    const updated = result.kind === "ok" ? result.template : null;

    if (!updated) {
      return NextResponse.json(
        { error: "Template not found" },
        { status: 404 }
      );
    }

    return NextResponse.json({
      success: true,
      template: updated,
    });
  } catch (error) {
    log.error({ err: error }, "Failed to save template source");
    return NextResponse.json(
      { error: "Failed to save template source" },
      { status: 500 }
    );
  }
}
