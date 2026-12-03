import { auth } from "@wraps/auth";
import { auditLog, db } from "@wraps/db";
import { duplicateTemplate } from "@wraps/template-store";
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
  }>;
};

// POST /api/[orgSlug]/emails/templates/[id]/duplicate - Duplicate template
export async function POST(_request: Request, context: RouteContext) {
  try {
    const { orgSlug, id } = await context.params;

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

    // Create duplicate + write audit log in one transaction. The store
    // compiles the copy's source when it can and sets its hashes; this
    // route's copied field set is unchanged (it still omits channel and
    // previewText, unlike the API's duplicate).
    const duplicated = await db.transaction(async (tx) => {
      const r = await duplicateTemplate(
        templateStoreContext({
          organizationId: orgWithMembership.id,
          userId: session.user.id,
          db: tx,
        }),
        {
          id,
          copy: (original) => ({
            name: `${original.name} (Copy)`,
            description: original.description,
            subject: original.subject,
            emailType: original.emailType,
            content: original.content,
            variables: original.variables,
            testData: original.testData,
            source: original.source,
            sourceFormat: original.sourceFormat,
            aiGenerated: original.aiGenerated,
          }),
        }
      );
      if (!r) {
        return null;
      }

      await tx.insert(auditLog).values(
        auditLogEntry(auditCtx, {
          organizationId: orgWithMembership.id,
          actorId: session.user.id,
          actorEmail: session.user.email,
          action: "template.duplicated",
          resource: "template",
          resourceId: id,
          metadata: { originalTemplateId: id, newTemplateId: r.id },
        })
      );

      return r;
    });

    if (!duplicated) {
      return NextResponse.json(
        { error: "Template not found" },
        { status: 404 }
      );
    }

    return NextResponse.json(duplicated, { status: 201 });
  } catch (error) {
    const orgSlug = (await context.params).orgSlug;
    const log = createRequestLogger({
      path: "/api/[orgSlug]/emails/templates/[id]/duplicate",
      method: "POST",
      orgSlug,
    });
    log.error({ err: error }, "Error duplicating template");
    return NextResponse.json(
      { error: "Failed to duplicate template" },
      { status: 500 }
    );
  }
}
