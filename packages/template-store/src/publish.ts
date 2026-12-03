/**
 * Publish and unpublish, also served alone as `@wraps/template-store/publish`.
 * This module must not import the engine (or anything that does): the
 * workflow worker Lambda imports it to record an auto-publish, and the
 * subpath keeps the engine out of that bundle.
 */
import { and, type DbOrTx, eq, template } from "@wraps/db";
import { inArray } from "drizzle-orm";

/** All a publish needs: no compiler, no origin (publishing never touches lastEditedFrom). */
export type PublishContext = { db: DbOrTx; organizationId: string };

/**
 * The fields a publish or unpublish writes today, by caller. Publishing and
 * unpublishing are status changes, not edits: they never touch
 * lastEditedFrom, so a dashboard publish does not block the next CLI push.
 */
export type PublishFields = {
  status?: "DRAFT" | "PUBLISHED" | "ARCHIVED";
  sesTemplateName?: string | null;
  publishedAt?: Date | null;
  compiledHtml?: string;
  compiledText?: string;
  updatedAt?: Date;
};

type MarkInput = { ids: readonly string[]; fields: PublishFields };

type MarkPublishedInput = {
  id: string;
  /**
   * The bundleHash read with the row whose HTML went to SES. A save can land
   * during the SES round trip, so the row's bundleHash at UPDATE time may
   * describe a newer bundle than SES holds.
   */
  bundleHash: string | null;
  fields: PublishFields;
};

/**
 * Record a publish: the caller's fields, plus publishedBundleHash = the
 * bundleHash the caller read with the published HTML (not the row's value at
 * UPDATE time, which a concurrent save may have moved on). A null bundleHash
 * stores null: "unknown", never "behind". Returns the number of rows updated
 * (0 when the id isn't the org's).
 */
export async function markPublished(
  ctx: PublishContext,
  input: MarkPublishedInput
): Promise<number> {
  const rows = await ctx.db
    .update(template)
    .set({ ...input.fields, publishedBundleHash: input.bundleHash })
    .where(
      and(
        eq(template.id, input.id),
        eq(template.organizationId, ctx.organizationId)
      )
    )
    .returning({ id: template.id });
  return rows.length;
}

/** Record an unpublish: the caller's fields, and publishedBundleHash = null. */
export async function markUnpublished(
  ctx: PublishContext,
  input: MarkInput
): Promise<number> {
  if (input.ids.length === 0) {
    return 0;
  }
  const rows = await ctx.db
    .update(template)
    .set({ ...input.fields, publishedBundleHash: null })
    .where(
      and(
        inArray(template.id, [...input.ids]),
        eq(template.organizationId, ctx.organizationId)
      )
    )
    .returning({ id: template.id });
  return rows.length;
}
