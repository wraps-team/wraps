/**
 * Cross-org topic-subscription IDOR regression tests — web server actions
 *
 * Verifies that subscribeContactToTopics and bulkSubscribeContactsToTopics
 * silently drop foreign-org topic UUIDs and never write contact_topic rows
 * for them. Mirrors the import-contacts IDOR test pattern.
 *
 * Also verifies that both unsubscribe actions change only the caller's
 * contacts and do nothing for an empty list.
 */

import {
  auditLog,
  contact,
  contactTopic,
  db,
  member,
  organization,
  subscription,
  topic,
  user,
} from "@wraps/db";
import { and, eq, inArray } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  bulkSubscribeContactsToTopics,
  bulkUnsubscribeContactsFromTopics,
  subscribeContactToTopics,
  unsubscribeContactFromTopics,
} from "../contacts-topics";

// ─── Mocks ────────────────────────────────────────────────────────────────────

const TEST_USER_ID = "topics-idor-user-1";
const TEST_USER_EMAIL = "topics-idor@example.com";

vi.mock("next/headers", () => ({
  headers: () => new Headers(),
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("@wraps/auth", () => ({
  auth: {
    api: {
      getSession: vi.fn(async () => ({
        user: {
          id: TEST_USER_ID,
          email: TEST_USER_EMAIL,
          name: "IDOR Test User",
        },
        session: {
          id: "topics-idor-session",
          createdAt: new Date(),
          updatedAt: new Date(),
          userId: TEST_USER_ID,
          expiresAt: new Date(Date.now() + 86_400_000),
          token: "topics-idor-token",
        },
      })),
    },
  },
}));

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const testUser = {
  id: TEST_USER_ID,
  email: TEST_USER_EMAIL,
  name: "IDOR Test User",
  emailVerified: true,
  createdAt: new Date(),
  updatedAt: new Date(),
  image: null,
  twoFactorEnabled: false,
  stripeCustomerId: null,
};

const testOrg = {
  id: "topics-idor-org-1",
  name: "Topics IDOR Org",
  slug: "topics-idor-org",
  createdAt: new Date(),
  logo: null,
  metadata: null,
};

const foreignOrg = {
  id: "topics-idor-foreign-org-1",
  name: "Topics IDOR Foreign Org",
  slug: "topics-idor-foreign-org",
  createdAt: new Date(),
  logo: null,
  metadata: null,
};

const testMember = {
  id: "topics-idor-member-1",
  organizationId: testOrg.id,
  userId: testUser.id,
  role: "owner" as const,
  createdAt: new Date(),
};

const testSubscription = {
  id: "topics-idor-sub-1",
  plan: "starter",
  referenceId: testOrg.id,
  status: "active",
  createdAt: new Date(),
  updatedAt: new Date(),
};

const ownTopic = {
  id: "topics-idor-own-topic-1",
  organizationId: testOrg.id,
  name: "Own Topic",
  slug: "topics-idor-own-topic",
  description: null,
  public: true,
  doubleOptIn: false,
  createdAt: new Date(),
  updatedAt: new Date(),
  createdBy: null,
};

const foreignTopic = {
  id: "topics-idor-foreign-topic-1",
  organizationId: foreignOrg.id,
  name: "Foreign Topic",
  slug: "topics-idor-foreign-topic",
  description: null,
  public: true,
  doubleOptIn: false,
  createdAt: new Date(),
  updatedAt: new Date(),
  createdBy: null,
};

const testContact = {
  id: "topics-idor-contact-1",
  organizationId: testOrg.id,
  email: "topics-idor-contact@example.com",
  emailHash: "topics-idor-contact-hash",
  emailStatus: "active" as const,
  properties: {},
};

const runId = crypto.randomUUID();

const foreignContact = {
  id: `topics-idor-foreign-contact-${runId}`,
  organizationId: foreignOrg.id,
  email: `topics-idor-foreign-contact-${runId}@example.com`,
  emailHash: `topics-idor-foreign-contact-hash-${runId}`,
  emailStatus: "active" as const,
  properties: {},
};

const fixtureContactIds = [testContact.id, foreignContact.id];

// ─── DB Setup / Teardown ─────────────────────────────────────────────────────

beforeAll(async () => {
  await db
    .insert(user)
    .values(testUser)
    .onConflictDoUpdate({
      target: user.id,
      set: { updatedAt: new Date() },
    });
  await db
    .insert(organization)
    .values(testOrg)
    .onConflictDoUpdate({
      target: organization.id,
      set: { name: testOrg.name },
    });
  await db
    .insert(organization)
    .values(foreignOrg)
    .onConflictDoUpdate({
      target: organization.id,
      set: { name: foreignOrg.name },
    });
  await db
    .insert(member)
    .values(testMember)
    .onConflictDoUpdate({
      target: member.id,
      set: { role: testMember.role },
    });
  await db.delete(subscription).where(eq(subscription.referenceId, testOrg.id));
  await db.insert(subscription).values(testSubscription);
  await db
    .insert(topic)
    .values(ownTopic)
    .onConflictDoUpdate({
      target: topic.id,
      set: { name: ownTopic.name },
    });
  await db
    .insert(topic)
    .values(foreignTopic)
    .onConflictDoUpdate({
      target: topic.id,
      set: { name: foreignTopic.name },
    });
  await db
    .insert(contact)
    .values(testContact)
    .onConflictDoUpdate({
      target: contact.id,
      set: { emailStatus: testContact.emailStatus },
    });
  await db.insert(contact).values(foreignContact);
});

beforeEach(async () => {
  // Remove any contact_topic and audit rows from prior tests
  await db
    .delete(contactTopic)
    .where(inArray(contactTopic.contactId, fixtureContactIds));
  await db.delete(auditLog).where(eq(auditLog.organizationId, testOrg.id));
});

afterAll(async () => {
  await db
    .delete(contactTopic)
    .where(inArray(contactTopic.contactId, fixtureContactIds));
  await db.delete(contact).where(inArray(contact.id, fixtureContactIds));
  await db.delete(topic).where(eq(topic.id, ownTopic.id));
  await db.delete(topic).where(eq(topic.id, foreignTopic.id));
  await db.delete(member).where(eq(member.id, testMember.id));
  await db.delete(subscription).where(eq(subscription.referenceId, testOrg.id));
  await db.delete(organization).where(eq(organization.id, testOrg.id));
  await db.delete(organization).where(eq(organization.id, foreignOrg.id));
  await db.delete(user).where(eq(user.id, testUser.id));
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("subscribeContactToTopics — cross-org IDOR", () => {
  it("subscribes to own topic and silently drops the foreign topic", async () => {
    const result = await subscribeContactToTopics(testContact.id, testOrg.id, [
      ownTopic.id,
      foreignTopic.id,
    ]);

    expect(result.success).toBe(true);

    // Own-topic row must exist with subscribed status
    const ownSubs = await db
      .select()
      .from(contactTopic)
      .where(
        and(
          eq(contactTopic.contactId, testContact.id),
          eq(contactTopic.topicId, ownTopic.id)
        )
      );
    expect(ownSubs).toHaveLength(1);
    expect(ownSubs[0].status).toBe("subscribed");

    // Foreign-topic row must NOT exist
    const foreignSubs = await db
      .select()
      .from(contactTopic)
      .where(
        and(
          eq(contactTopic.contactId, testContact.id),
          eq(contactTopic.topicId, foreignTopic.id)
        )
      );
    expect(foreignSubs).toHaveLength(0);
  });
});

describe("bulkSubscribeContactsToTopics — cross-org IDOR", () => {
  it("subscribes contacts to own topic and silently drops the foreign topic", async () => {
    const result = await bulkSubscribeContactsToTopics(
      testOrg.id,
      [testContact.id],
      [ownTopic.id, foreignTopic.id]
    );

    expect(result.success).toBe(true);
    expect(result.count).toBe(1);

    // Own-topic row must exist
    const ownSubs = await db
      .select()
      .from(contactTopic)
      .where(
        and(
          eq(contactTopic.contactId, testContact.id),
          eq(contactTopic.topicId, ownTopic.id)
        )
      );
    expect(ownSubs).toHaveLength(1);
    expect(ownSubs[0].status).toBe("subscribed");

    // Foreign-topic row must NOT exist
    const foreignSubs = await db
      .select()
      .from(contactTopic)
      .where(
        and(
          eq(contactTopic.contactId, testContact.id),
          eq(contactTopic.topicId, foreignTopic.id)
        )
      );
    expect(foreignSubs).toHaveLength(0);
  });
});

/** Subscribes each organization's contact to its own organization's topic. */
async function subscribeBothContacts() {
  await db.insert(contactTopic).values([
    { contactId: testContact.id, topicId: ownTopic.id, status: "subscribed" },
    {
      contactId: foreignContact.id,
      topicId: foreignTopic.id,
      status: "subscribed",
    },
  ]);
}

async function readSubscription(contactId: string) {
  const rows = await db
    .select({
      status: contactTopic.status,
      unsubscribedAt: contactTopic.unsubscribedAt,
    })
    .from(contactTopic)
    .where(eq(contactTopic.contactId, contactId));
  expect(rows).toHaveLength(1);
  return rows[0];
}

function readAuditRows() {
  return db
    .select({ action: auditLog.action, metadata: auditLog.metadata })
    .from(auditLog)
    .where(eq(auditLog.organizationId, testOrg.id));
}

const STILL_SUBSCRIBED = { status: "subscribed", unsubscribedAt: null };

describe("bulkUnsubscribeContactsFromTopics — organization scope", () => {
  beforeEach(subscribeBothContacts);

  it("changes nothing for another organization's contact", async () => {
    const result = await bulkUnsubscribeContactsFromTopics(
      testOrg.id,
      [foreignContact.id],
      [foreignTopic.id]
    );

    expect.soft(result).toEqual({ success: true, count: 0 });
    expect
      .soft(await readSubscription(foreignContact.id))
      .toEqual(STILL_SUBSCRIBED);
    expect.soft(await readAuditRows()).toEqual([]);
  });

  it("changes only the organization's own contact in a mixed list", async () => {
    const topicIds = [ownTopic.id, foreignTopic.id];
    const result = await bulkUnsubscribeContactsFromTopics(
      testOrg.id,
      [testContact.id, foreignContact.id],
      topicIds
    );

    expect.soft(result).toEqual({ success: true, count: 1 });
    expect.soft(await readSubscription(testContact.id)).toEqual({
      status: "unsubscribed",
      unsubscribedAt: expect.any(Date),
    });
    expect
      .soft(await readSubscription(foreignContact.id))
      .toEqual(STILL_SUBSCRIBED);
    expect.soft(await readAuditRows()).toEqual([
      {
        action: "contact.topics_bulk_unsubscribed",
        metadata: { contactCount: 1, topicIds },
      },
    ]);
  });

  it.each([
    {
      name: "contacts",
      contactIds: [],
      topicIds: [ownTopic.id, foreignTopic.id],
    },
    { name: "topics", contactIds: fixtureContactIds, topicIds: [] },
    { name: "contacts and topics", contactIds: [], topicIds: [] },
  ])(
    "changes nothing for an empty list of $name",
    async ({ contactIds, topicIds }) => {
      const result = await bulkUnsubscribeContactsFromTopics(
        testOrg.id,
        contactIds,
        topicIds
      );

      expect.soft(result).toEqual({ success: true, count: 0 });
      expect
        .soft(await readSubscription(testContact.id))
        .toEqual(STILL_SUBSCRIBED);
      expect
        .soft(await readSubscription(foreignContact.id))
        .toEqual(STILL_SUBSCRIBED);
      expect.soft(await readAuditRows()).toEqual([]);
    }
  );
});

describe("unsubscribeContactFromTopics — empty topic list", () => {
  beforeEach(subscribeBothContacts);

  it("changes nothing", async () => {
    const result = await unsubscribeContactFromTopics(
      testContact.id,
      testOrg.id,
      []
    );

    expect.soft(result).toEqual({ success: true });
    expect
      .soft(await readSubscription(testContact.id))
      .toEqual(STILL_SUBSCRIBED);
    expect.soft(await readAuditRows()).toEqual([]);
  });
});

describe("dashboard unsubscribes — pending subscription", () => {
  beforeEach(async () => {
    await db.insert(contactTopic).values({
      contactId: testContact.id,
      topicId: ownTopic.id,
      status: "pending",
      subscribedAt: null,
    });
  });

  const PENDING = { status: "pending", unsubscribedAt: null };

  it("bulk unsubscribe leaves it as it is and counts nobody", async () => {
    const result = await bulkUnsubscribeContactsFromTopics(
      testOrg.id,
      [testContact.id],
      [ownTopic.id]
    );

    expect(result).toEqual({ success: true, count: 0 });
    expect(await readSubscription(testContact.id)).toEqual(PENDING);
  });

  it("unsubscribing one contact leaves it as it is", async () => {
    const result = await unsubscribeContactFromTopics(
      testContact.id,
      testOrg.id,
      [ownTopic.id]
    );

    expect(result).toEqual({ success: true });
    expect(await readSubscription(testContact.id)).toEqual(PENDING);
  });
});

describe("bulkSubscribeContactsToTopics — counts", () => {
  const extraContact = (name: string) => ({
    id: `topics-idor-${name}-${runId}`,
    organizationId: testOrg.id,
    email: `topics-idor-${name}-${runId}@example.com`,
    emailHash: `topics-idor-${name}-hash-${runId}`,
  });
  const leftTopic = extraContact("left");
  const alreadyIn = extraContact("already-in");
  const extraIds = [leftTopic.id, alreadyIn.id];

  beforeEach(async () => {
    await db.insert(contact).values([leftTopic, alreadyIn]);
    await db.insert(contactTopic).values([
      { contactId: leftTopic.id, topicId: ownTopic.id, status: "unsubscribed" },
      { contactId: alreadyIn.id, topicId: ownTopic.id, status: "subscribed" },
    ]);
  });
  afterEach(async () => {
    await db.delete(contact).where(inArray(contact.id, extraIds));
  });

  it("skips a contact that doesn't exist and counts the new subscriptions", async () => {
    const result = await bulkSubscribeContactsToTopics(
      testOrg.id,
      [`missing-${runId}`, testContact.id, leftTopic.id, alreadyIn.id],
      [ownTopic.id]
    );

    expect(result).toEqual({ success: true, count: 1, keptUnsubscribed: 1 });
    expect((await readSubscription(testContact.id)).status).toBe("subscribed");
    expect((await readSubscription(leftTopic.id)).status).toBe("unsubscribed");
    expect(await readAuditRows()).toEqual([
      {
        action: "contact.topics_bulk_subscribed",
        metadata: { contactCount: 1, topicIds: [ownTopic.id] },
      },
    ]);
  });

  it("succeeds with a count of 0, and records it, when no contact exists", async () => {
    const result = await bulkSubscribeContactsToTopics(
      testOrg.id,
      [`missing-${runId}`],
      [ownTopic.id]
    );

    expect(result).toEqual({ success: true, count: 0, keptUnsubscribed: 0 });
    expect(await readAuditRows()).toEqual([
      {
        action: "contact.topics_bulk_subscribed",
        metadata: { contactCount: 0, topicIds: [ownTopic.id] },
      },
    ]);
  });
});

describe("subscribing and unsubscribing one contact", () => {
  it("answers that a contact that doesn't exist was not found", async () => {
    const missing = `missing-${runId}`;
    const notFound = { success: false, error: "Contact not found" };

    expect(
      await subscribeContactToTopics(missing, testOrg.id, [ownTopic.id])
    ).toEqual(notFound);
    expect(
      await unsubscribeContactFromTopics(missing, testOrg.id, [ownTopic.id])
    ).toEqual(notFound);
    expect(await readAuditRows()).toEqual([]);
  });

  it("subscribes again a contact that had unsubscribed", async () => {
    await db.insert(contactTopic).values({
      contactId: testContact.id,
      topicId: ownTopic.id,
      status: "unsubscribed",
      unsubscribedAt: new Date(),
    });

    expect(
      await subscribeContactToTopics(testContact.id, testOrg.id, [ownTopic.id])
    ).toEqual({ success: true });
    expect(await readSubscription(testContact.id)).toEqual(STILL_SUBSCRIBED);
  });

  it("doesn't confirm a pending subscription", async () => {
    await db.insert(contactTopic).values({
      contactId: testContact.id,
      topicId: ownTopic.id,
      status: "pending",
    });

    expect(
      await subscribeContactToTopics(testContact.id, testOrg.id, [ownTopic.id])
    ).toEqual({
      success: false,
      error: "This contact hasn't confirmed their subscription yet",
    });
    expect((await readSubscription(testContact.id)).status).toBe("pending");
  });
});
