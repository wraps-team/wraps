import { readFileSync } from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "../index";

// drizzle-kit push reads the live database back with the queries in its
// bin.cjs and diffs the result against the schema. patches/drizzle-kit@*.patch
// fixes four of them; this file runs the two that read a foreign key's index
// and columns against the test database, which is what shows whether they
// still read main's schema as unchanged.
// A drizzle-kit bump that drops the patch (or a patch that stops applying) fails
// here, not as a red "Push the schema to the per-run branch" in every CI job.
const BIN = path.resolve(
  import.meta.dirname,
  "../../node_modules/drizzle-kit/bin.cjs"
);
const source = readFileSync(BIN, "utf8");

/** The query text of every `pattern` match, with drizzle-kit's two template variables filled in. */
function queries(pattern: RegExp, table: string): string[] {
  return [...source.matchAll(pattern)].map((match) =>
    (match[1] ?? "")
      .replaceAll("${tableName}", table)
      .replaceAll("${tableSchema}", "public")
  );
}

// bin.cjs holds each introspection query twice (the pull and the push path).
const INDEX_FROM_CONSTRAINT =
  /`(SELECT\s+idx\.indexrelname(?:::text)? AS index_name[^`]*?group by [^`]*?;)`/g;
const FOREIGN_KEYS =
  /`(SELECT\s+con\.contype(?:::text)? AS constraint_type[^`]*?con\.contype IN \('f'\)[^`]*?;)`/g;

const KEY_ORDER =
  /ORDER BY con\.conname, array_position\(con\.conkey, att\.attnum\)/;

async function run<T>(query: string): Promise<T[]> {
  const result = await db.execute(sql.raw(query));
  return result.rows as T[];
}

describe("drizzle-kit introspection reads the schema back unchanged", () => {
  it("finds both copies of each query it relies on", () => {
    expect(queries(INDEX_FROM_CONSTRAINT, "tenant")).toHaveLength(2);
    expect(queries(FOREIGN_KEYS, "contact")).toHaveLength(2);
  });

  it("counts an index as made by a constraint only for a primary key, unique or exclusion constraint", async () => {
    for (const query of queries(INDEX_FROM_CONSTRAINT, "tenant")) {
      const rows = await run<{
        index_name: string;
        generated_by_constraint: number;
      }>(query);
      const generated = Object.fromEntries(
        rows.map((row) => [row.index_name, row.generated_by_constraint])
      );
      // tenant_org_id_idx is the target of five composite foreign keys; for a
      // foreign key pg_constraint.conindid is the index on the referenced table.
      expect(generated.tenant_org_id_idx).toBe(0);
      expect(generated.tenant_org_name_idx).toBe(0);
      expect(generated.tenant_pkey).toBe(1);
    }
  });

  it("reads a composite foreign key's columns in key order", async () => {
    for (const query of queries(FOREIGN_KEYS, "contact")) {
      // Without it the rows can still come back in key order by chance.
      expect(query).toMatch(KEY_ORDER);
      const rows = await run<{
        constraint_name: string;
        column_name: string;
        foreign_column_name: string;
      }>(query);
      // Same de-duplication as drizzle-kit's own loop over these rows.
      const own = rows.filter(
        (r) => r.constraint_name === "contact_org_tenant_fk"
      );
      expect([...new Set(own.map((r) => r.column_name))]).toEqual([
        "organization_id",
        "tenant_id",
      ]);
      expect([...new Set(own.map((r) => r.foreign_column_name))]).toEqual([
        "organization_id",
        "id",
      ]);
    }
  });
});
