/**
 * Which SES templates Wraps may write in a customer's AWS account.
 *
 * - Update: only when a claim exists for that account, region and name.
 * - Delete: only when the claim's `createdByWrapsAt` is set (Wraps' own Create
 *   succeeded there). A claim recorded for a template published before claims
 *   existed has it null: it allows updates, never a delete.
 *
 * Every query is scoped by organizationId; `awsAccountId` is the aws_account
 * row id.
 */
import { and, inArray } from "drizzle-orm";
import { db, eq } from "../index";
import { awsAccount } from "../schema/app";
import { sesTemplateClaim } from "../schema/templates";

export type SesTemplateTarget = {
  organizationId: string;
  awsAccountId: string;
  region: string;
  templateName: string;
};

export type SesTemplateClaim = {
  id: string;
  awsAccountId: string;
  region: string;
  templateName: string;
  createdByWrapsAt: Date | null;
  /** The claim's account, for assuming its role. */
  account: { roleArn: string; externalId: string; region: string };
};

/** True when Wraps may update this SES template (a claim exists for it). */
export async function maySesTemplateBeUpdated(
  target: SesTemplateTarget
): Promise<boolean> {
  const [row] = await db
    .select({ id: sesTemplateClaim.id })
    .from(sesTemplateClaim)
    .where(
      and(
        eq(sesTemplateClaim.organizationId, target.organizationId),
        eq(sesTemplateClaim.awsAccountId, target.awsAccountId),
        eq(sesTemplateClaim.region, target.region),
        eq(sesTemplateClaim.templateName, target.templateName)
      )
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Record that Wraps' own Create of this SES template succeeded. Call it right
 * after the Create returns. A claim already there (for example one recorded
 * before claims existed, whose template was since removed from SES) becomes a
 * created one.
 */
export async function recordSesTemplateCreated(
  target: SesTemplateTarget & { templateId: string | null }
): Promise<void> {
  const now = new Date();
  await db
    .insert(sesTemplateClaim)
    .values({
      organizationId: target.organizationId,
      awsAccountId: target.awsAccountId,
      region: target.region,
      templateName: target.templateName,
      templateId: target.templateId,
      createdByWrapsAt: now,
    })
    .onConflictDoUpdate({
      target: [
        sesTemplateClaim.awsAccountId,
        sesTemplateClaim.region,
        sesTemplateClaim.templateName,
      ],
      set: { createdByWrapsAt: now, templateId: target.templateId },
      setWhere: eq(sesTemplateClaim.organizationId, target.organizationId),
    });
}

/** The org's claims on these SES template names, in every account. */
export async function findSesTemplateClaims(
  organizationId: string,
  templateNames: string[]
): Promise<SesTemplateClaim[]> {
  if (templateNames.length === 0) {
    return [];
  }
  const rows = await db
    .select({
      id: sesTemplateClaim.id,
      awsAccountId: sesTemplateClaim.awsAccountId,
      region: sesTemplateClaim.region,
      templateName: sesTemplateClaim.templateName,
      createdByWrapsAt: sesTemplateClaim.createdByWrapsAt,
      roleArn: awsAccount.roleArn,
      externalId: awsAccount.externalId,
      accountRegion: awsAccount.region,
    })
    .from(sesTemplateClaim)
    .innerJoin(
      awsAccount,
      and(
        eq(awsAccount.id, sesTemplateClaim.awsAccountId),
        eq(awsAccount.organizationId, organizationId)
      )
    )
    .where(
      and(
        eq(sesTemplateClaim.organizationId, organizationId),
        inArray(sesTemplateClaim.templateName, templateNames)
      )
    );
  return rows.map(({ roleArn, externalId, accountRegion, ...claim }) => ({
    ...claim,
    account: { roleArn, externalId, region: accountRegion },
  }));
}

/** Remove these claims (by id) from the org. */
export async function deleteSesTemplateClaims(
  organizationId: string,
  claimIds: string[]
): Promise<void> {
  if (claimIds.length === 0) {
    return;
  }
  await db
    .delete(sesTemplateClaim)
    .where(
      and(
        eq(sesTemplateClaim.organizationId, organizationId),
        inArray(sesTemplateClaim.id, claimIds)
      )
    );
}

/** Claims Wraps may delete from SES: those whose Create Wraps made. */
export function isCreatedByWraps(claim: SesTemplateClaim): boolean {
  return claim.createdByWrapsAt !== null;
}
