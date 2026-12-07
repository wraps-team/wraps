/**
 * Template delete: the transactional row delete + audit row, guarded by the
 * in-use check, and the best-effort SES cleanup. Used by the DELETE routes in
 * routes/templates.ts. The in-use rule itself (which broadcasts and workflows
 * block) lives in @wraps/db `template-delete-blockers`, shared with the
 * dashboard.
 *
 * Every query is scoped by organizationId. Ids that do not belong to the org
 * are reported as not found, never read or deleted.
 */

import {
  and,
  auditLog,
  db,
  deleteSesTemplateClaims,
  eq,
  findSesTemplateClaims,
  findTemplateDeleteBlockers,
  isCreatedByWraps,
  type TemplateBlocker,
  template,
  user,
} from "@wraps/db";
import { deleteSESTemplate } from "@wraps/email";
import { inArray } from "drizzle-orm";
import { log } from "../lib/logger";
import { getCredentials } from "./credentials";

export type TemplateTarget = {
  id: string;
  name: string;
  sesTemplateName: string | null;
};

export type DeleteTemplatesResult =
  | { kind: "blocked"; blockers: TemplateBlocker[] }
  | { kind: "deleted"; deleted: TemplateTarget[] };

export type DeleteTemplatesInput = {
  organizationId: string;
  userId: string | null;
  /** Unique ids to delete. Ids outside the org match nothing. */
  ids: string[];
  /** Set for single delete; null for bulk. */
  resourceId: string | null;
  ipAddress: string | null;
  userAgent: string | null;
};

/**
 * Delete the org's templates among `ids`, or refuse with the blockers.
 *
 * All-or-nothing: the in-use check and the delete run in one transaction, and
 * the org's template rows are locked (FOR UPDATE) first. A broadcast that
 * starts pointing at one of them meanwhile (batch_send.email_template_id is a
 * foreign key) waits on the lock. Workflows reference templates inside their
 * JSON steps, with no foreign key, so they do not wait: a workflow enabled
 * between the check and the commit is not blocked, and is left pointing at a
 * deleted template. If any target is blocked, nothing is deleted. The audit
 * row is written in the same transaction as the delete.
 *
 * SES is cleaned up only after the commit. If the DB delete failed first, the
 * SES template could be removed while the row still says PUBLISHED.
 */
export async function deleteTemplates(
  input: DeleteTemplatesInput
): Promise<DeleteTemplatesResult> {
  const { organizationId, userId } = input;

  const actorEmail = userId
    ? ((
        await db
          .select({ email: user.email })
          .from(user)
          .where(eq(user.id, userId))
          .limit(1)
      )[0]?.email ?? null)
    : null;

  const result = await db.transaction(
    async (tx): Promise<DeleteTemplatesResult> => {
      const targets: TemplateTarget[] = await tx
        .select({
          id: template.id,
          name: template.name,
          sesTemplateName: template.sesTemplateName,
        })
        .from(template)
        .where(
          and(
            eq(template.organizationId, organizationId),
            inArray(template.id, input.ids)
          )
        )
        .for("update");

      if (targets.length === 0) {
        return { kind: "deleted", deleted: [] };
      }

      const targetIds = targets.map((target) => target.id);
      const blockers = await findTemplateDeleteBlockers(
        tx,
        organizationId,
        targetIds
      );
      if (blockers.length > 0) {
        return { kind: "blocked", blockers };
      }

      await tx
        .delete(template)
        .where(
          and(
            eq(template.organizationId, organizationId),
            inArray(template.id, targetIds)
          )
        );

      await tx.insert(auditLog).values({
        organizationId,
        userId,
        actorEmail,
        action: "template.deleted",
        resource: "template",
        resourceId: input.resourceId,
        metadata: {
          count: targets.length,
          templateIds: targetIds,
        },
        ipAddress: input.ipAddress,
        userAgent: input.userAgent,
      });

      return { kind: "deleted", deleted: targets };
    }
  );

  if (result.kind === "deleted" && result.deleted.length > 0) {
    await removeSesTemplates(organizationId, result.deleted);
  }
  return result;
}

/**
 * Best-effort removal of the SES templates the deleted rows published.
 *
 * - Only names Wraps recorded (`sesTemplateName` non-null) are considered.
 * - A name still used by a surviving org template is kept, with its claims,
 *   because same-name templates share one SES template.
 * - An SES template is deleted only where Wraps created it: in the account and
 *   region of a claim whose `createdByWrapsAt` is set. Any other SES template
 *   of that name (one Wraps didn't create, or published before claims
 *   existed) is left in place and logged.
 * - The claims on a removed name are deleted with it; a claim whose SES
 *   delete failed is kept, since that template is still there.
 * - Failures are logged and never fail the request.
 */
async function removeSesTemplates(
  organizationId: string,
  deleted: TemplateTarget[]
): Promise<void> {
  const names = [
    ...new Set(
      deleted
        .map((target) => target.sesTemplateName)
        .filter((name): name is string => Boolean(name))
    ),
  ];
  if (names.length === 0) {
    return;
  }

  try {
    const surviving = await db
      .select({ name: template.sesTemplateName })
      .from(template)
      .where(
        and(
          eq(template.organizationId, organizationId),
          inArray(template.sesTemplateName, names)
        )
      );
    const stillUsed = new Set(surviving.map((row) => row.name));
    const removable = names.filter((name) => !stillUsed.has(name));
    if (removable.length === 0) {
      return;
    }

    const claims = await findSesTemplateClaims(organizationId, removable);
    const created = claims.filter(isCreatedByWraps);
    const claimedNames = new Set(created.map((claim) => claim.templateName));
    for (const templateName of removable) {
      if (!claimedNames.has(templateName)) {
        log.info("Template SES cleanup: SES template left in place", {
          organizationId,
          sesTemplateName: templateName,
        });
      }
    }

    const released = claims
      .filter((claim) => !isCreatedByWraps(claim))
      .map((claim) => claim.id);
    const credentialsByAccount = new Map<
      string,
      Promise<Awaited<ReturnType<typeof getCredentials>> | null>
    >();
    await Promise.all(
      created.map(async (claim) => {
        let pending = credentialsByAccount.get(claim.awsAccountId);
        if (!pending) {
          pending = getCredentials(claim.awsAccountId, organizationId).catch(
            (error: unknown) => {
              log.error(
                "Template SES cleanup: could not get credentials",
                error,
                { organizationId, awsAccountId: claim.awsAccountId }
              );
              return null;
            }
          );
          credentialsByAccount.set(claim.awsAccountId, pending);
        }
        const credentials = await pending;
        if (!credentials) {
          return;
        }
        try {
          await deleteSESTemplate(
            credentials,
            claim.region,
            claim.templateName
          );
          released.push(claim.id);
        } catch (error) {
          log.error("Template SES cleanup: delete failed", error, {
            organizationId,
            awsAccountId: claim.awsAccountId,
            sesTemplateName: claim.templateName,
          });
        }
      })
    );
    await deleteSesTemplateClaims(organizationId, released);
  } catch (error) {
    log.error("Template SES cleanup failed", error, { organizationId });
  }
}
