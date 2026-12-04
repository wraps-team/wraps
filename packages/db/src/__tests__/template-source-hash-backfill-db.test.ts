/**
 * The sourceHash backfill in migration 0100 (plan 088). No test or CI path
 * runs migration SQL files (they push the schema), so this reads the file and
 * runs its backfill statement itself, in a transaction that is rolled back.
 * Only the UPDATE runs: the pushed schema already holds the DDL.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "../index";

const MIGRATIONS = path.resolve(import.meta.dirname, "../migrations");
const BACKFILL = /^\s*UPDATE\s+"?template"?\s+SET\s+"?source_hash"?\s*=/i;
const ROLLBACK = new Error("rollback");

function backfillStatements(): string[] {
  const file = readdirSync(MIGRATIONS).find((f) => f.startsWith("0100_"));
  if (!file) {
    throw new Error("migration 0100 not found");
  }
  return readFileSync(path.join(MIGRATIONS, file), "utf8")
    .split("--> statement-breakpoint")
    .map((s) =>
      s
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .trim()
    )
    .filter((s) => BACKFILL.test(s));
}

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

describe("migration 0100: template.source_hash backfill", () => {
  it("contains the backfill statement", () => {
    expect(backfillStatements()).toHaveLength(1);
  });

  it("fixes null and stale hashes, keeps correct ones, never touches updated_at", async () => {
    const statements = backfillStatements();
    const run = crypto.randomUUID().slice(0, 8);
    const org = `bfill-${run}-org`;
    const sources = {
      nul: "export default () => null; // ü",
      stale: "export default () => 'stale ✓';",
      ok: "export default () => 'ok';",
    };
    const seeds: Array<[keyof typeof sources, string | null]> = [
      ["nul", null],
      ["stale", "deadbeef"],
      ["ok", sha(sources.ok)],
    ];
    const OLD = "2020-01-02 03:04:05";

    const rows = await db
      .transaction(async (tx) => {
        // The UPDATE takes row locks across the shared test branch; never wait long for one.
        await tx.execute(sql`SET LOCAL lock_timeout = '10s'`);
        await tx.execute(
          sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, ${org}, ${org}, now())`
        );
        for (const [key, hash] of seeds) {
          await tx.execute(
            sql`INSERT INTO template (id, organization_id, name, content, source, source_hash, created_at, updated_at)
                VALUES (${`bfill-${run}-${key}`}, ${org}, ${key}, '{}'::jsonb, ${sources[key]}, ${hash}, ${OLD}::timestamp, ${OLD}::timestamp)`
          );
        }
        for (const statement of statements) {
          await tx.execute(sql.raw(statement));
        }
        const result = await tx.execute<{
          id: string;
          source: string;
          source_hash: string | null;
          updated_at: string;
        }>(
          sql`SELECT id, source, source_hash, updated_at::text AS updated_at FROM template WHERE organization_id = ${org} ORDER BY id`
        );
        throw Object.assign(ROLLBACK, { rows: result.rows });
      })
      .catch((err: unknown) => {
        if (err === ROLLBACK) {
          return (err as Error & { rows: Array<Record<string, string | null>> })
            .rows;
        }
        throw err;
      });

    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.source_hash).toBe(sha(row.source as string));
      expect(row.updated_at).toBe(OLD);
    }
  });
});
