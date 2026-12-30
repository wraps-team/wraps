import { and, eq, inArray } from "drizzle-orm";
import { db } from "../index";
import { awsAccount } from "../schema/app";
import { topic } from "../schema/contacts";
import { segment } from "../schema/segments";
import { brandKit, template } from "../schema/templates";
import { inScope, type TenantScope } from "../tenant-scope";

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
 * scope, or of its organization for a table that has no `tenant_id`. Returns the
 * error for the first of `refs`, in the order given, that names another row, or
 * null. `null`, `undefined` and "" are no id: an unfinished draft sends "" until
 * something is picked.
 */
export async function findUnresolvedReference(
  refs: readonly StoredReference[],
  scope: TenantScope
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
          "tenantId" in table
            ? inScope(table, scope)
            : eq(table.organizationId, scope.organizationId),
          inArray(table.id, [...wanted])
        )
      );
    if (owned.length < wanted.size) {
      return error;
    }
  }
  return null;
}
