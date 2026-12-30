import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../index";
import {
  batchSend,
  contact,
  organization,
  segment,
  tenant,
  topic,
  workflow,
} from "../schema";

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
    // The four existing unique indexes still key on (organization_id, <value>)
    // alone, so the cases where the same address fits in tenant A, in tenant B
    // and in the organization's own contacts cannot be tested yet: add them in
    // the change that replaces those indexes. What holds today is the old
    // behavior: one row per value per organization, whatever its tenant.
    const placements: Array<[string, string | null, string | null]> = [
      ["own, then own", null, null],
      ["own, then tenant", null, tenantA1],
      ["tenant, then own", tenantA1, null],
      ["tenant, then same tenant", tenantA1, tenantA1],
      ["tenant, then another tenant", tenantA1, tenantA2],
    ];

    it.each(placements)(
      "still refuses a second contact with the same email hash (%s)",
      async (_label, first, second) => {
        const emailHash = `dup-email-${crypto.randomUUID()}`;
        await db
          .insert(contact)
          .values({ organizationId: orgA, tenantId: first, emailHash });
        const failure = await pgFailure(() =>
          db
            .insert(contact)
            .values({ organizationId: orgA, tenantId: second, emailHash })
        );
        expect(failure).toMatchObject({ code: "23505" });
      }
    );

    it.each(placements)(
      "still refuses a second contact with the same phone hash (%s)",
      async (_label, first, second) => {
        const phoneHash = `dup-phone-${crypto.randomUUID()}`;
        await db
          .insert(contact)
          .values({ organizationId: orgA, tenantId: first, phoneHash });
        const failure = await pgFailure(() =>
          db
            .insert(contact)
            .values({ organizationId: orgA, tenantId: second, phoneHash })
        );
        expect(failure).toMatchObject({
          code: "23505",
          constraint: "contact_unique_org_phone_idx",
        });
      }
    );

    it.each(placements)(
      "still refuses a second contact with the same external id (%s)",
      async (_label, first, second) => {
        const externalId = `dup-ext-${crypto.randomUUID()}`;
        await db
          .insert(contact)
          .values({ organizationId: orgA, tenantId: first, externalId });
        const failure = await pgFailure(() =>
          db
            .insert(contact)
            .values({ organizationId: orgA, tenantId: second, externalId })
        );
        expect(failure).toMatchObject({
          code: "23505",
          constraint: "contact_unique_org_external_id_idx",
        });
      }
    );

    it.each(placements)(
      "still refuses a second topic with the same slug (%s)",
      async (_label, first, second) => {
        const slug = `dup-slug-${crypto.randomUUID()}`;
        await db
          .insert(topic)
          .values({ organizationId: orgA, tenantId: first, name: slug, slug });
        const failure = await pgFailure(() =>
          db.insert(topic).values({
            organizationId: orgA,
            tenantId: second,
            name: slug,
            slug,
          })
        );
        expect(failure).toEqual({
          code: "23505",
          constraint: "topic_unique_org_slug_idx",
        });
      }
    );

    it("keeps the four existing unique indexes", async () => {
      const result = await db.execute(
        sql`select indexname from pg_indexes
            where indexname in (
              'contact_unique_org_email_idx',
              'contact_unique_org_phone_idx',
              'contact_unique_org_external_id_idx',
              'topic_unique_org_slug_idx')`
      );
      expect(result.rows).toHaveLength(4);
    });

    it("declares the per-tenant indexes, each unique, partial and led by organization_id", async () => {
      const result = await db.execute(
        sql`select c.relname as name, i.indisunique as is_unique,
                   pg_get_indexdef(i.indexrelid) as def
            from pg_index i join pg_class c on c.oid = i.indexrelid
            where c.relname in (
              'contact_unique_tenant_email_idx',
              'contact_unique_tenant_phone_idx',
              'contact_unique_tenant_external_id_idx',
              'topic_unique_tenant_slug_idx')
            order by c.relname`
      );
      const rows = result.rows as Array<{
        name: string;
        is_unique: boolean;
        def: string;
      }>;
      expect(rows.map((r) => r.name)).toEqual([
        "contact_unique_tenant_email_idx",
        "contact_unique_tenant_external_id_idx",
        "contact_unique_tenant_phone_idx",
        "topic_unique_tenant_slug_idx",
      ]);
      for (const row of rows) {
        expect(row.is_unique).toBe(true);
        expect(row.def).toContain("(organization_id, tenant_id,");
        expect(row.def).toMatch(/WHERE .*tenant_id IS NOT NULL/);
      }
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
