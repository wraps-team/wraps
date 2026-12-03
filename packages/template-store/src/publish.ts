import { and, eq, sqlExpr, template } from "@wraps/db";
import { inArray } from "drizzle-orm";
import type { StoreContext } from "./context";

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
  ctx: StoreContext,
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
  ctx: StoreContext,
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
