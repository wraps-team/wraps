import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { db } from "../index";
import {
  cancelBroadcast,
  checkSegmentUsable,
  countBroadcastRecipients,
  countBroadcastSkipped,
  getBroadcastClickBreakdown,
  getBroadcastSendOutcomes,
  getBroadcastSendOutcomesForBatches,
  getSampleRecipientsWithProperties,
  listBroadcastRecipients,
  listBroadcasts,
  recordBroadcastReap,
  setBroadcastStatus,
} from "../repositories/broadcasts";
import {
  awsAccount,
  batchSend,
  contact,
  messageSend,
  organization,
  segment,
} from "../schema";

const orgId = `repo-broadcast-test-org-${crypto.randomUUID().slice(0, 8)}`;

const contactA = {
  id: `repo-bc-contact-a-${crypto.randomUUID().slice(0, 8)}`,
  organizationId: orgId,
  email: "a@example.com",
  emailHash: `hash-a-${crypto.randomUUID().slice(0, 8)}`,
  emailStatus: "active" as const,
  jobTitle: "Head of Growth",
  properties: { companyName: "Acme", dashboardUrl: "https://acme.example.com" },
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
};

const contactB = {
  id: `repo-bc-contact-b-${crypto.randomUUID().slice(0, 8)}`,
  organizationId: orgId,
  email: "b@example.com",
  emailHash: `hash-b-${crypto.randomUUID().slice(0, 8)}`,
  emailStatus: "active" as const,
  properties: {},
  createdAt: new Date("2026-01-02"),
  updatedAt: new Date("2026-01-02"),
};

describe("Repository: getSampleRecipientsWithProperties", () => {
  beforeAll(async () => {
    await db
      .insert(organization)
      .values({
        id: orgId,
        name: "Broadcast Repo Test Org",
        slug: `bc-repo-test-${orgId.slice(-8)}`,
        createdAt: new Date(),
      })
      .onConflictDoNothing();

    await db.insert(contact).values([contactA, contactB]).onConflictDoNothing();
  });

  afterAll(async () => {
    await db.delete(contact).where(eq(contact.organizationId, orgId));
    await db.delete(organization).where(eq(organization.id, orgId));
  });

  it("includes the properties field for each contact", async () => {
    const { contacts } = await getSampleRecipientsWithProperties(
      { organizationId: orgId, tenantId: null },
      "email"
    );

    expect(contacts.length).toBeGreaterThanOrEqual(2);

    const contactWithProps = contacts.find((c) => c.id === contactA.id);
    expect(contactWithProps).toBeDefined();
    expect(contactWithProps?.properties).toEqual({
      companyName: "Acme",
      dashboardUrl: "https://acme.example.com",
    });
  });

  it("includes jobTitle, which broadcast variable mappings can target", async () => {
    const { contacts } = await getSampleRecipientsWithProperties(
      { organizationId: orgId, tenantId: null },
      "email"
    );

    const contactWithJobTitle = contacts.find((c) => c.id === contactA.id);
    expect(contactWithJobTitle?.jobTitle).toBe("Head of Growth");
    expect(contacts.find((c) => c.id === contactB.id)?.jobTitle).toBeNull();
  });

  it("returns contacts with empty properties as empty object", async () => {
    const { contacts } = await getSampleRecipientsWithProperties(
      { organizationId: orgId, tenantId: null },
      "email"
    );

    const contactWithoutProps = contacts.find((c) => c.id === contactB.id);
    expect(contactWithoutProps).toBeDefined();
    expect(contactWithoutProps?.properties).toEqual({});
  });

  it("returns totalCount matching the full audience size", async () => {
    const { totalCount } = await getSampleRecipientsWithProperties(
      { organizationId: orgId, tenantId: null },
      "email"
    );

    expect(totalCount).toBe(2);
  });

  it("respects the limit parameter", async () => {
    const { contacts } = await getSampleRecipientsWithProperties(
      { organizationId: orgId, tenantId: null },
      "email",
      undefined,
      1
    );

    expect(contacts).toHaveLength(1);
  });
});

/**
 * A segment whose condition compiles to no SQL must target nobody. Before this
 * was enforced, the segment clause was simply omitted and the broadcast widened
 * to every contact in the organization — the failure is silent and the blast
 * radius is a full-list send, so it is pinned against a real query.
 */
describe("Repository: countBroadcastRecipients fails closed on bad segments", () => {
  const badOrgId = `repo-bc-failclosed-org-${crypto.randomUUID().slice(0, 8)}`;
  const unknownFieldSegmentId = `repo-bc-seg-unknown-${crypto.randomUUID().slice(0, 8)}`;
  const badBucketSegmentId = `repo-bc-seg-bucket-${crypto.randomUUID().slice(0, 8)}`;
  const goodSegmentId = `repo-bc-seg-good-${crypto.randomUUID().slice(0, 8)}`;
  const goodSegmentIdB = `repo-bc-seg-good-b-${crypto.randomUUID().slice(0, 8)}`;

  const partitionCondition = (index: number) => ({
    logic: "AND" as const,
    groups: [
      {
        filters: [
          {
            field: "bucket",
            operator: "inBucket" as const,
            value: { buckets: 2, index },
          },
        ],
      },
    ],
  });

  const makeContact = (label: string) => ({
    id: `repo-bc-fc-${label}-${crypto.randomUUID().slice(0, 8)}`,
    organizationId: badOrgId,
    email: `${label}@fail-closed.example.com`,
    emailHash: `fc-hash-${label}-${crypto.randomUUID().slice(0, 8)}`,
    emailStatus: "active" as const,
    properties: {},
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
  });

  beforeAll(async () => {
    await db
      .insert(organization)
      .values({
        id: badOrgId,
        name: "Fail Closed Test Org",
        slug: `bc-fc-test-${badOrgId.slice(-8)}`,
        createdAt: new Date(),
      })
      .onConflictDoNothing();

    await db
      .insert(contact)
      .values([makeContact("x"), makeContact("y"), makeContact("z")])
      .onConflictDoNothing();

    await db
      .insert(segment)
      .values([
        {
          // Models a rollback: a stored operator/field this build cannot compile.
          id: unknownFieldSegmentId,
          organizationId: badOrgId,
          name: "Unknown field",
          condition: {
            logic: "AND",
            groups: [
              {
                filters: [
                  {
                    field: "fieldFromANewerRelease",
                    operator: "equals",
                    value: "x",
                  },
                ],
              },
            ],
          },
        },
        {
          id: badBucketSegmentId,
          organizationId: badOrgId,
          name: "Out of range partition",
          condition: {
            logic: "AND",
            groups: [
              {
                filters: [
                  {
                    field: "bucket",
                    operator: "inBucket",
                    value: { buckets: 6, index: 99 },
                  },
                ],
              },
            ],
          },
        },
        {
          id: goodSegmentId,
          organizationId: badOrgId,
          name: "Valid partition 1 of 2",
          condition: partitionCondition(1),
        },
        {
          id: goodSegmentIdB,
          organizationId: badOrgId,
          name: "Valid partition 2 of 2",
          condition: partitionCondition(2),
        },
      ])
      .onConflictDoNothing();
  });

  afterAll(async () => {
    await db.delete(segment).where(eq(segment.organizationId, badOrgId));
    await db.delete(contact).where(eq(contact.organizationId, badOrgId));
    await db.delete(organization).where(eq(organization.id, badOrgId));
  });

  it("counts the whole audience when no segment filter is applied", async () => {
    // Guards the test itself: proves 0 below is the segment clause working,
    // not an empty fixture.
    expect(
      await countBroadcastRecipients(
        { organizationId: badOrgId, tenantId: null },
        "email"
      )
    ).toBe(3);
  });

  it("counts nobody when the segment condition uses an unknown field", async () => {
    const count = await countBroadcastRecipients(
      { organizationId: badOrgId, tenantId: null },
      "email",
      {
        audienceType: "segment",
        segmentId: unknownFieldSegmentId,
      }
    );

    expect(count).toBe(0);
  });

  it("counts nobody when a partition filter is out of range", async () => {
    const count = await countBroadcastRecipients(
      { organizationId: badOrgId, tenantId: null },
      "email",
      {
        audienceType: "segment",
        segmentId: badBucketSegmentId,
      }
    );

    expect(count).toBe(0);
  });

  it("counts nobody when the segment has been deleted", async () => {
    const count = await countBroadcastRecipients(
      { organizationId: badOrgId, tenantId: null },
      "email",
      {
        audienceType: "segment",
        segmentId: `repo-bc-seg-missing-${crypto.randomUUID().slice(0, 8)}`,
      }
    );

    expect(count).toBe(0);
  });

  it("still counts valid partition segments, which tile the audience", async () => {
    // Asserting a per-partition size would be flaky — with 3 contacts across 2
    // buckets they can all hash into one. The invariant that holds regardless
    // of distribution is that the partitions sum to the whole audience.
    const [first, second] = await Promise.all([
      countBroadcastRecipients(
        { organizationId: badOrgId, tenantId: null },
        "email",
        {
          audienceType: "segment",
          segmentId: goodSegmentId,
        }
      ),
      countBroadcastRecipients(
        { organizationId: badOrgId, tenantId: null },
        "email",
        {
          audienceType: "segment",
          segmentId: goodSegmentIdB,
        }
      ),
    ]);

    expect(first + second).toBe(3);
  });

  it("reports why an unusable segment matched nobody", async () => {
    expect(
      await checkSegmentUsable(
        { organizationId: badOrgId, tenantId: null },
        unknownFieldSegmentId
      )
    ).toBe("no-valid-filters");
    expect(
      await checkSegmentUsable(
        { organizationId: badOrgId, tenantId: null },
        badBucketSegmentId
      )
    ).toBe("no-valid-filters");
    expect(
      await checkSegmentUsable(
        { organizationId: badOrgId, tenantId: null },
        goodSegmentId
      )
    ).toBe("ok");
    expect(
      await checkSegmentUsable(
        { organizationId: badOrgId, tenantId: null },
        "no-such-segment"
      )
    ).toBe("missing");
  });

  it("does not treat another org's segment as usable", async () => {
    expect(
      await checkSegmentUsable(
        { organizationId: orgId, tenantId: null },
        goodSegmentId
      )
    ).toBe("missing");

    const count = await countBroadcastRecipients(
      { organizationId: orgId, tenantId: null },
      "email",
      {
        audienceType: "segment",
        segmentId: goodSegmentId,
      }
    );

    expect(count).toBe(0);
  });
});

describe("Repository: listBroadcastRecipients", () => {
  const recipOrgId = `repo-recip-org-${crypto.randomUUID().slice(0, 8)}`;
  const crossOrgId = `repo-recip-crossorg-${crypto.randomUUID().slice(0, 8)}`;
  const recipAwsAccountId = `repo-recip-aws-${crypto.randomUUID().slice(0, 8)}`;
  const crossAwsAccountId = `repo-recip-cross-aws-${crypto.randomUUID().slice(0, 8)}`;
  const recipBatchId = `repo-recip-batch-${crypto.randomUUID().slice(0, 8)}`;

  const failed1Id = `repo-recip-msg-failed1-${crypto.randomUUID().slice(0, 8)}`;
  const failed2Id = `repo-recip-msg-failed2-${crypto.randomUUID().slice(0, 8)}`;
  const sent1Id = `repo-recip-msg-sent1-${crypto.randomUUID().slice(0, 8)}`;
  const sent2Id = `repo-recip-msg-sent2-${crypto.randomUUID().slice(0, 8)}`;
  const sent3Id = `repo-recip-msg-sent3-${crypto.randomUUID().slice(0, 8)}`;
  const crossOrgRowId = `repo-recip-msg-crossorg-${crypto.randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    await db
      .insert(organization)
      .values([
        {
          id: recipOrgId,
          name: "Recipients Repo Test Org",
          slug: `recip-repo-test-${recipOrgId.slice(-8)}`,
          createdAt: new Date(),
        },
        {
          id: crossOrgId,
          name: "Recipients Repo Cross Org",
          slug: `recip-repo-cross-${crossOrgId.slice(-8)}`,
          createdAt: new Date(),
        },
      ])
      .onConflictDoNothing();

    await db
      .insert(awsAccount)
      .values([
        {
          id: recipAwsAccountId,
          organizationId: recipOrgId,
          name: "Recip Test AWS Account",
          accountId: "111111111111",
          region: "us-east-1",
          roleArn: "arn:aws:iam::111111111111:role/recip-test-role",
          externalId: `recip-ext-id-${recipOrgId.slice(-8)}`,
        },
        {
          id: crossAwsAccountId,
          organizationId: crossOrgId,
          name: "Recip Cross Test AWS Account",
          accountId: "222222222222",
          region: "us-east-1",
          roleArn: "arn:aws:iam::222222222222:role/recip-cross-test-role",
          externalId: `recip-cross-ext-id-${crossOrgId.slice(-8)}`,
        },
      ])
      .onConflictDoNothing();

    await db
      .insert(batchSend)
      .values({
        id: recipBatchId,
        organizationId: recipOrgId,
        channel: "email",
        status: "completed",
      })
      .onConflictDoNothing();

    const baseCreatedAt = new Date("2026-02-01T00:00:00Z");
    const at = (offsetSeconds: number) =>
      new Date(baseCreatedAt.getTime() + offsetSeconds * 1000);

    await db
      .insert(messageSend)
      .values([
        {
          id: failed1Id,
          organizationId: recipOrgId,
          awsAccountId: recipAwsAccountId,
          channel: "email",
          sourceType: "batch",
          batchSendId: recipBatchId,
          recipient: "failed1@example.com",
          status: "failed",
          error: "Message rejected by recipient server",
          bounceType: "Permanent",
          bounceSubType: "General",
          createdAt: at(1),
        },
        {
          id: failed2Id,
          organizationId: recipOrgId,
          awsAccountId: recipAwsAccountId,
          channel: "email",
          sourceType: "batch",
          batchSendId: recipBatchId,
          recipient: "failed2@example.com",
          status: "failed",
          error: "Mailbox full",
          bounceType: "Transient",
          bounceSubType: "MailboxFull",
          createdAt: at(2),
        },
        {
          id: sent1Id,
          organizationId: recipOrgId,
          awsAccountId: recipAwsAccountId,
          channel: "email",
          sourceType: "batch",
          batchSendId: recipBatchId,
          recipient: "sent1@example.com",
          status: "sent",
          createdAt: at(3),
        },
        {
          id: sent2Id,
          organizationId: recipOrgId,
          awsAccountId: recipAwsAccountId,
          channel: "email",
          sourceType: "batch",
          batchSendId: recipBatchId,
          recipient: "sent2@example.com",
          status: "sent",
          createdAt: at(4),
        },
        {
          id: sent3Id,
          organizationId: recipOrgId,
          awsAccountId: recipAwsAccountId,
          channel: "email",
          sourceType: "batch",
          batchSendId: recipBatchId,
          recipient: "sent3@example.com",
          status: "sent",
          createdAt: at(5),
        },
        // Same batchSendId, DIFFERENT organizationId — the IDOR guard case.
        {
          id: crossOrgRowId,
          organizationId: crossOrgId,
          awsAccountId: crossAwsAccountId,
          channel: "email",
          sourceType: "batch",
          batchSendId: recipBatchId,
          recipient: "attacker-visible@example.com",
          status: "failed",
          error: "Should never be visible to recipOrgId",
          createdAt: at(6),
        },
      ])
      .onConflictDoNothing();
  });

  afterAll(async () => {
    await db
      .delete(messageSend)
      .where(eq(messageSend.batchSendId, recipBatchId));
    await db.delete(batchSend).where(eq(batchSend.id, recipBatchId));
    await db
      .delete(awsAccount)
      .where(eq(awsAccount.organizationId, recipOrgId));
    await db
      .delete(awsAccount)
      .where(eq(awsAccount.organizationId, crossOrgId));
    await db.delete(organization).where(eq(organization.id, recipOrgId));
    await db.delete(organization).where(eq(organization.id, crossOrgId));
  });

  it("filters to failures", async () => {
    const { rows, total } = await listBroadcastRecipients(
      recipBatchId,
      { organizationId: recipOrgId, tenantId: null },
      { status: "failed" }
    );

    expect(total).toBe(2);
    const recipients = rows.map((r) => r.recipient).sort();
    expect(recipients).toEqual(["failed1@example.com", "failed2@example.com"]);
  });

  it("returns the error and bounce fields with their exact seeded values", async () => {
    const { rows } = await listBroadcastRecipients(
      recipBatchId,
      { organizationId: recipOrgId, tenantId: null },
      {
        status: "failed",
      }
    );

    const row = rows.find((r) => r.recipient === "failed1@example.com");
    expect(row).toBeDefined();
    expect(row?.error).toBe("Message rejected by recipient server");
    expect(row?.bounceType).toBe("Permanent");
    expect(row?.bounceSubType).toBe("General");
  });

  it("never returns another org's row for the same batchSendId (IDOR guard)", async () => {
    const { rows, total } = await listBroadcastRecipients(recipBatchId, {
      organizationId: recipOrgId,
      tenantId: null,
    });

    expect(total).toBe(5);
    expect(rows.some((r) => r.id === crossOrgRowId)).toBe(false);
    expect(
      rows.some((r) => r.recipient === "attacker-visible@example.com")
    ).toBe(false);

    // Confirm the cross-org row really was inserted under the other org, so a
    // 0-row result above proves scoping, not a seeding mistake.
    const crossOrgSeeded = await db.query.messageSend.findFirst({
      where: (fields, { eq: eqOp }) => eqOp(fields.id, crossOrgRowId),
    });
    expect(crossOrgSeeded?.organizationId).toBe(crossOrgId);
  });

  it("paginates with limit/offset and a stable total", async () => {
    const firstPage = await listBroadcastRecipients(
      recipBatchId,
      { organizationId: recipOrgId, tenantId: null },
      {
        limit: 2,
        offset: 0,
      }
    );
    const secondPage = await listBroadcastRecipients(
      recipBatchId,
      { organizationId: recipOrgId, tenantId: null },
      {
        limit: 2,
        offset: 2,
      }
    );

    expect(secondPage.rows).toHaveLength(2);
    expect(secondPage.total).toBe(5);

    const firstPageIds = new Set(firstPage.rows.map((r) => r.id));
    const secondPageIds = secondPage.rows.map((r) => r.id);
    for (const id of secondPageIds) {
      expect(firstPageIds.has(id)).toBe(false);
    }
  });

  it("returns everything for the batch when unfiltered", async () => {
    const { rows, total } = await listBroadcastRecipients(recipBatchId, {
      organizationId: recipOrgId,
      tenantId: null,
    });

    expect(total).toBe(5);
    expect(rows).toHaveLength(5);
    expect(rows.map((r) => r.recipient).sort()).toEqual(
      [
        "failed1@example.com",
        "failed2@example.com",
        "sent1@example.com",
        "sent2@example.com",
        "sent3@example.com",
      ].sort()
    );
  });
});

describe("Repository: listBroadcasts", () => {
  const listOrgId = `repo-list-org-${crypto.randomUUID().slice(0, 8)}`;
  const listCrossOrgId = `repo-list-crossorg-${crypto.randomUUID().slice(0, 8)}`;
  const listEscapeOrgId = `repo-list-escorg-${crypto.randomUUID().slice(0, 8)}`;

  const batch1Id = `repo-list-batch1-${crypto.randomUUID().slice(0, 8)}`;
  const batch2Id = `repo-list-batch2-${crypto.randomUUID().slice(0, 8)}`;
  const batch3Id = `repo-list-batch3-${crypto.randomUUID().slice(0, 8)}`;
  const batch4Id = `repo-list-batch4-${crypto.randomUUID().slice(0, 8)}`;
  const batch5Id = `repo-list-batch5-${crypto.randomUUID().slice(0, 8)}`;
  const crossRowId = `repo-list-crossrow-${crypto.randomUUID().slice(0, 8)}`;
  const escTargetId = `repo-list-esctarget-${crypto.randomUUID().slice(0, 8)}`;
  const escDistractorId = `repo-list-escdistractor-${crypto.randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    await db
      .insert(organization)
      .values([
        {
          id: listOrgId,
          name: "List Broadcasts Test Org",
          slug: `list-repo-test-${listOrgId.slice(-8)}`,
          createdAt: new Date(),
        },
        {
          id: listCrossOrgId,
          name: "List Broadcasts Cross Org",
          slug: `list-repo-cross-${listCrossOrgId.slice(-8)}`,
          createdAt: new Date(),
        },
        {
          id: listEscapeOrgId,
          name: "List Broadcasts Escape Org",
          slug: `list-repo-esc-${listEscapeOrgId.slice(-8)}`,
          createdAt: new Date(),
        },
      ])
      .onConflictDoNothing();

    const baseCreatedAt = new Date("2026-03-01T00:00:00Z");
    const at = (offsetSeconds: number) =>
      new Date(baseCreatedAt.getTime() + offsetSeconds * 1000);

    await db
      .insert(batchSend)
      .values([
        {
          id: batch1Id,
          organizationId: listOrgId,
          channel: "email",
          status: "completed",
          name: "Spring Sale Blast",
          subject: "Everything must go",
          createdAt: at(1),
        },
        {
          id: batch2Id,
          organizationId: listOrgId,
          channel: "email",
          status: "completed",
          name: "Weekly Newsletter",
          subject: "This week in review",
          createdAt: at(2),
        },
        {
          id: batch3Id,
          organizationId: listOrgId,
          channel: "email",
          status: "draft",
          name: "Product Launch Update",
          subject: "Announcing our new product",
          createdAt: at(3),
        },
        {
          id: batch4Id,
          organizationId: listOrgId,
          channel: "email",
          status: "scheduled",
          name: "Autumn Product Drop",
          subject: "Cozy season is here",
          createdAt: at(4),
        },
        {
          id: batch5Id,
          organizationId: listOrgId,
          channel: "email",
          status: "completed",
          name: "October Digest",
          subject: "Fall favorites",
          createdAt: at(5),
        },
        // Same distinctive term as batch1's name, but under a different org —
        // the org-scoping guard case.
        {
          id: crossRowId,
          organizationId: listCrossOrgId,
          channel: "email",
          status: "completed",
          name: "Spring Sale Blast",
          subject: "Copycat",
          createdAt: at(6),
        },
        // escapeIlike guard: escDistractor's name ("Save 50Xoff today")
        // matches the UNESCAPED ilike pattern for "50%_off" (% and _ act as
        // SQL wildcards: 50 + <any-seq> + <any-single-char> + off), so it
        // must NOT come back once escaping is applied.
        {
          id: escTargetId,
          organizationId: listEscapeOrgId,
          channel: "email",
          status: "completed",
          name: "Save 50%_off today",
          subject: "promo",
          createdAt: at(7),
        },
        {
          id: escDistractorId,
          organizationId: listEscapeOrgId,
          channel: "email",
          status: "completed",
          name: "Save 50Xoff today",
          subject: "promo",
          createdAt: at(8),
        },
      ])
      .onConflictDoNothing();
  });

  afterAll(async () => {
    await db.delete(batchSend).where(eq(batchSend.organizationId, listOrgId));
    await db
      .delete(batchSend)
      .where(eq(batchSend.organizationId, listCrossOrgId));
    await db
      .delete(batchSend)
      .where(eq(batchSend.organizationId, listEscapeOrgId));
    await db.delete(organization).where(eq(organization.id, listOrgId));
    await db.delete(organization).where(eq(organization.id, listCrossOrgId));
    await db.delete(organization).where(eq(organization.id, listEscapeOrgId));
  });

  it("total is the unfiltered count, not the page size", async () => {
    const { batches, total } = await listBroadcasts(
      { organizationId: listOrgId, tenantId: null },
      {
        page: 1,
        pageSize: 2,
      }
    );

    expect(batches).toHaveLength(2);
    expect(total).toBe(5);
  });

  it("page 2 returns different rows than page 1", async () => {
    const page1 = await listBroadcasts(
      { organizationId: listOrgId, tenantId: null },
      { page: 1, pageSize: 2 }
    );
    const page2 = await listBroadcasts(
      { organizationId: listOrgId, tenantId: null },
      { page: 2, pageSize: 2 }
    );

    const page1Ids = new Set(page1.batches.map((b) => b.id));
    for (const b of page2.batches) {
      expect(page1Ids.has(b.id)).toBe(false);
    }
  });

  it("search matches on name", async () => {
    const { batches, total } = await listBroadcasts(
      { organizationId: listOrgId, tenantId: null },
      {
        search: "Spring Sale",
      }
    );

    expect(total).toBe(1);
    expect(batches.map((b) => b.id)).toEqual([batch1Id]);
  });

  it("search matches on subject", async () => {
    const { batches, total } = await listBroadcasts(
      { organizationId: listOrgId, tenantId: null },
      {
        search: "Announcing our",
      }
    );

    expect(total).toBe(1);
    expect(batches.map((b) => b.id)).toEqual([batch3Id]);
  });

  it("search narrows total to the filtered count, not the org's full count", async () => {
    // "Product" matches batch3's and batch4's names only — asserting a count
    // strictly between 0 and the org's full 5 rows is the guard against a
    // count query that silently ignores the search filter.
    const { batches, total } = await listBroadcasts(
      { organizationId: listOrgId, tenantId: null },
      {
        search: "Product",
      }
    );

    expect(total).toBe(2);
    expect(batches).toHaveLength(2);
    expect(batches.map((b) => b.id).sort()).toEqual(
      [batch3Id, batch4Id].sort()
    );
  });

  it("status filter composes with search", async () => {
    const { batches, total } = await listBroadcasts(
      { organizationId: listOrgId, tenantId: null },
      {
        search: "Product",
        status: "draft",
      }
    );

    expect(total).toBe(1);
    expect(batches.map((b) => b.id)).toEqual([batch3Id]);
  });

  it("search is org-scoped — a matching row in another org is excluded", async () => {
    const { batches, total } = await listBroadcasts(
      { organizationId: listOrgId, tenantId: null },
      {
        search: "Spring Sale",
      }
    );

    expect(total).toBe(1);
    expect(batches.some((b) => b.id === crossRowId)).toBe(false);
  });

  it("escapes % and _ in the search term instead of treating them as SQL wildcards", async () => {
    const { batches, total } = await listBroadcasts(
      { organizationId: listEscapeOrgId, tenantId: null },
      {
        search: "50%_off",
      }
    );

    expect(total).toBe(1);
    expect(batches.map((b) => b.id)).toEqual([escTargetId]);
    expect(batches.some((b) => b.id === escDistractorId)).toBe(false);
  });
});

describe("Repository: getBroadcastClickBreakdown", () => {
  const clickOrgId = `repo-click-org-${crypto.randomUUID().slice(0, 8)}`;
  const crossOrgId = `repo-click-cross-${crypto.randomUUID().slice(0, 8)}`;
  const clickAwsId = `repo-click-aws-${crypto.randomUUID().slice(0, 8)}`;
  const crossAwsId = `repo-click-cross-aws-${crypto.randomUUID().slice(0, 8)}`;
  const clickBatchId = `repo-click-batch-${crypto.randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    await db
      .insert(organization)
      .values([
        {
          id: clickOrgId,
          name: "Click Breakdown Org",
          slug: `click-repo-${clickOrgId.slice(-8)}`,
          createdAt: new Date(),
        },
        {
          id: crossOrgId,
          name: "Click Breakdown Cross Org",
          slug: `click-cross-${crossOrgId.slice(-8)}`,
          createdAt: new Date(),
        },
      ])
      .onConflictDoNothing();

    await db
      .insert(awsAccount)
      .values([
        {
          id: clickAwsId,
          organizationId: clickOrgId,
          name: "Click Test AWS",
          accountId: "333333333333",
          region: "us-east-1",
          roleArn: "arn:aws:iam::333333333333:role/click-test",
          externalId: `click-ext-${clickOrgId.slice(-8)}`,
        },
        {
          id: crossAwsId,
          organizationId: crossOrgId,
          name: "Click Cross AWS",
          accountId: "444444444444",
          region: "us-east-1",
          roleArn: "arn:aws:iam::444444444444:role/click-cross",
          externalId: `click-cross-ext-${crossOrgId.slice(-8)}`,
        },
      ])
      .onConflictDoNothing();

    await db
      .insert(batchSend)
      .values({
        id: clickBatchId,
        organizationId: clickOrgId,
        channel: "email",
        status: "completed",
      })
      .onConflictDoNothing();

    const row = (recipient: string, clickedUrl: string | null) => ({
      id: `repo-click-msg-${crypto.randomUUID().slice(0, 12)}`,
      organizationId: clickOrgId,
      awsAccountId: clickAwsId,
      channel: "email" as const,
      sourceType: "batch" as const,
      batchSendId: clickBatchId,
      recipient,
      status: "clicked" as const,
      clickedUrl,
    });

    await db.insert(messageSend).values([
      // Three clicks on one content link, one on another.
      row("c1@example.com", "https://acme.example.com/pricing"),
      row("c2@example.com", "https://acme.example.com/pricing"),
      row("c3@example.com", "https://acme.example.com/pricing"),
      row("c4@example.com", "https://acme.example.com/blog"),
      // Per-recipient preference links — one distinct URL each. These are what
      // made the old unbounded GROUP BY return one row per recipient.
      row("c5@example.com", "https://app.wraps.dev/unsubscribe/tok-aaa"),
      row("c6@example.com", "https://app.wraps.dev/unsubscribe/tok-bbb"),
      row("c7@example.com", "https://app.wraps.dev/preferences/tok-ccc"),
      // No click at all.
      row("c8@example.com", null),
    ]);

    await db.insert(messageSend).values({
      id: `repo-click-msg-cross-${crypto.randomUUID().slice(0, 12)}`,
      organizationId: crossOrgId,
      awsAccountId: crossAwsId,
      channel: "email",
      sourceType: "batch",
      batchSendId: clickBatchId,
      recipient: "other-org@example.com",
      status: "clicked",
      clickedUrl: "https://acme.example.com/pricing",
    });
  });

  afterAll(async () => {
    await db
      .delete(messageSend)
      .where(eq(messageSend.organizationId, clickOrgId));
    await db
      .delete(messageSend)
      .where(eq(messageSend.organizationId, crossOrgId));
    await db.delete(batchSend).where(eq(batchSend.organizationId, clickOrgId));
    await db
      .delete(awsAccount)
      .where(eq(awsAccount.organizationId, clickOrgId));
    await db
      .delete(awsAccount)
      .where(eq(awsAccount.organizationId, crossOrgId));
    await db.delete(organization).where(eq(organization.id, clickOrgId));
    await db.delete(organization).where(eq(organization.id, crossOrgId));
  });

  it("counts unsubscribe and preference clicks in aggregate", async () => {
    const result = await getBroadcastClickBreakdown(clickBatchId, clickOrgId);
    expect(result.unsubscribeCount).toBe(3);
  });

  it("excludes per-recipient preference links from the URL list", async () => {
    const result = await getBroadcastClickBreakdown(clickBatchId, clickOrgId);
    expect(result.clicksByUrl.map((r) => r.url).sort()).toEqual([
      "https://acme.example.com/blog",
      "https://acme.example.com/pricing",
    ]);
    expect(result.totalDistinctUrls).toBe(2);
  });

  it("ranks content links by click count", async () => {
    const result = await getBroadcastClickBreakdown(clickBatchId, clickOrgId);
    expect(result.clicksByUrl[0]).toEqual({
      url: "https://acme.example.com/pricing",
      count: 3,
    });
  });

  it("never counts another organization's clicks on the same batch id", async () => {
    const result = await getBroadcastClickBreakdown(clickBatchId, crossOrgId);
    expect(result.clicksByUrl).toEqual([
      { url: "https://acme.example.com/pricing", count: 1 },
    ]);
    expect(result.unsubscribeCount).toBe(0);
  });
});

describe("Repository: cancelBroadcast org scope", () => {
  const rand = crypto.randomUUID().slice(0, 8);
  const orgA = `repo-cancel-orgA-${rand}`;
  const orgB = `repo-cancel-orgB-${rand}`;
  const batchA = `repo-cancel-batchA-${rand}`;
  const batchA2 = `repo-cancel-batchA2-${rand}`;
  const batchB = `repo-cancel-batchB-${rand}`;

  const readBatch = async (id: string) => {
    const [row] = await db
      .select({
        status: batchSend.status,
        organizationId: batchSend.organizationId,
      })
      .from(batchSend)
      .where(eq(batchSend.id, id));
    return row;
  };

  beforeAll(async () => {
    await db
      .insert(organization)
      .values([
        {
          id: orgA,
          name: "Cancel Org A",
          slug: `cancel-a-${rand}`,
          createdAt: new Date(),
        },
        {
          id: orgB,
          name: "Cancel Org B",
          slug: `cancel-b-${rand}`,
          createdAt: new Date(),
        },
      ])
      .onConflictDoNothing();

    await db
      .insert(batchSend)
      .values([
        {
          id: batchA,
          organizationId: orgA,
          channel: "email",
          status: "scheduled",
          name: "Cancel A",
          subject: "cancel scope",
          createdAt: new Date(),
        },
        {
          id: batchA2,
          organizationId: orgA,
          channel: "email",
          status: "scheduled",
          name: "Cancel A2 bystander",
          subject: "cancel scope",
          createdAt: new Date(),
        },
        {
          id: batchB,
          organizationId: orgB,
          channel: "email",
          status: "scheduled",
          name: "Cancel B",
          subject: "cancel scope",
          createdAt: new Date(),
        },
      ])
      .onConflictDoNothing();
  });

  beforeEach(async () => {
    for (const id of [batchA, batchA2, batchB]) {
      await db
        .update(batchSend)
        .set({ status: "scheduled" })
        .where(eq(batchSend.id, id));
    }
  });

  afterAll(async () => {
    await db.delete(batchSend).where(eq(batchSend.organizationId, orgA));
    await db.delete(batchSend).where(eq(batchSend.organizationId, orgB));
    await db.delete(organization).where(eq(organization.id, orgA));
    await db.delete(organization).where(eq(organization.id, orgB));
  });

  it("cancelBroadcast with another org's id leaves that row unchanged", async () => {
    await cancelBroadcast(batchB, { organizationId: orgA, tenantId: null });

    const row = await readBatch(batchB);
    expect(row?.status).toBe("scheduled");
    expect(row?.organizationId).toBe(orgB);
  });

  it("cancelBroadcast cancels only the named row in the caller's org", async () => {
    await cancelBroadcast(batchA, { organizationId: orgA, tenantId: null });

    expect((await readBatch(batchA))?.status).toBe("cancelled");
    expect((await readBatch(batchA2))?.status).toBe("scheduled");
    expect((await readBatch(batchB))?.status).toBe("scheduled");
  });
});

describe("Repository: setBroadcastStatus", () => {
  const rand = crypto.randomUUID().slice(0, 8);
  const org = `repo-set-status-org-${rand}`;
  const cancelled = `repo-set-status-cancelled-${rand}`;
  const processing = `repo-set-status-processing-${rand}`;

  const finish = (id: string) =>
    setBroadcastStatus(
      id,
      { organizationId: org, tenantId: null },
      { status: "completed", completedAt: new Date(), sent: 3, failed: 1 }
    );

  const readRow = async (id: string) => {
    const [row] = await db.select().from(batchSend).where(eq(batchSend.id, id));
    return row;
  };

  beforeAll(async () => {
    await db.insert(organization).values({
      id: org,
      name: "Set Status Org",
      slug: org,
      createdAt: new Date(),
    });
    await db.insert(batchSend).values([
      { id: cancelled, organizationId: org, status: "cancelled" },
      { id: processing, organizationId: org, status: "processing" },
    ]);
  });

  afterAll(async () => {
    await db.delete(organization).where(eq(organization.id, org));
  });

  it("leaves every column of a cancelled broadcast as it was", async () => {
    const before = await readRow(cancelled);
    expect(before?.status).toBe("cancelled");

    await finish(cancelled);

    expect(await readRow(cancelled)).toEqual(before);
  });

  it("writes the status and values of a processing broadcast", async () => {
    const before = await readRow(processing);

    await finish(processing);

    expect(await readRow(processing)).toEqual({
      ...before,
      status: "completed",
      completedAt: expect.any(Date),
      sent: 3,
      failed: 1,
    });
  });
});

describe("Repository: recordBroadcastReap", () => {
  const rand = crypto.randomUUID().slice(0, 8);
  const org = `repo-reap-org-${rand}`;
  const completed = `repo-reap-completed-${rand}`;
  const processing = `repo-reap-processing-${rand}`;
  const details = { reapAttempts: 1 };

  const reap = (id: string) =>
    recordBroadcastReap(id, { organizationId: org, tenantId: null }, details);

  const readRow = async (id: string) => {
    const [row] = await db.select().from(batchSend).where(eq(batchSend.id, id));
    return row;
  };

  beforeAll(async () => {
    await db.insert(organization).values({
      id: org,
      name: "Reap Org",
      slug: org,
      createdAt: new Date(),
    });
    await db.insert(batchSend).values([
      { id: completed, organizationId: org, status: "completed" },
      { id: processing, organizationId: org, status: "processing" },
    ]);
  });

  afterAll(async () => {
    await db.delete(organization).where(eq(organization.id, org));
  });

  it("leaves every column of a completed broadcast as it was", async () => {
    const before = await readRow(completed);
    expect(before?.status).toBe("completed");

    await reap(completed);

    expect(await readRow(completed)).toEqual(before);
  });

  it("records the details on a processing broadcast", async () => {
    await reap(processing);

    expect((await readRow(processing))?.errorDetails).toEqual(details);
  });
});

describe("Repository: broadcast send outcomes count skipped rows", () => {
  const suffix = crypto.randomUUID().slice(0, 8);
  const outOrgId = `repo-outcomes-org-${suffix}`;
  const otherOrgId = `repo-outcomes-other-${suffix}`;
  const outAwsId = `repo-outcomes-aws-${suffix}`;
  const otherAwsId = `repo-outcomes-other-aws-${suffix}`;
  const batchWithSkips = `repo-outcomes-batch-a-${suffix}`;
  const batchClean = `repo-outcomes-batch-b-${suffix}`;

  const row = (
    batchId: string,
    recipient: string,
    status: "sent" | "delivered" | "failed" | "queued" | "skipped",
    extra: { error?: string; sentAt?: Date | null } = {}
  ) => ({
    organizationId: outOrgId,
    awsAccountId: outAwsId,
    channel: "email" as const,
    sourceType: "batch" as const,
    batchSendId: batchId,
    recipient,
    status,
    ...extra,
  });

  beforeAll(async () => {
    await db
      .insert(organization)
      .values([
        {
          id: outOrgId,
          name: "Outcomes Test Org",
          slug: `outcomes-test-${suffix}`,
          createdAt: new Date(),
        },
        {
          id: otherOrgId,
          name: "Outcomes Other Org",
          slug: `outcomes-other-${suffix}`,
          createdAt: new Date(),
        },
      ])
      .onConflictDoNothing();
    await db
      .insert(awsAccount)
      .values([
        {
          id: outAwsId,
          organizationId: outOrgId,
          name: "Outcomes AWS",
          accountId: "333333333333",
          region: "us-east-1",
          roleArn: "arn:aws:iam::333333333333:role/outcomes-test",
          externalId: `outcomes-ext-${suffix}`,
        },
        {
          id: otherAwsId,
          organizationId: otherOrgId,
          name: "Outcomes Other AWS",
          accountId: "444444444444",
          region: "us-east-1",
          roleArn: "arn:aws:iam::444444444444:role/outcomes-other",
          externalId: `outcomes-other-ext-${suffix}`,
        },
      ])
      .onConflictDoNothing();
    await db
      .insert(batchSend)
      .values([
        {
          id: batchWithSkips,
          organizationId: outOrgId,
          channel: "email",
          status: "completed",
        },
        {
          id: batchClean,
          organizationId: outOrgId,
          channel: "email",
          status: "completed",
        },
      ])
      .onConflictDoNothing();

    const sentAt = new Date("2026-02-01T00:00:00Z");
    const missing = "Missing required template variables: firstName";
    await db.insert(messageSend).values([
      row(batchWithSkips, "sent@example.com", "sent", { sentAt }),
      row(batchWithSkips, "delivered@example.com", "delivered", { sentAt }),
      row(batchWithSkips, "failed@example.com", "failed", { error: "boom" }),
      row(batchWithSkips, "queued@example.com", "queued"),
      row(batchWithSkips, "skipped1@example.com", "skipped", {
        error: missing,
      }),
      row(batchWithSkips, "skipped2@example.com", "skipped", {
        error: missing,
      }),
      row(batchClean, "clean@example.com", "sent", { sentAt }),
      // Another org's skipped row on the same batch id must not be counted.
      {
        ...row(batchWithSkips, "other-org@example.com", "skipped"),
        organizationId: otherOrgId,
        awsAccountId: otherAwsId,
      },
    ]);
  });

  afterAll(async () => {
    await db
      .delete(messageSend)
      .where(eq(messageSend.batchSendId, batchWithSkips));
    await db.delete(messageSend).where(eq(messageSend.batchSendId, batchClean));
    await db.delete(batchSend).where(eq(batchSend.organizationId, outOrgId));
    await db.delete(awsAccount).where(eq(awsAccount.organizationId, outOrgId));
    await db
      .delete(awsAccount)
      .where(eq(awsAccount.organizationId, otherOrgId));
    await db.delete(organization).where(eq(organization.id, outOrgId));
    await db.delete(organization).where(eq(organization.id, otherOrgId));
  });

  it("getBroadcastSendOutcomes counts skipped as neither accepted nor failed", async () => {
    const outcomes = await getBroadcastSendOutcomes(batchWithSkips, outOrgId);

    expect(outcomes).toEqual({ total: 6, accepted: 2, failed: 1, skipped: 2 });
  });

  it("getBroadcastSendOutcomesForBatches counts skipped per batch, org-scoped", async () => {
    const byBatch = await getBroadcastSendOutcomesForBatches(
      [batchWithSkips, batchClean],
      outOrgId
    );

    expect(byBatch.get(batchWithSkips)).toEqual({
      total: 6,
      accepted: 2,
      failed: 1,
      skipped: 2,
    });
    expect(byBatch.get(batchClean)).toEqual({
      total: 1,
      accepted: 1,
      failed: 0,
      skipped: 0,
    });
  });

  it("countBroadcastSkipped counts only skipped rows per batch, org-scoped", async () => {
    const byBatch = await countBroadcastSkipped(
      [batchWithSkips, batchClean],
      outOrgId
    );

    expect(byBatch.get(batchWithSkips)).toBe(2);
    expect(byBatch.has(batchClean)).toBe(false);
    expect((await countBroadcastSkipped([], outOrgId)).size).toBe(0);
  });

  it("listBroadcastRecipients filters to skipped rows and returns their error", async () => {
    const { rows, total } = await listBroadcastRecipients(
      batchWithSkips,
      { organizationId: outOrgId, tenantId: null },
      { status: "skipped" }
    );

    expect(total).toBe(2);
    expect(rows.map((r) => r.recipient).sort()).toEqual([
      "skipped1@example.com",
      "skipped2@example.com",
    ]);
    for (const r of rows) {
      expect(r.error).toBe("Missing required template variables: firstName");
      expect(r.sentAt).toBeNull();
    }
  });
});
