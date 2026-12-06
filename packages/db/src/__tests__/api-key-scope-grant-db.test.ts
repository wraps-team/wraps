/**
 * Migration 0105 grants the newer API key scopes to full-access and read-only
 * keys. No test or CI path runs migration SQL files (they push the schema), so
 * this reads the file and runs its statements itself, inside a transaction
 * that is rolled back.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "../index";

const MIGRATIONS = path.resolve(import.meta.dirname, "../migrations");
const ROLLBACK = new Error("rollback");

const EARLIER_FULL = [
  "contacts:read",
  "contacts:write",
  "topics:read",
  "topics:write",
  "segments:read",
  "segments:write",
  "campaigns:read",
  "campaigns:write",
  "workflows:read",
  "workflows:write",
  "analytics:read",
  "send:email",
];
const EARLIER_READ_ONLY = [
  "contacts:read",
  "topics:read",
  "segments:read",
  "campaigns:read",
  "workflows:read",
  "analytics:read",
];
const NEW_SCOPES = [
  "connections:read",
  "connections:write",
  "agents:read",
  "agents:write",
  "inbound:read",
  "events:write",
];
const NEW_READ_SCOPES = ["connections:read", "agents:read", "inbound:read"];

function statements(): string[] {
  const file = readdirSync(MIGRATIONS).find((f) => f.startsWith("0105_"));
  if (!file) {
    throw new Error("migration 0105 not found");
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
    .filter((s) => s.length > 0);
}

type Seed = { name: string; permissions: unknown };

/** Seed keys, run the migration `times` times, return each key's permissions. */
async function migrate(
  seeds: Seed[],
  times = 1
): Promise<Record<string, unknown>> {
  const run = crypto.randomUUID().slice(0, 8);
  const org = `grant-${run}-org`;
  const rows = await db
    .transaction(async (tx) => {
      // The UPDATE takes row locks across the shared test branch; never wait long for one.
      await tx.execute(sql`SET LOCAL lock_timeout = '10s'`);
      await tx.execute(
        sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${org}, ${org}, ${org}, now())`
      );
      for (const seed of seeds) {
        const permissions =
          seed.permissions === null ? null : JSON.stringify(seed.permissions);
        await tx.execute(
          sql`INSERT INTO api_key (id, organization_id, name, key_hash, prefix, permissions)
              VALUES (${`grant-${run}-${seed.name}`}, ${org}, ${seed.name}, ${`hash-${run}-${seed.name}`}, 'wraps_live_', ${permissions}::json)`
        );
      }
      for (let i = 0; i < times; i++) {
        for (const statement of statements()) {
          await tx.execute(sql.raw(statement));
        }
      }
      const result = await tx.execute<{ name: string; permissions: unknown }>(
        sql`SELECT name, permissions FROM api_key WHERE organization_id = ${org}`
      );
      throw Object.assign(ROLLBACK, { rows: result.rows });
    })
    .catch((err: unknown) => {
      if (err === ROLLBACK) {
        return (
          err as Error & { rows: Array<{ name: string; permissions: unknown }> }
        ).rows;
      }
      throw err;
    });
  return Object.fromEntries(rows.map((row) => [row.name, row.permissions]));
}

describe("migration 0105: grant the newer API key scopes", () => {
  it("has two statements, one per grant", () => {
    expect(statements()).toHaveLength(2);
  });

  it("gives a full-access key every new scope", async () => {
    const result = await migrate([{ name: "full", permissions: EARLIER_FULL }]);
    expect(result.full).toEqual([...EARLIER_FULL, ...NEW_SCOPES]);
  });

  it("gives a read-only key the new read scopes only", async () => {
    const result = await migrate([
      { name: "readonly", permissions: EARLIER_READ_ONLY },
    ]);
    expect(result.readonly).toEqual([...EARLIER_READ_ONLY, ...NEW_READ_SCOPES]);
  });

  it("matches a full set in any order, with extra scopes", async () => {
    const shuffled = [...EARLIER_FULL].reverse();
    const result = await migrate([
      { name: "shuffled", permissions: [...shuffled, "custom:extra"] },
    ]);
    expect(result.shuffled).toEqual([
      ...shuffled,
      "custom:extra",
      ...NEW_SCOPES,
    ]);
  });

  it("adds only the missing scopes to a key that already holds some", async () => {
    const result = await migrate([
      {
        name: "partial",
        permissions: [...EARLIER_FULL, "agents:read", "events:write"],
      },
    ]);
    expect(result.partial).toEqual([
      ...EARLIER_FULL,
      "agents:read",
      "events:write",
      "connections:read",
      "connections:write",
      "agents:write",
      "inbound:read",
    ]);
  });

  it("gives a key short of the full set only what its reads earn", async () => {
    const almostFull = EARLIER_FULL.filter((s) => s !== "send:email");
    const result = await migrate([
      { name: "almost-full", permissions: almostFull },
    ]);
    expect(result["almost-full"]).toEqual([...almostFull, ...NEW_READ_SCOPES]);
  });

  it("leaves narrow, empty and null keys alone", async () => {
    const narrow = ["contacts:read", "contacts:write"];
    const almostReadOnly = EARLIER_READ_ONLY.filter(
      (s) => s !== "analytics:read"
    );
    const result = await migrate([
      { name: "narrow", permissions: narrow },
      { name: "almost-readonly", permissions: almostReadOnly },
      { name: "empty", permissions: [] },
      { name: "null", permissions: null },
    ]);
    expect(result).toEqual({
      narrow,
      "almost-readonly": almostReadOnly,
      empty: [],
      null: null,
    });
  });

  it("changes nothing on a second run or on an already-migrated key", async () => {
    const migrated = [...EARLIER_FULL, ...NEW_SCOPES];
    const result = await migrate(
      [
        { name: "full", permissions: EARLIER_FULL },
        { name: "readonly", permissions: EARLIER_READ_ONLY },
        { name: "migrated", permissions: migrated },
      ],
      2
    );
    expect(result).toEqual({
      full: migrated,
      readonly: [...EARLIER_READ_ONLY, ...NEW_READ_SCOPES],
      migrated,
    });
  });
});
