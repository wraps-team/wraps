/**
 * Publish and unpublish, also served alone as `@wraps/template-store/publish`.
 * This module must not import the engine (or anything that does): the
 * workflow worker Lambda imports it to record an auto-publish, and the
 * subpath keeps the engine out of that bundle.
 */
import { and, type DbOrTx, eq, sqlExpr, template } from "@wraps/db";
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

/**
 * Record a publish: the caller's fields, plus publishedBundleHash = the row's
 * current bundleHash (in the UPDATE itself, so no read can race it). A null
 * bundleHash leaves it null: "unknown", never "behind". Returns the number of
 * rows updated.
 */
export async function markPublished(
  ctx: PublishContext,
  input: MarkInput
): Promise<number> {
  if (input.ids.length === 0) {
    return 0;
  }
  const rows = await ctx.db
    .update(template)
    .set({
      ...input.fields,
      publishedBundleHash: sqlExpr`${template.bundleHash}`,
    })
    .where(
      and(
        inArray(template.id, [...input.ids]),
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
