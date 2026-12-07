"use server";

import { toPlainText } from "@react-email/render";
import { auth } from "@wraps/auth";
import type { EmailType, TemplateBlocker } from "@wraps/db";
import {
  auditLog,
  awsAccount,
  db,
  findTemplateDeleteBlockers,
  maySesTemplateBeUpdated,
  recordSesTemplateCreated,
  template,
} from "@wraps/db";
import {
  deleteSESTemplate,
  generateSESTemplateName,
  SESTemplateNotOwnedError,
  sesTemplateRefusalMessage,
  testRenderSESTemplate,
  toSesVariableName,
  transformVariablesForSes,
  upsertSESTemplate,
} from "@wraps/email";
import {
  extractCanonicalVars,
  normalizePlainTextForSes,
} from "@wraps/template-render";
import { markPublished } from "@wraps/template-store";
import { and, eq, inArray } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { trackTemplatePublished } from "@/lib/activation-tracking";
import { auditLogEntry, getAuditContext } from "@/lib/audit";
import { getOrAssumeRole } from "@/lib/aws/credential-cache";
import { templateStoreContext } from "@/lib/template-compiler";
import {
  lockTemplatesForDelete,
  removePublishedSesTemplates,
  type TemplateDeleteTarget,
  templateInUseMessage,
} from "@/lib/template-delete";
import { orgAction } from "./shared/org-action";

export type PublishTemplateResult =
  | { success: true; sesTemplateName: string }
  | { success: false; error: string };

// Bulk action result types
export type BulkDeleteResult =
  | { success: true; count: number }
  | { success: false; error: string };

export type BulkUpdateTypeResult =
  | { success: true; count: number }
  | { success: false; error: string };

export type BulkUpdateStatusResult =
  | {
      success: true;
      updated: number;
      published: number;
      skipped: string[];
      errors: string[];
    }
  | { success: false; error: string };

/**
 * Revalidate templates page using the org slug
 */
function revalidateTemplates(orgSlug: string): void {
  revalidatePath(`/${orgSlug}/emails/templates`, "page");
}

/**
 * Publish a template to SES.
 *
 * This function handles:
 * 1. Transforming the template's compiled HTML variables to SES format
 * 2. Uploading to SES
 * 3. Updating the template record with sesTemplateName
 *
 * Can be called from:
 * - The publish API route (for manual publish from UI)
 * - The createBatchSend action (for auto-publish before sending)
 */
export const publishTemplateToSES = orgAction(
  {
    name: "publishTemplateToSES",
    resource: "templates",
    permission: ["write"],
    orgId: (_templateId: string, organizationId: string) => organizationId,
    onError: "Something went wrong. Please try again.",
  },
  async (
    ctx,
    templateId: string,
    organizationId: string
  ): Promise<PublishTemplateResult> => {
    // Fetch template
    const templateData = await db.query.template.findFirst({
      where: and(
        eq(template.id, templateId),
        eq(template.organizationId, organizationId)
      ),
    });

    if (!templateData) {
      return { success: false, error: "Template not found" };
    }

    // SMS templates don't need SES publishing
    if (templateData.channel === "sms") {
      const now = new Date();
      await markPublished(
        templateStoreContext({ organizationId, userId: ctx.access.userId }),
        {
          id: templateId,
          bundleHash: templateData.bundleHash,
          fields: { status: "PUBLISHED", publishedAt: now, updatedAt: now },
        }
      );
      return { success: true, sesTemplateName: "" };
    }

    // Validate subject is set
    if (!templateData.subject) {
      return {
        success: false,
        error:
          "Template subject is required for publishing. Please set a subject line.",
      };
    }

    // Get the organization's AWS account
    const customerAwsAccount = await db.query.awsAccount.findFirst({
      where: eq(awsAccount.organizationId, organizationId),
    });

    if (!customerAwsAccount) {
      return {
        success: false,
        error: "No AWS account connected. Please connect an AWS account first.",
      };
    }

    // Get credentials for the customer's AWS account
    const credentials = await getOrAssumeRole({
      roleArn: customerAwsAccount.roleArn,
      externalId: customerAwsAccount.externalId,
      region: customerAwsAccount.region,
    });

    // Templates compile to HTML on save (or on CLI push). Without that there
    // is nothing to upload — publishing an uncompiled template would ship an
    // empty body to SES.
    if (!templateData.compiledHtml) {
      return {
        success: false,
        error:
          "Template must be compiled before publishing. Open it in the editor and save first.",
      };
    }

    const rawHtml = templateData.compiledHtml;
    const rawText = templateData.compiledText ?? toPlainText(rawHtml);

    // Transform variables for SES compatibility
    // {{contact.email}} → {{contactEmail}}
    // {{contact.firstName|there}} → {{#if contactFirstName}}{{contactFirstName}}{{else}}there{{/if}}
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

    // Smoke-check that SES can actually render this template before touching
    // the live one. SES's Handlebars dialect is not handlebars.js — a
    // template our renderer accepts can still hard-fail in SES at send time
    // (RenderingFailure event → silent non-delivery). TestRenderEmailTemplate
    // only renders by name, so publish to a probe name first; a failed
    // publish never overwrites the live template a broadcast may be using.
    // Pad every referenced variable with "" exactly like the batch sender
    // pads TemplateData: bare {{var}} resolves, {{#if}} treats "" as falsy.
    const renderProbeData: Record<string, string> = {};
    for (const rawVar of extractCanonicalVars(
      `${sesSubject}\n${sesHtml}\n${sesText}`
    )) {
      renderProbeData[toSesVariableName(rawVar)] = "";
    }
    const probeName =
      `wraps-probe-${templateData.id.replace(/[^a-zA-Z0-9-_]/g, "-")}`.substring(
        0,
        64
      );
    // The probe name is in Wraps' own namespace and is deleted right after,
    // so a leftover probe of this template may be overwritten.
    await upsertSESTemplate(
      credentials,
      customerAwsAccount.region,
      {
        templateName: probeName,
        subject: sesSubject,
        htmlPart: sesHtml,
        textPart: sesText,
      },
      { mayUpdate: async () => true }
    );
    const renderCheck = await testRenderSESTemplate(
      credentials,
      customerAwsAccount.region,
      { templateName: probeName, templateData: renderProbeData }
    );
    await deleteSESTemplate(
      credentials,
      customerAwsAccount.region,
      probeName
    ).catch(() => {}); // Best-effort cleanup; probe templates are inert

    if (renderCheck.status === "render-failed") {
      ctx.log.error(
        { templateId, reason: renderCheck.reason },
        "SES test render failed; publish blocked"
      );
      return {
        success: false,
        error: `SES cannot render this template: ${renderCheck.reason}. Fix the template syntax and publish again.`,
      };
    }
    if (renderCheck.status === "skipped") {
      ctx.log.warn(
        { templateId, reason: renderCheck.reason },
        "SES test render check skipped"
      );
    }

    // After a rename the old SES template stays where it is (sends may still
    // use it), and so does its claim.
    if (
      templateData.sesTemplateName &&
      templateData.sesTemplateName !== sesTemplateName
    ) {
      ctx.log.info(
        {
          templateId,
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
      organizationId,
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
        ctx.log.warn(
          { templateId, sesTemplateName },
          "Publish refused: SES template not created by Wraps"
        );
        return {
          success: false,
          error: sesTemplateRefusalMessage(error, templateData),
        };
      }
      throw error;
    }
    if (outcome === "created") {
      await recordSesTemplateCreated({ ...target, templateId });
    }

    // Update template in our database + audit log in one transaction
    const now = new Date();
    await ctx.audited(
      async (tx) => {
        await markPublished(
          templateStoreContext({
            organizationId,
            userId: ctx.access.userId,
            db: tx,
          }),
          {
            id: templateId,
            // The bundle whose HTML went to SES, read with it above.
            bundleHash: templateData.bundleHash,
            fields: {
              status: "PUBLISHED",
              sesTemplateName,
              publishedAt: now,
              compiledHtml: sesHtml, // Store SES-compatible HTML
              compiledText: sesText,
              updatedAt: now,
            },
          }
        );
      },
      () => ({
        action: "template.published" as const,
        resource: "template",
        resourceId: templateId,
        metadata: {
          templateId,
          name: templateData.name,
          type: templateData.emailType,
        },
      })
    );

    ctx.log.info({ templateId, sesTemplateName }, "Template published to SES");

    // Track activation event (fire-and-forget)
    try {
      const session = await auth.api.getSession({ headers: await headers() });
      if (session?.user?.email) {
        await trackTemplatePublished(session.user.email, organizationId, {
          templateName: templateData.name,
        });
      }
    } catch {
      // tracking should never fail the publish
    }

    return { success: true, sesTemplateName };
  }
);

// ═══════════════════════════════════════════════════════════════════════════
// BULK ACTIONS
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Thrown inside `ctx.audited` when a target template is still in use, so the
 * transaction rolls back and no `template.deleted` audit row is written.
 * Caught in `bulkDeleteTemplates` itself, never by `orgAction`. Not exported:
 * a "use server" file may export only async functions.
 */
class TemplatesInUseError extends Error {
  readonly blockers: TemplateBlocker[];
  readonly targets: TemplateDeleteTarget[];

  constructor(blockers: TemplateBlocker[], targets: TemplateDeleteTarget[]) {
    super("Templates in use");
    this.name = "TemplatesInUseError";
    this.blockers = blockers;
    this.targets = targets;
  }
}

/**
 * Thrown inside `ctx.audited` when none of the ids is a template of the org,
 * so no `template.deleted` audit row is written for a delete that removed
 * nothing (the API writes none either). Caught in `bulkDeleteTemplates`.
 */
class NothingToDeleteError extends Error {
  constructor() {
    super("No templates of this organization to delete");
    this.name = "NothingToDeleteError";
  }
}

/**
 * Bulk delete templates. All-or-nothing, like DELETE /v1/templates.
 *
 * In one transaction: lock the org's target rows FOR UPDATE, run the shared
 * in-use check (@wraps/db `findTemplateDeleteBlockers`: a draft, scheduled,
 * queued or processing broadcast, or an enabled workflow), then delete the
 * rows and write the audit row. If any target is in use, nothing is deleted,
 * no audit row is written, and the error names the blockers.
 *
 * The published SES copies are removed only after the commit, best-effort.
 */
export const bulkDeleteTemplates = orgAction(
  {
    name: "bulkDeleteTemplates",
    resource: "templates",
    permission: ["delete"],
    orgId: (organizationId: string, _templateIds: string[]) => organizationId,
    onError: "Failed to delete templates",
  },
  async (
    ctx,
    organizationId: string,
    templateIds: string[]
  ): Promise<BulkDeleteResult> => {
    if (templateIds.length === 0) {
      return { success: false, error: "No templates selected" };
    }
    const requestedIds = [...new Set(templateIds)];

    let deleted: TemplateDeleteTarget[];
    try {
      deleted = await ctx.audited(
        async (tx) => {
          const targets = await lockTemplatesForDelete(
            tx,
            organizationId,
            requestedIds
          );
          if (targets.length === 0) {
            throw new NothingToDeleteError();
          }

          const blockers = await findTemplateDeleteBlockers(
            tx,
            organizationId,
            targets.map((target) => target.id)
          );
          if (blockers.length > 0) {
            throw new TemplatesInUseError(blockers, targets);
          }

          await tx.delete(template).where(
            and(
              eq(template.organizationId, organizationId),
              inArray(
                template.id,
                targets.map((target) => target.id)
              )
            )
          );
          return targets;
        },
        (targets) => {
          // Keep the caller's order, not the locked select's.
          const deletedIds = new Set(targets.map((target) => target.id));
          const ids = requestedIds.filter((id) => deletedIds.has(id));
          return {
            action: "template.deleted" as const,
            resource: "template",
            metadata: { count: ids.length, templateIds: ids },
          };
        }
      );
    } catch (error) {
      if (error instanceof NothingToDeleteError) {
        return { success: true, count: 0 };
      }
      if (error instanceof TemplatesInUseError) {
        return {
          success: false,
          error: templateInUseMessage(error.blockers, error.targets),
        };
      }
      throw error;
    }

    await removePublishedSesTemplates(organizationId, deleted, ctx.log);

    revalidateTemplates(ctx.access.orgSlug);

    return { success: true, count: deleted.length };
  }
);

/**
 * Bulk update template email type (marketing/transactional)
 */
export const bulkUpdateTemplateType = orgAction(
  {
    name: "bulkUpdateTemplateType",
    resource: "templates",
    permission: ["write"],
    orgId: (
      organizationId: string,
      _templateIds: string[],
      _emailType: EmailType
    ) => organizationId,
    onError: "Failed to update templates",
  },
  async (
    ctx,
    organizationId: string,
    templateIds: string[],
    emailType: EmailType
  ): Promise<BulkUpdateTypeResult> => {
    if (templateIds.length === 0) {
      return { success: false, error: "No templates selected" };
    }

    // Validate email type
    if (!["marketing", "transactional"].includes(emailType)) {
      return { success: false, error: "Invalid email type" };
    }

    // Update templates + audit log in one transaction
    await ctx.audited(
      async (tx) => {
        await tx
          .update(template)
          .set({
            emailType,
            lastEditedFrom: "dashboard",
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(template.organizationId, organizationId),
              inArray(template.id, templateIds)
            )
          );
      },
      () => ({
        action: "template.type_updated" as const,
        resource: "template",
        metadata: { count: templateIds.length, newType: emailType },
      })
    );

    // Revalidate
    revalidateTemplates(ctx.access.orgSlug);

    return { success: true, count: templateIds.length };
  }
);

/**
 * Bulk update template status (DRAFT/PUBLISHED/ARCHIVED)
 *
 * When status = "PUBLISHED", templates are also published to AWS SES.
 * Templates without subjects are skipped for SES publishing.
 */
export const bulkUpdateTemplateStatus = orgAction(
  {
    name: "bulkUpdateTemplateStatus",
    resource: "templates",
    permission: ["write"],
    orgId: (
      organizationId: string,
      _templateIds: string[],
      _status: "DRAFT" | "PUBLISHED" | "ARCHIVED"
    ) => organizationId,
    onError: "Failed to update templates",
  },
  async (
    ctx,
    organizationId: string,
    templateIds: string[],
    status: "DRAFT" | "PUBLISHED" | "ARCHIVED"
  ): Promise<BulkUpdateStatusResult> => {
    if (templateIds.length === 0) {
      return {
        success: false,
        error: "No templates selected",
      };
    }

    // Validate status
    if (!["DRAFT", "PUBLISHED", "ARCHIVED"].includes(status)) {
      return { success: false, error: "Invalid status" };
    }

    // For DRAFT or ARCHIVED, just update the status + audit in one transaction.
    // A status-only write, so it stays outside @wraps/template-store: it moves
    // neither the source nor publishedAt, and publishedBundleHash moves only
    // when publishedAt does.
    if (status !== "PUBLISHED") {
      const auditCtx = await getAuditContext();
      await db.transaction(async (tx) => {
        await tx
          .update(template)
          .set({
            status,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(template.organizationId, organizationId),
              inArray(template.id, templateIds)
            )
          );

        await tx.insert(auditLog).values(
          auditLogEntry(auditCtx, {
            organizationId,
            actorId: ctx.access.userId,
            actorEmail: ctx.access.userEmail,
            action: "template.status_updated",
            resource: "template",
            metadata: { count: templateIds.length, newStatus: status },
          })
        );
      });

      revalidateTemplates(ctx.access.orgSlug);

      return {
        success: true,
        updated: templateIds.length,
        published: 0,
        skipped: [],
        errors: [],
      };
    }

    // For PUBLISHED, we need to publish each template to SES
    // Fetch all templates to check for subjects
    const templates = await db.query.template.findMany({
      where: and(
        eq(template.organizationId, organizationId),
        inArray(template.id, templateIds)
      ),
    });

    // Separate templates with and without subjects
    const templatesWithSubject = templates.filter((t) => !!t.subject);
    const templatesWithoutSubject = templates.filter((t) => !t.subject);
    const skipped = templatesWithoutSubject.map((t) => t.name);

    // Update status to PUBLISHED for templates without subjects (they still get the status).
    // Status only, as above: publishedAt doesn't move, so neither does
    // publishedBundleHash, and the write stays outside the store.
    if (templatesWithoutSubject.length > 0) {
      await db
        .update(template)
        .set({
          status: "PUBLISHED",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(template.organizationId, organizationId),
            inArray(
              template.id,
              templatesWithoutSubject.map((t) => t.id)
            )
          )
        );
    }

    // Publish templates with subjects to SES
    const publishResults = await Promise.allSettled(
      templatesWithSubject.map((t) =>
        publishTemplateToSES(t.id, organizationId)
      )
    );

    // Collect results
    const errors: string[] = [];
    let publishedCount = 0;

    for (let i = 0; i < publishResults.length; i++) {
      const result = publishResults[i];
      const templateName = templatesWithSubject[i].name;

      if (result.status === "rejected") {
        errors.push(templateName);
      } else if (result.value.success) {
        publishedCount++;
      } else {
        errors.push(templateName);
      }
    }

    // Write audit log for the overall bulk status update
    const auditCtx = await getAuditContext();
    await db.insert(auditLog).values(
      auditLogEntry(auditCtx, {
        organizationId,
        actorId: ctx.access.userId,
        actorEmail: ctx.access.userEmail,
        action: "template.status_updated",
        resource: "template",
        metadata: { count: templates.length, newStatus: status },
      })
    );

    revalidateTemplates(ctx.access.orgSlug);

    return {
      success: true,
      updated: templates.length,
      published: publishedCount,
      skipped,
      errors,
    };
  }
);
