import { and, eq, inArray } from "drizzle-orm";
import { db } from "../index";
import { awsAccount } from "../schema/app";
import { topic } from "../schema/contacts";
import { segment } from "../schema/segments";
import { brandKit, template } from "../schema/templates";

const REFERENCES = {
  template: { table: template, error: "Template not found" },
  awsAccount: { table: awsAccount, error: "AWS account not found" },
  topic: { table: topic, error: "Topic not found" },
  segment: { table: segment, error: "Segment not found" },
  brandKit: { table: brandKit, error: "Brand kit not found" },
} as const;

export type ReferenceKind = keyof typeof REFERENCES;

export type StoredReference = {
  kind: ReferenceKind;
  ids: ReadonlyArray<string | null | undefined>;
};

/**
 * Check ids from a request before they are stored: each must be a row of the
 * organization. Returns the error for the first of `refs`, in the order given,
 * that names a row the organization doesn't have, or null. `null`, `undefined`
 * and "" are no id: an unfinished draft sends "" until something is picked.
 */
export async function findUnresolvedReference(
  refs: readonly StoredReference[],
  organizationId: string
): Promise<string | null> {
  for (const { kind, ids } of refs) {
    const wanted = new Set(ids.filter((id): id is string => Boolean(id)));
    if (wanted.size === 0) {
      continue;
    }
    const { table, error } = REFERENCES[kind];
    const owned = await db
      .select({ id: table.id })
      .from(table)
      .where(
        and(
          eq(table.organizationId, organizationId),
          inArray(table.id, [...wanted])
        )
      );
    if (owned.length < wanted.size) {
      return error;
    }
  }
  return null;
}
