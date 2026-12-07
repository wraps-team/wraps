import { toPlainText } from "@react-email/render";
import { auth } from "@wraps/auth";
import {
  auditLog,
  awsAccount,
  db,
  deleteSesTemplateClaims,
  findSesTemplateClaims,
  isCreatedByWraps,
  maySesTemplateBeUpdated,
  recordSesTemplateCreated,
  template,
} from "@wraps/db";
import {
  deleteSESTemplate,
  generateSESTemplateName,
  SESTemplateNotOwnedError,
  sesTemplateRefusalMessage,
  transformVariablesForSes,
  upsertSESTemplate,
} from "@wraps/email";
import { normalizePlainTextForSes } from "@wraps/template-render";
import { markPublished, markUnpublished } from "@wraps/template-store";
import { and, eq } from "drizzle-orm";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { requireRoutePermission } from "@/app/api/shared/route-permission";
import { auditLogEntry, getAuditContext } from "@/lib/audit";
import { getOrAssumeRole } from "@/lib/aws/credential-cache";
import { createRequestLogger } from "@/lib/logger";
import { getOrganizationWithMembership } from "@/lib/organization";
import { templateStoreContext } from "@/lib/template-compiler";

type RouteContext = {
  params: Promise<{
    orgSlug: string;
    id: string;
  }>;
};

// POST /api/[orgSlug]/emails/templates/[id]/publish - Publish template to SES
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
      ["publish"]
    );
    if (denied) return denied;

    // Fetch template
    const templateData = await db.query.template.findFirst({
      where: and(
        eq(template.id, id),
        eq(template.organizationId, orgWithMembership.id)
      ),
    });

    if (!templateData) {
      return NextResponse.json(
        { error: "Template not found" },
        { status: 404 }
      );
    }

    // Validate subject is set
    if (!templateData.subject) {
      return NextResponse.json(
        {
          error:
            "Template subject is required for publishing. Please set a subject line.",
        },
        { status: 400 }
      );
    }

    // Get the organization's AWS account
    const customerAwsAccount = await db.query.awsAccount.findFirst({
      where: eq(awsAccount.organizationId, orgWithMembership.id),
    });

    if (!customerAwsAccount) {
      return NextResponse.json(
        {
          error:
            "No AWS account connected. Please connect an AWS account first.",
        },
        { status: 400 }
      );
    }

    // Get credentials for the customer's AWS account
    const credentials = await getOrAssumeRole({
      roleArn: customerAwsAccount.roleArn,
      externalId: customerAwsAccount.externalId,
      region: customerAwsAccount.region,
    });

    if (!templateData.compiledHtml) {
      return NextResponse.json(
        {
          error:
            "Template must be compiled before publishing. Open it in the editor first.",
        },
        { status: 400 }
      );
    }

    const rawHtml = templateData.compiledHtml;
    const rawText = templateData.compiledText ?? toPlainText(rawHtml);

    // Transform variables for SES compatibility
    // {{contact.email}} → {{contactEmail}}
    const sesHtml = transformVariablesForSes(rawHtml);
    // normalizePlainTextForSes: html-to-text uppercases heading content,
    // corrupting {{#if firstName}} into {{#IF FIRSTNAME}} — SES rejects the
    // text part at send time. Normalizing here also repairs templates whose
    // stored compiledText predates the fix.
    const sesText = transformVariablesForSes(
      normalizePlainTextForSes(rawText, rawHtml)
    );
    const sesSubject = transformVariablesForSes(templateData.subject);

    // Generate SES template name
    const sesTemplateName = generateSESTemplateName(
      templateData.id,
      templateData.name
    );

    // After a rename the old SES template stays where it is (sends may still
    // use it), and so does its claim.
    if (
      templateData.sesTemplateName &&
      templateData.sesTemplateName !== sesTemplateName
    ) {
      createRequestLogger({
        path: "/api/[orgSlug]/emails/templates/[id]/publish",
        method: "POST",
        orgSlug,
      }).info(
        {
          templateId: id,
          previousSesTemplateName: templateData.sesTemplateName,
          sesTemplateName,
        },
        "Previous SES template left in place"
      );
    }

    // Create the SES template, or update it if Wraps holds a claim on this
    // name in this account and region. Record the claim as soon as our Create
    // succeeds, before anything else can fail.
    const target = {
      organizationId: orgWithMembership.id,
      awsAccountId: customerAwsAccount.id,
      region: customerAwsAccount.region,
      templateName: sesTemplateName,
    };
    let outcome: "created" | "updated";
    try {
      outcome = await upsertSESTemplate(
        credentials,
        customerAwsAccount.region,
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
        return NextResponse.json(
          { error: sesTemplateRefusalMessage(error, templateData) },
          { status: 409 }
        );
      }
      throw error;
    }
    if (outcome === "created") {
      await recordSesTemplateCreated({ ...target, templateId: id });
    }

    // Update template + audit log atomically
    // (SES upsert already succeeded above — DB is the source of truth)
    const now = new Date();
    const auditCtx = await getAuditContext();
    await db.transaction(async (tx) => {
      await markPublished(
        templateStoreContext({
          organizationId: orgWithMembership.id,
          userId: session.user.id,
          db: tx,
        }),
        {
          id,
          // The bundle whose HTML went to SES, read with it above.
          bundleHash: templateData.bundleHash,
          fields: {
            status: "PUBLISHED",
            sesTemplateName,
            publishedAt: now,
            compiledHtml: sesHtml,
            compiledText: sesText,
            updatedAt: now,
          },
        }
      );
      await tx.insert(auditLog).values(
        auditLogEntry(auditCtx, {
          organizationId: orgWithMembership.id,
          actorId: session.user.id,
          actorEmail: session.user.email,
          action: "template.published",
          resource: "template",
          resourceId: id,
          metadata: {
            templateId: id,
            name: templateData.name,
            sesTemplateName,
          },
        })
      );
    });

    return NextResponse.json({
      success: true,
      sesTemplateName,
      publishedAt: now.toISOString(),
      message: `Template published to SES as "${sesTemplateName}"`,
    });
  } catch (error) {
    const orgSlug = (await context.params).orgSlug;
    const log = createRequestLogger({
      path: "/api/[orgSlug]/emails/templates/[id]/publish",
      method: "POST",
      orgSlug,
    });
    log.error({ err: error }, "Error publishing template");
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to publish template",
      },
      { status: 500 }
    );
  }
}

// DELETE /api/[orgSlug]/emails/templates/[id]/publish - Unpublish template from SES
export async function DELETE(_request: Request, context: RouteContext) {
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
      ["publish"]
    );
    if (denied) return denied;

    // Fetch template
    const templateData = await db.query.template.findFirst({
      where: and(
        eq(template.id, id),
        eq(template.organizationId, orgWithMembership.id)
      ),
    });

    if (!templateData) {
      return NextResponse.json(
        { error: "Template not found" },
        { status: 404 }
      );
    }

    if (!templateData.sesTemplateName) {
      return NextResponse.json(
        { error: "Template is not published to SES" },
        { status: 400 }
      );
    }

    // Delete the SES template only where Wraps created it (a claim with
    // createdByWrapsAt set), then drop those claims. Any other SES template
    // of this name is left in place, and so is a claim recorded before claims
    // existed, so a later publish may update the template again.
    const sesTemplateName = templateData.sesTemplateName;
    const claims = await findSesTemplateClaims(orgWithMembership.id, [
      sesTemplateName,
    ]);
    const created = claims.filter(isCreatedByWraps);
    for (const claim of created) {
      const credentials = await getOrAssumeRole({
        roleArn: claim.account.roleArn,
        externalId: claim.account.externalId,
        region: claim.account.region,
      });
      await deleteSESTemplate(credentials, claim.region, sesTemplateName);
      await deleteSesTemplateClaims(orgWithMembership.id, [claim.id]);
    }
    if (created.length === 0) {
      createRequestLogger({
        path: "/api/[orgSlug]/emails/templates/[id]/publish",
        method: "DELETE",
        orgSlug,
      }).info(
        { templateId: id, sesTemplateName },
        "Unpublish: SES template left in place"
      );
    }

    // Update template + audit log atomically
    const now = new Date();
    const auditCtx = await getAuditContext();
    await db.transaction(async (tx) => {
      await markUnpublished(
        templateStoreContext({
          organizationId: orgWithMembership.id,
          userId: session.user.id,
          db: tx,
        }),
        {
          ids: [id],
          fields: {
            status: "DRAFT",
            sesTemplateName: null,
            publishedAt: null,
            updatedAt: now,
          },
        }
      );
      await tx.insert(auditLog).values(
        auditLogEntry(auditCtx, {
          organizationId: orgWithMembership.id,
          actorId: session.user.id,
          actorEmail: session.user.email,
          action: "template.unpublished",
          resource: "template",
          resourceId: id,
          metadata: { templateId: id, name: templateData.name },
        })
      );
    });

    return NextResponse.json({
      success: true,
      message:
        created.length > 0
          ? "Template unpublished, and its SES template was removed"
          : "Template unpublished; its SES template was left in place",
    });
  } catch (error) {
    const orgSlug = (await context.params).orgSlug;
    const log = createRequestLogger({
      path: "/api/[orgSlug]/emails/templates/[id]/publish",
      method: "DELETE",
      orgSlug,
    });
    log.error({ err: error }, "Error unpublishing template");
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Failed to unpublish template",
      },
      { status: 500 }
    );
  }
}
