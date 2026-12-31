import { eq, sql } from "drizzle-orm";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CONCURRENT_INDEXES } from "../../scripts/index-manifest";
import { db } from "../index";
import {
  findContactByEmailHash,
  findContactByExternalId,
  findContactByPhoneHash,
  insertContact,
} from "../repositories/contacts";
import { findTopicBySlug } from "../repositories/topics";
import {
  batchSend,
  contact,
  organization,
  segment,
  tenant,
  topic,
  workflow,
} from "../schema";
import { ownScope } from "../tenant-scope";

const suffix = crypto.randomUUID().slice(0, 8);

const orgA = `tenant-schema-org-a-${suffix}`;
const orgB = `tenant-schema-org-b-${suffix}`;
const orgC = `tenant-schema-org-c-${suffix}`;

const tenantA1 = crypto.randomUUID();
const tenantA2 = crypto.randomUUID();
const tenantB1 = crypto.randomUUID();
const tenantC1 = crypto.randomUUID();

type PgFailure = { code?: string; constraint?: string };

/** Runs a statement that must fail and returns Postgres's code and constraint. */
async function pgFailure(run: () => PromiseLike<unknown>): Promise<PgFailure> {
  try {
    await run();
  } catch (error) {
    // drizzle wraps the driver error and keeps it on `cause`.
    const source = (error as { cause?: unknown }).cause ?? error;
    const { code, constraint } = source as PgFailure;
    return { code, constraint };
  }
  throw new Error("expected the statement to be refused");
}

async function count(table: string, organizationId: string): Promise<number> {
  const result = await db.execute(
    sql`select count(*)::int as n from ${sql.identifier(table)} where organization_id = ${organizationId}`
  );
  return Number((result.rows[0] as { n: number }).n);
}

// These tests need a database built from the schema with `drizzle-kit push`: the
// migrations leave the own and per-tenant indexes to scripts/migrate-indexes.ts.
describe("tenant schema", () => {
  beforeAll(async () => {
    await db.insert(organization).values(
      [orgA, orgB, orgC].map((id) => ({
        id,
        name: id,
        slug: id,
        createdAt: new Date(),
      }))
    );
    await db.insert(tenant).values([
      { id: tenantA1, organizationId: orgA, name: "acme" },
      { id: tenantA2, organizationId: orgA, name: "globex" },
      { id: tenantB1, organizationId: orgB, name: "acme" },
      { id: tenantC1, organizationId: orgC, name: "initech" },
    ]);
  });

  afterAll(async () => {
    for (const id of [orgA, orgB, orgC]) {
      // Org delete cascades to every row below it.
      await db.delete(organization).where(eq(organization.id, id));
    }
  });

  describe("tenant table", () => {
    it("refuses a second tenant with the same name in one organization", async () => {
      const failure = await pgFailure(() =>
        db.insert(tenant).values({ organizationId: orgA, name: "acme" })
      );
      expect(failure).toEqual({
        code: "23505",
        constraint: "tenant_org_name_idx",
      });
    });

    it("lets another organization use the same tenant name", async () => {
      const [row] = await db
        .select()
        .from(tenant)
        .where(eq(tenant.id, tenantB1));
      expect(row?.name).toBe("acme");
    });

    it("defaults the optional columns to null", async () => {
      const [row] = await db
        .select()
        .from(tenant)
        .where(eq(tenant.id, tenantA1));
      expect(row).toMatchObject({
        displayName: null,
        logo: null,
        brandColor: null,
        defaultFrom: null,
        defaultFromName: null,
        defaultReplyTo: null,
        defaultAwsAccountId: null,
        deletedAt: null,
      });
    });
  });

  describe("existing rows and inserts without a tenant", () => {
    it("inserts into all five tables with tenant_id null", async () => {
      const [c] = await db
        .insert(contact)
        .values({
          organizationId: orgA,
          email: `plain-${suffix}@example.com`,
          emailHash: `plain-${suffix}`,
        })
        .returning();
      const [t] = await db
        .insert(topic)
        .values({ organizationId: orgA, name: "Plain", slug: "plain" })
        .returning();
      const [s] = await db
        .insert(segment)
        .values({
          organizationId: orgA,
          name: "Plain",
          condition: {
            type: "group",
            operator: "and",
            conditions: [],
          } as never,
        })
        .returning();
      const [b] = await db
        .insert(batchSend)
        .values({ organizationId: orgA })
        .returning();
      const [w] = await db
        .insert(workflow)
        .values({ organizationId: orgA, name: "Plain" })
        .returning();
      expect(
        [c, t, s, b, w].map((row) => (row as { tenantId: unknown }).tenantId)
      ).toEqual([null, null, null, null, null]);
    });

    it("keeps message_send.tenant_name nullable with no foreign key", async () => {
      const column = await db.execute(
        sql`select is_nullable from information_schema.columns
            where table_name = 'message_send' and column_name = 'tenant_name'`
      );
      expect(column.rows).toEqual([{ is_nullable: "YES" }]);

      const constraints = await db.execute(
        sql`select conname from pg_constraint
            where conrelid = 'message_send'::regclass
              and conname like '%tenant%'`
      );
      expect(constraints.rows).toEqual([]);
    });
  });

  describe("unique indexes", () => {
    // A value is unique among the organization's own rows, and again within
    // each tenant. The same value may sit in the organization and in any tenant.
    type Scope = string | null;
    const allowed: Array<[string, Scope, Scope]> = [
      ["own, then tenant", null, tenantA1],
      ["tenant, then own", tenantA1, null],
      ["tenant A, then tenant B", tenantA1, tenantA2],
    ];
    const refused: Array<[string, Scope, string]> = [
      ["own, then own", null, "own"],
      ["tenant, then the same tenant", tenantA1, "tenant"],
    ];

    const contactFields = [
      ["email hash", "emailHash", "dup-email", "email"],
      ["phone hash", "phoneHash", "dup-phone", "phone"],
      ["external id", "externalId", "dup-ext", "external_id"],
    ] as const;

    for (const [label, field, prefix, column] of contactFields) {
      describe(`contact ${label}`, () => {
        it.each(refused)(
          "refuses a second contact (%s)",
          async (_l, tenantId, kind) => {
            const value = `${prefix}-${crypto.randomUUID()}`;
            await db
              .insert(contact)
              .values({ organizationId: orgA, tenantId, [field]: value });
            const failure = await pgFailure(() =>
              db
                .insert(contact)
                .values({ organizationId: orgA, tenantId, [field]: value })
            );
            expect(failure).toMatchObject({
              code: "23505",
              constraint: `contact_unique_${kind}_${column}_idx`,
            });
          }
        );

        it.each(allowed)(
          "accepts a second contact (%s)",
          async (_l, first, second) => {
            const value = `${prefix}-${crypto.randomUUID()}`;
            await db.insert(contact).values({
              organizationId: orgA,
              tenantId: first,
              [field]: value,
            });
            await db.insert(contact).values({
              organizationId: orgA,
              tenantId: second,
              [field]: value,
            });
          }
        );
      });
    }

    it("accepts any number of contacts without the value", async () => {
      for (const tenantId of [null, null, tenantA1, tenantA1]) {
        await db.insert(contact).values({ organizationId: orgA, tenantId });
      }
    });

    describe("topic slug", () => {
      const values = (tenantId: Scope, slug: string) => ({
        organizationId: orgA,
        tenantId,
        name: slug,
        slug,
      });

      it.each(refused)(
        "refuses a second topic (%s)",
        async (_l, tenantId, kind) => {
          const slug = `dup-slug-${crypto.randomUUID()}`;
          await db.insert(topic).values(values(tenantId, slug));
          const failure = await pgFailure(() =>
            db.insert(topic).values(values(tenantId, slug))
          );
          expect(failure).toEqual({
            code: "23505",
            constraint: `topic_unique_${kind}_slug_idx`,
          });
        }
      );

      it.each(allowed)(
        "accepts a second topic (%s)",
        async (_l, first, second) => {
          const slug = `dup-slug-${crypto.randomUUID()}`;
          await db.insert(topic).values(values(first, slug));
          await db.insert(topic).values(values(second, slug));
        }
      );
    });

    it("lets one of two simultaneous inserts of an own email hash win", async () => {
      const emailHash = `race-${crypto.randomUUID()}`;
      // Both start before either transaction opens: the pool has 2 connections.
      const results = await Promise.all([
        insertContact({ organizationId: orgA, tenantId: null, emailHash }),
        insertContact({ organizationId: orgA, tenantId: null, emailHash }),
      ]);
      expect(results.filter((row) => row !== null)).toHaveLength(1);
      expect(results.filter((row) => row === null)).toHaveLength(1);
      const rows = await db
        .select({ id: contact.id })
        .from(contact)
        .where(eq(contact.emailHash, emailHash));
      expect(rows).toHaveLength(1);
    });

    it("has dropped the four organization-wide unique indexes", async () => {
      const result = await db.execute(
        sql`select indexname from pg_indexes
            where indexname in (
              'contact_unique_org_email_idx',
              'contact_unique_org_phone_idx',
              'contact_unique_org_external_id_idx',
              'topic_unique_org_slug_idx')`
      );
      expect(result.rows).toEqual([]);
    });

    // Postgres prints the case over several lines.
    const ownWhere = (extra: string) =>
      `WHERE (\nCASE\n    WHEN (tenant_id IS NULL) THEN true\n    ELSE false\nEND AND (${extra} IS NOT NULL))`;

    // The test database is built from the schema (drizzle-kit push), production
    // from the manifest. Both are checked against this one expected list.
    const expectedIndexes: Record<string, string> = {
      contact_unique_own_email_idx: `CREATE UNIQUE INDEX contact_unique_own_email_idx ON public.contact USING btree (organization_id, email_hash) ${ownWhere("email_hash")}`,
      contact_unique_own_phone_idx: `CREATE UNIQUE INDEX contact_unique_own_phone_idx ON public.contact USING btree (organization_id, phone_hash) ${ownWhere("phone_hash")}`,
      contact_unique_own_external_id_idx: `CREATE UNIQUE INDEX contact_unique_own_external_id_idx ON public.contact USING btree (organization_id, external_id) ${ownWhere("external_id")}`,
      topic_unique_own_slug_idx:
        "CREATE UNIQUE INDEX topic_unique_own_slug_idx ON public.topic USING btree (organization_id, slug) WHERE \nCASE\n    WHEN (tenant_id IS NULL) THEN true\n    ELSE false\nEND",
      contact_unique_tenant_email_idx:
        "CREATE UNIQUE INDEX contact_unique_tenant_email_idx ON public.contact USING btree (organization_id, tenant_id, email_hash) WHERE ((tenant_id IS NOT NULL) AND (email_hash IS NOT NULL))",
      contact_unique_tenant_phone_idx:
        "CREATE UNIQUE INDEX contact_unique_tenant_phone_idx ON public.contact USING btree (organization_id, tenant_id, phone_hash) WHERE ((tenant_id IS NOT NULL) AND (phone_hash IS NOT NULL))",
      contact_unique_tenant_external_id_idx:
        "CREATE UNIQUE INDEX contact_unique_tenant_external_id_idx ON public.contact USING btree (organization_id, tenant_id, external_id) WHERE ((tenant_id IS NOT NULL) AND (external_id IS NOT NULL))",
      topic_unique_tenant_slug_idx:
        "CREATE UNIQUE INDEX topic_unique_tenant_slug_idx ON public.topic USING btree (organization_id, tenant_id, slug) WHERE (tenant_id IS NOT NULL)",
      contact_org_tenant_id_idx:
        "CREATE INDEX contact_org_tenant_id_idx ON public.contact USING btree (organization_id, tenant_id, id)",
      segment_org_tenant_idx:
        "CREATE INDEX segment_org_tenant_idx ON public.segment USING btree (organization_id, tenant_id) WHERE (tenant_id IS NOT NULL)",
      batch_send_org_tenant_idx:
        "CREATE INDEX batch_send_org_tenant_idx ON public.batch_send USING btree (organization_id, tenant_id) WHERE (tenant_id IS NOT NULL)",
      workflow_org_tenant_idx:
        "CREATE INDEX workflow_org_tenant_idx ON public.workflow USING btree (organization_id, tenant_id) WHERE (tenant_id IS NOT NULL)",
    };

    it("builds each own and per-tenant index exactly as expected", async () => {
      const names = Object.keys(expectedIndexes);
      const result = await db.execute(
        sql`select c.relname as name, pg_get_indexdef(i.indexrelid) as def
            from pg_index i join pg_class c on c.oid = i.indexrelid
            where c.relname = any(${sql.raw(`array[${names.map((n) => `'${n}'`).join(",")}]`)})`
      );
      const actual = Object.fromEntries(
        (result.rows as Array<{ name: string; def: string }>).map((r) => [
          r.name,
          r.def,
        ])
      );
      expect(actual).toEqual(expectedIndexes);
    });

    it("has a manifest entry for each, defining the same index", async () => {
      // Production builds these from the manifest's DDL. Build each one on a
      // temp copy of its table inside a transaction that is rolled back, and
      // compare what Postgres makes of it with the schema-built index.
      const entries = CONCURRENT_INDEXES.filter(
        (entry) => entry.name in expectedIndexes
      );
      expect(entries.map((entry) => entry.name).sort()).toEqual(
        Object.keys(expectedIndexes).sort()
      );

      const fromManifest: Record<string, string> = {};
      await db
        .transaction(async (tx) => {
          for (const entry of entries) {
            const table = /ON "(\w+)"/.exec(entry.ddl)?.[1];
            if (!table) {
              throw new Error(`no table in the DDL of ${entry.name}`);
            }
            const copy = `cmp_${table}`;
            await tx.execute(
              sql.raw(
                `create temp table if not exists ${copy} (like "${table}")`
              )
            );
            const ddl = entry.ddl
              .replace(" CONCURRENTLY", "")
              .replace(" IF NOT EXISTS", "")
              .replace(`"${entry.name}"`, `"cmp_${entry.name}"`)
              .replace(`ON "${table}"`, `ON ${copy}`);
            await tx.execute(sql.raw(ddl));
            const result = await tx.execute(
              sql`select pg_get_indexdef(('cmp_' || ${entry.name})::regclass) as def`
            );
            fromManifest[entry.name] = (result.rows[0] as { def: string }).def;
          }
          tx.rollback();
        })
        .catch((error: unknown) => {
          if ((error as Error).message !== "Rollback") {
            throw error;
          }
        });

      // Only the table's schema, its cmp_ prefix and the index's name differ.
      const normalize = (def: string) =>
        def
          .replace(/ ON (?:\w+\.)?(?:cmp_)?(\w+) USING /, " ON $1 USING ")
          .replace(/INDEX \S+ ON/, "INDEX <name> ON");
      expect(
        Object.fromEntries(
          Object.entries(fromManifest).map(([name, def]) => [
            name,
            normalize(def),
          ])
        )
      ).toEqual(
        Object.fromEntries(
          Object.entries(expectedIndexes).map(([name, def]) => [
            name,
            normalize(def),
          ])
        )
      );
    });

    it("declares the same WHERE in the schema as in the manifest", () => {
      // drizzle-kit push ignores a changed WHERE under an unchanged name, so
      // the test database can't show a schema that has drifted from the manifest.
      const dialect = new PgDialect();
      const declared = Object.fromEntries(
        [contact, topic]
          .flatMap((table) => getTableConfig(table).indexes)
          .filter((i) => i.config.name?.includes("_unique_own_"))
          .map((i) => [
            i.config.name,
            i.config.where && dialect.sqlToQuery(i.config.where).sql,
          ])
      );
      const built = Object.fromEntries(
        CONCURRENT_INDEXES.filter((e) => e.name.includes("_unique_own_")).map(
          (e) => [e.name, e.ddl.split(" WHERE ")[1]]
        )
      );
      expect(Object.keys(declared)).toHaveLength(4);
      expect(declared).toEqual(built);
    });

    describe("an own lookup can use its index", () => {
      // The lookups filter with inScope's `case`, so an index serves them only
      // when its WHERE holds the same expression. Each one is planned on a
      // temporary copy of its table that has just this index, with sequential
      // scans off: nothing but the WHERE decides whether the plan names it.
      type Capture = { query: string; params: unknown[] };
      async function captureSql(run: () => Promise<unknown>): Promise<Capture> {
        const session = (
          db as unknown as { _: { session: { logger: unknown } } }
        )._.session;
        const seen: Capture[] = [];
        const previous = session.logger;
        session.logger = {
          logQuery: (query: string, params: unknown[]) =>
            seen.push({ query, params }),
        };
        try {
          await run();
        } finally {
          session.logger = previous;
        }
        const main = seen.find((entry) =>
          /"(contact|topic)"/.test(entry.query)
        );
        if (!main) {
          throw new Error("the lookup sent no query on contact or topic");
        }
        return main;
      }

      const literal = (value: unknown) =>
        `'${String(value).replaceAll("'", "''")}'`;
      const scope = ownScope(orgA);
      const cases: Array<[string, string, string, () => Promise<unknown>]> = [
        [
          "findContactByEmailHash",
          "contact_unique_own_email_idx",
          "contact",
          () => findContactByEmailHash("h", scope),
        ],
        [
          "findContactByPhoneHash",
          "contact_unique_own_phone_idx",
          "contact",
          () => findContactByPhoneHash("h", scope),
        ],
        [
          "findContactByExternalId",
          "contact_unique_own_external_id_idx",
          "contact",
          () => findContactByExternalId("h", scope),
        ],
        [
          "findTopicBySlug",
          "topic_unique_own_slug_idx",
          "topic",
          () => findTopicBySlug("h", scope),
        ],
      ];

      it.each(cases)("%s uses %s", async (_name, indexName, table, run) => {
        const { query, params } = await captureSql(run);
        const entry = CONCURRENT_INDEXES.find((e) => e.name === indexName);
        if (!entry) {
          throw new Error(`${indexName} is not in the manifest`);
        }
        const tempName = `cmp_plan_${indexName}`;
        const ddl = entry.ddl
          .replace(" CONCURRENTLY", "")
          .replace(" IF NOT EXISTS", "")
          .replace(`"${indexName}"`, `"${tempName}"`);
        let plan = "";
        await db
          .transaction(async (tx) => {
            // The temporary table shadows public.<table> for the unqualified
            // name in the query.
            await tx.execute(
              sql.raw(`create temp table ${table} (like public.${table})`)
            );
            await tx.execute(sql.raw(ddl));
            await tx.execute(sql`set local enable_seqscan = off`);
            await tx.execute(
              sql`set local plan_cache_mode = force_custom_plan`
            );
            await tx.execute(sql.raw(`prepare cmp_plan_stmt as ${query}`));
            try {
              const explained = await tx.execute(
                sql.raw(
                  `explain execute cmp_plan_stmt${params.length ? `(${params.map(literal).join(",")})` : ""}`
                )
              );
              plan = (explained.rows as Array<Record<string, string>>)
                .map((row) => Object.values(row)[0])
                .join("\n");
            } finally {
              await tx.execute(sql`deallocate cmp_plan_stmt`);
            }
            tx.rollback();
          })
          .catch((error: unknown) => {
            if ((error as Error).message !== "Rollback") {
              throw error;
            }
          });
        expect(plan).toContain(tempName);
      });
    });
  });

  describe("foreign keys to tenant", () => {
    const cases: Array<[string, (tenantId: string) => PromiseLike<unknown>]> = [
      [
        "contact_org_tenant_fk",
        (tenantId) =>
          db.insert(contact).values({ organizationId: orgA, tenantId }),
      ],
      [
        "topic_org_tenant_fk",
        (tenantId) =>
          db.insert(topic).values({
            organizationId: orgA,
            tenantId,
            name: "x",
            slug: `x-${crypto.randomUUID()}`,
          }),
      ],
      [
        "segment_org_tenant_fk",
        (tenantId) =>
          db.insert(segment).values({
            organizationId: orgA,
            tenantId,
            name: "x",
            condition: {
              type: "group",
              operator: "and",
              conditions: [],
            } as never,
          }),
      ],
      [
        "batch_send_org_tenant_fk",
        (tenantId) =>
          db.insert(batchSend).values({ organizationId: orgA, tenantId }),
      ],
      [
        "workflow_org_tenant_fk",
        (tenantId) =>
          db
            .insert(workflow)
            .values({ organizationId: orgA, tenantId, name: "x" }),
      ],
    ];

    it.each(cases)(
      "%s refuses another organization's tenant",
      async (constraint, insert) => {
        const failure = await pgFailure(() => insert(tenantB1));
        expect(failure).toEqual({ code: "23503", constraint });
      }
    );

    it.each(cases)(
      "%s refuses a tenant id that does not exist",
      async (constraint, insert) => {
        const failure = await pgFailure(() => insert(crypto.randomUUID()));
        expect(failure).toEqual({ code: "23503", constraint });
      }
    );

    it.each(cases)(
      "%s accepts the organization's own tenant",
      async (_c, insert) => {
        await insert(tenantA2);
      }
    );

    it("uses no action as the delete rule on all five foreign keys", async () => {
      const result = await db.execute(
        sql`select conname, confdeltype from pg_constraint
            where contype = 'f' and conname like '%\\_org\\_tenant\\_fk'
            order by conname`
      );
      expect(result.rows).toEqual(
        [
          "batch_send_org_tenant_fk",
          "contact_org_tenant_fk",
          "segment_org_tenant_fk",
          "topic_org_tenant_fk",
          "workflow_org_tenant_fk",
        ].map((conname) => ({ conname, confdeltype: "a" }))
      );
    });

    it("refuses to delete a tenant that has a contact", async () => {
      await db
        .insert(contact)
        .values({ organizationId: orgC, tenantId: tenantC1 });
      const failure = await pgFailure(() =>
        db.delete(tenant).where(eq(tenant.id, tenantC1))
      );
      expect(failure).toEqual({
        code: "23503",
        constraint: "contact_org_tenant_fk",
      });
    });

    it("deletes an organization whose tenant has rows in all five tables", async () => {
      const org = `tenant-schema-org-d-${suffix}`;
      const tid = crypto.randomUUID();
      await db
        .insert(organization)
        .values({ id: org, name: org, slug: org, createdAt: new Date() });
      await db
        .insert(tenant)
        .values({ id: tid, organizationId: org, name: "doomed" });
      await db.insert(contact).values({ organizationId: org, tenantId: tid });
      await db.insert(topic).values({
        organizationId: org,
        tenantId: tid,
        name: "t",
        slug: "t",
      });
      await db.insert(segment).values({
        organizationId: org,
        tenantId: tid,
        name: "s",
        condition: { type: "group", operator: "and", conditions: [] } as never,
      });
      await db.insert(batchSend).values({ organizationId: org, tenantId: tid });
      await db
        .insert(workflow)
        .values({ organizationId: org, tenantId: tid, name: "w" });

      await db.delete(organization).where(eq(organization.id, org));

      for (const table of [
        "tenant",
        "contact",
        "topic",
        "segment",
        "batch_send",
        "workflow",
      ]) {
        expect(await count(table, org)).toBe(0);
      }
    });
  });
});
