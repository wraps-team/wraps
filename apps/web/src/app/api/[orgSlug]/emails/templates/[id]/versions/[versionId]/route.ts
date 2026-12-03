import { auth } from "@wraps/auth";
import { auditLog, db, template, templateVersion } from "@wraps/db";
import { restoreTemplateVersion } from "@wraps/template-store";
import { and, eq } from "drizzle-orm";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { requireRoutePermission } from "@/app/api/shared/route-permission";
import { auditLogEntry, getAuditContext } from "@/lib/audit";
import { createRequestLogger } from "@/lib/logger";
import { getOrganizationWithMembership } from "@/lib/organization";
import { templateStoreContext } from "@/lib/template-compiler";

type RouteContext = {
  params: Promise<{
    orgSlug: string;
    id: string;
    versionId: string;
  }>;
};

// GET /api/[orgSlug]/emails/templates/[id]/versions/[versionId] - Get single version
export async function GET(_request: Request, context: RouteContext) {
  try {
    const { orgSlug, id, versionId } = await context.params;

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

    // Verify template exists and belongs to org
    const existingTemplate = await db.query.template.findFirst({
      where: and(
        eq(template.id, id),
        eq(template.organizationId, orgWithMembership.id)
      ),
      columns: { id: true },
    });

    if (!existingTemplate) {
      return NextResponse.json(
        { error: "Template not found" },
        { status: 404 }
      );
    }

    // Get version
    const version = await db.query.templateVersion.findFirst({
      where: and(
        eq(templateVersion.id, versionId),
        eq(templateVersion.templateId, id)
      ),
      with: {
        createdByUser: {
          columns: {
            id: true,
            name: true,
            image: true,
          },
        },
      },
    });

    if (!version) {
      return NextResponse.json({ error: "Version not found" }, { status: 404 });
    }

    return NextResponse.json(version);
  } catch (error) {
    const orgSlug = (await context.params).orgSlug;
    const log = createRequestLogger({
      path: "/api/[orgSlug]/emails/templates/[id]/versions/[versionId]",
      method: "GET",
      orgSlug,
    });
    log.error({ err: error }, "Error fetching version");
    return NextResponse.json(
      { error: "Failed to fetch version" },
      { status: 500 }
    );
  }
}

// POST /api/[orgSlug]/emails/templates/[id]/versions/[versionId] - Restore to this version
export async function POST(_request: Request, context: RouteContext) {
  try {
    const { orgSlug, id, versionId } = await context.params;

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

    const auditCtx = await getAuditContext();

    // The store resolves the template under the org first, reads the version
    // through it, and writes the backup row, the restored template (with a
    // fresh sourceHash and compiledText) and the "Restored from" row; the
    // audit row joins its transaction.
    const result = await db.transaction(async (tx) => {
      const restored = await restoreTemplateVersion(
        templateStoreContext({
          organizationId: orgWithMembership.id,
          userId: session.user.id,
          db: tx,
        }),
        { id, versionId }
      );
      if (restored.kind !== "ok") {
        return restored;
      }

      await tx.insert(auditLog).values(
        auditLogEntry(auditCtx, {
          organizationId: orgWithMembership.id,
          actorId: session.user.id,
          actorEmail: session.user.email,
          action: "template.version_restored",
          resource: "template",
          resourceId: id,
          metadata: {
            templateId: id,
            restoredFromVersion: restored.restoredFromVersion,
          },
        })
      );

      return restored;
    });

    if (result.kind === "template_not_found") {
      return NextResponse.json(
        { error: "Template not found" },
        { status: 404 }
      );
    }
    if (result.kind === "version_not_found") {
      return NextResponse.json({ error: "Version not found" }, { status: 404 });
    }

    return NextResponse.json({
      success: true,
      template: result.template,
      restoredFromVersion: result.restoredFromVersion,
    });
  } catch (error) {
    const orgSlug = (await context.params).orgSlug;
    const log = createRequestLogger({
      path: "/api/[orgSlug]/emails/templates/[id]/versions/[versionId]",
      method: "POST",
      orgSlug,
    });
    log.error({ err: error }, "Error restoring version");
    return NextResponse.json(
      { error: "Failed to restore version" },
      { status: 500 }
    );
  }
}
