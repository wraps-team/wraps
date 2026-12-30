import { inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "../index";
import {
  findUnresolvedReference,
  type ReferenceKind,
} from "../repositories/references";
import {
  awsAccount,
  brandKit,
  organization,
  segment,
  template,
  topic,
} from "../schema";
import type { TenantScope } from "../tenant-scope";

const suffix = crypto.randomUUID().slice(0, 8);
const orgA = `repo-references-org-a-${suffix}`;
const orgB = `repo-references-org-b-${suffix}`;
const KINDS: [ReferenceKind, string][] = [
  ["template", "Template not found"],
  ["awsAccount", "AWS account not found"],
  ["topic", "Topic not found"],
  ["segment", "Segment not found"],
  ["brandKit", "Brand kit not found"],
];
const scopeA: TenantScope = { organizationId: orgA, tenantId: null };
/** Each organization owns one row of every kind under this id. */
const idOf = (kind: ReferenceKind, organizationId: string) =>
  `${organizationId}-${kind}`;

describe("Repository: references", () => {
  beforeAll(async () => {
    for (const organizationId of [orgA, orgB]) {
      const row = (kind: ReferenceKind) => ({
        id: idOf(kind, organizationId),
        organizationId,
        name: kind,
      });
      await db.insert(organization).values({
        id: organizationId,
        name: organizationId,
        slug: organizationId,
        createdAt: new Date(),
      });
      await db.insert(template).values({ ...row("template"), content: {} });
      await db.insert(awsAccount).values({
        ...row("awsAccount"),
        accountId: "111122223333",
        region: "us-east-1",
        roleArn: "arn:aws:iam::111122223333:role/references",
        externalId: idOf("awsAccount", organizationId),
      });
      await db
        .insert(topic)
        .values({ ...row("topic"), slug: idOf("topic", organizationId) });
      await db
        .insert(segment)
        .values({ ...row("segment"), condition: { logic: "AND", groups: [] } });
      await db.insert(brandKit).values(row("brandKit"));
    }
  });

  afterAll(async () => {
    await db.delete(organization).where(inArray(organization.id, [orgA, orgB]));
  });

  it.each(KINDS)(
    "resolves only the organization's own %s",
    async (kind, error) => {
      const check = (...ids: string[]) =>
        findUnresolvedReference([{ kind, ids }], scopeA);

      expect(await check(idOf(kind, orgA))).toBeNull();
      expect(await check(idOf(kind, orgA), idOf(kind, orgA))).toBeNull();
      expect(await check(idOf(kind, orgB))).toBe(error);
      expect(await check(idOf(kind, orgA), idOf(kind, orgB))).toBe(error);
      expect(await check("missing")).toBe(error);
    }
  );

  it("lets a tenant name the organization's rows only where a table has no tenants", async () => {
    const tenantScope = { ...scopeA, tenantId: crypto.randomUUID() };
    const actual: Record<string, string | null> = {};
    for (const [kind] of KINDS) {
      actual[kind] = await findUnresolvedReference(
        [{ kind, ids: [idOf(kind, orgA)] }],
        tenantScope
      );
    }

    expect(actual).toEqual({
      template: null,
      awsAccount: null,
      topic: "Topic not found",
      segment: "Segment not found",
      brandKit: null,
    });
  });

  it("reads null, undefined and an empty string as no id", async () => {
    const refs = KINDS.map(([kind]) => ({ kind, ids: [null, undefined, ""] }));

    expect(await findUnresolvedReference(refs, scopeA)).toBeNull();
  });

  it("reports the first unresolved reference in the caller's order", async () => {
    const refs = KINDS.map(([kind]) => ({ kind, ids: ["missing"] }));

    expect(await findUnresolvedReference(refs, scopeA)).toBe(
      "Template not found"
    );
    expect(await findUnresolvedReference(refs.toReversed(), scopeA)).toBe(
      "Brand kit not found"
    );
  });
});
