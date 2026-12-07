/**
 * Migrations 0106 and 0107 record SES template claims for templates Wraps already
 * published: only in orgs with exactly one AWS account, never for a template
 * pushed from the CLI, always with created_by_wraps_at null (update allowed,
 * delete never). 0107 first drops update-only claims on names no template of
 * the org uses any more. No test or CI path runs migration SQL files (they
 * push the schema, which already created the table), so this runs the file's
 * claim statements itself, inside a transaction that is rolled back.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "../index";

const MIGRATIONS = path.resolve(import.meta.dirname, "../migrations");
const ROLLBACK = new Error("rollback");
const INSERT_CLAIMS = 'INSERT INTO "ses_template_claim"';
const DELETE_CLAIMS = 'DELETE FROM "ses_template_claim"';

function backfillStatements(prefix: string): string[] {
  const file = readdirSync(MIGRATIONS).find((f) => f.startsWith(prefix));
  if (!file) {
    throw new Error(`migration ${prefix} not found`);
  }
  const statements = readFileSync(path.join(MIGRATIONS, file), "utf8")
    .split("--> statement-breakpoint")
    .map((s) =>
      s
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .trim()
    )
    .filter((s) => s.startsWith(INSERT_CLAIMS) || s.startsWith(DELETE_CLAIMS));
  if (!statements.some((s) => s.startsWith(INSERT_CLAIMS))) {
    throw new Error(`migration ${prefix} has no claim backfill`);
  }
  return statements;
}

type Claim = {
  org: string;
  account: string;
  region: string;
  name: string;
  templateId: string | null;
  createdByWraps: boolean;
};

type World = {
  /** org key → account keys (region us-east-1 unless suffixed ":region"). */
  orgs: Record<string, string[]>;
  templates: Array<{
    key: string;
    org: string;
    sesName: string | null;
    pushedFromCli?: boolean;
    /** Last published a day before the account row was created. */
    publishedBeforeAccount?: boolean;
  }>;
  /** Claims present before the backfill runs. */
  claims?: Array<{
    org: string;
    account: string;
    name: string;
    createdByWraps: boolean;
  }>;
};

/** Seed a world, run the backfill `times` times, return the claims in it. */
async function backfill(
  world: World,
  times = 1,
  migration = "0106_"
): Promise<Claim[]> {
  const run = crypto.randomUUID().slice(0, 8);
  const id = (key: string) => `bf-${run}-${key}`;
  const rows = await db
    .transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '10s'`);
      for (const [org, accounts] of Object.entries(world.orgs)) {
        await tx.execute(
          sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${id(org)}, ${id(org)}, ${id(org)}, now())`
        );
        for (const spec of accounts) {
          const [account, region = "us-east-1"] = spec.split(":");
          await tx.execute(
            sql`INSERT INTO aws_account (id, organization_id, name, account_id, region, role_arn, external_id)
                VALUES (${id(account)}, ${id(org)}, ${account}, '123456789012', ${region}, 'arn:aws:iam::123456789012:role/wraps', ${id(account)})`
          );
        }
      }
      for (const t of world.templates) {
        await tx.execute(
          sql`INSERT INTO template (id, organization_id, name, content, ses_template_name, pushed_from_cli, published_at)
              VALUES (${id(t.key)}, ${id(t.org)}, ${t.key}, '{}'::jsonb, ${t.sesName}, ${t.pushedFromCli ?? false},
                      ${t.publishedBeforeAccount ? sql`now() - interval '1 day'` : sql`now()`})`
        );
      }
      for (const c of world.claims ?? []) {
        await tx.execute(
          sql`INSERT INTO ses_template_claim (id, organization_id, aws_account_id, region, template_name, created_by_wraps_at)
              VALUES (${id(`claim-${c.account}-${c.name}`)}, ${id(c.org)}, ${id(c.account)}, 'us-east-1', ${c.name},
                      ${c.createdByWraps ? sql`now()` : sql`NULL`})`
        );
      }
      for (let i = 0; i < times; i++) {
        for (const statement of backfillStatements(migration)) {
          await tx.execute(sql.raw(statement));
        }
      }
      const orgIds = Object.keys(world.orgs).map(id);
      const result = await tx.execute<{
        organization_id: string;
        aws_account_id: string;
        region: string;
        template_name: string;
        template_id: string | null;
        created_by_wraps: boolean;
      }>(
        sql`SELECT organization_id, aws_account_id, region, template_name, template_id,
                   created_by_wraps_at IS NOT NULL AS created_by_wraps
            FROM ses_template_claim
            WHERE organization_id IN (${sql.join(
              orgIds.map((o) => sql`${o}`),
              sql`, `
            )})
            ORDER BY organization_id, aws_account_id, template_name`
      );
      throw Object.assign(ROLLBACK, { rows: result.rows });
    })
    .catch((err: unknown) => {
      if (err === ROLLBACK) {
        return (err as Error & { rows: Array<Record<string, unknown>> }).rows;
      }
      throw err;
    });
  const strip = (value: unknown) =>
    typeof value === "string" ? value.replace(`bf-${run}-`, "") : null;
  return rows.map((row) => ({
    org: strip(row.organization_id) as string,
    account: strip(row.aws_account_id) as string,
    region: row.region as string,
    name: row.template_name as string,
    templateId: strip(row.template_id),
    createdByWraps: row.created_by_wraps as boolean,
  }));
}

describe("migration 0106: claims for templates Wraps already published", () => {
  it("records an update-only claim in a single-account org's account and region", async () => {
    const claims = await backfill({
      orgs: { solo: ["acct:eu-west-1"] },
      templates: [{ key: "welcome", org: "solo", sesName: "Welcome" }],
    });

    expect(claims).toEqual([
      {
        org: "solo",
        account: "acct",
        region: "eu-west-1",
        name: "Welcome",
        templateId: "welcome",
        createdByWraps: false,
      },
    ]);
  });

  it("records one claim for same-name templates", async () => {
    const claims = await backfill({
      orgs: { solo: ["acct"] },
      templates: [
        { key: "a", org: "solo", sesName: "Welcome" },
        { key: "b", org: "solo", sesName: "Welcome" },
      ],
    });

    expect(claims.map((c) => c.name)).toEqual(["Welcome"]);
  });

  it("records no claim in an org with more than one AWS account", async () => {
    const claims = await backfill({
      orgs: { multi: ["acct1", "acct2"], solo: ["acct3"] },
      templates: [
        { key: "m", org: "multi", sesName: "Welcome" },
        { key: "s", org: "solo", sesName: "Welcome" },
      ],
    });

    expect(claims.map((c) => `${c.org}/${c.account}`)).toEqual(["solo/acct3"]);
  });

  it("records no claim for a template last published before its org's account was connected", async () => {
    const claims = await backfill({
      orgs: { solo: ["acct"] },
      templates: [
        {
          key: "old",
          org: "solo",
          sesName: "Old",
          publishedBeforeAccount: true,
        },
        { key: "new", org: "solo", sesName: "New" },
      ],
    });

    expect(claims.map((c) => c.name)).toEqual(["New"]);
  });

  it("records no claim for a template pushed from the CLI or never published", async () => {
    const claims = await backfill({
      orgs: { solo: ["acct"] },
      templates: [
        { key: "pushed", org: "solo", sesName: "Pushed", pushedFromCli: true },
        { key: "draft", org: "solo", sesName: null },
      ],
    });

    expect(claims).toEqual([]);
  });

  it("keeps a claim Wraps created as created, and adds nothing when run again", async () => {
    const world: World = {
      orgs: { solo: ["acct"] },
      templates: [
        { key: "created", org: "solo", sesName: "Created" },
        { key: "legacy", org: "solo", sesName: "Legacy" },
      ],
      claims: [
        { org: "solo", account: "acct", name: "Created", createdByWraps: true },
      ],
    };

    const once = await backfill(world);
    const twice = await backfill(world, 2);

    expect(once.map((c) => [c.name, c.createdByWraps])).toEqual([
      ["Created", true],
      ["Legacy", false],
    ]);
    expect(twice.map((c) => [c.name, c.createdByWraps])).toEqual([
      ["Created", true],
      ["Legacy", false],
    ]);
  });
});

describe("migration 0107: drop update-only claims on unused names, then backfill again", () => {
  it("runs the prune before 0106's backfill statement", () => {
    const statements = backfillStatements("0107_");

    expect(statements).toHaveLength(2);
    expect(statements[0]?.startsWith(DELETE_CLAIMS)).toBe(true);
    expect(statements[1]).toEqual(backfillStatements("0106_")[0]);
  });

  it("drops an update-only claim on a name no template of its org uses, and keeps the rest", async () => {
    const claims = await backfill(
      {
        orgs: { solo: ["acct"], other: ["acct2"] },
        templates: [
          // Unpublished: no SES name any more.
          { key: "unpublished", org: "solo", sesName: null },
          // Still published under "Kept", though too long ago to be claimed
          // again by the backfill, so only the prune decides.
          {
            key: "kept",
            org: "solo",
            sesName: "Kept",
            publishedBeforeAccount: true,
          },
          {
            key: "createdkept",
            org: "solo",
            sesName: "CreatedKept",
            publishedBeforeAccount: true,
          },
          // Another org's template doesn't keep this org's claim.
          {
            key: "elsewhere",
            org: "other",
            sesName: "Elsewhere",
            publishedBeforeAccount: true,
          },
        ],
        claims: [
          { org: "solo", account: "acct", name: "Gone", createdByWraps: false },
          { org: "solo", account: "acct", name: "Kept", createdByWraps: false },
          {
            org: "solo",
            account: "acct",
            name: "Elsewhere",
            createdByWraps: false,
          },
          {
            org: "solo",
            account: "acct",
            name: "CreatedGone",
            createdByWraps: true,
          },
          {
            org: "solo",
            account: "acct",
            name: "CreatedKept",
            createdByWraps: true,
          },
        ],
      },
      1,
      "0107_"
    );

    expect(claims.map((c) => [c.name, c.createdByWraps])).toEqual([
      ["CreatedGone", true],
      ["CreatedKept", true],
      ["Kept", false],
    ]);
  });

  it("claims a template published after 0106 and keeps the claims already there", async () => {
    const claims = await backfill(
      {
        orgs: { solo: ["acct"] },
        templates: [
          { key: "created", org: "solo", sesName: "Created" },
          { key: "later", org: "solo", sesName: "Later" },
        ],
        claims: [
          {
            org: "solo",
            account: "acct",
            name: "Created",
            createdByWraps: true,
          },
        ],
      },
      1,
      "0107_"
    );

    expect(claims.map((c) => [c.name, c.createdByWraps])).toEqual([
      ["Created", true],
      ["Later", false],
    ]);
  });
});
