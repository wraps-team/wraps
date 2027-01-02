/**
 * The contacts, topics, segments and search actions answer for the
 * organization's own rows (real DB). Rows of a tenant are not in a list or a
 * number, and its ids read as unknown ones.
 */

import {
  auditLog,
  batchSend,
  contact,
  contactEvent,
  contactTopic,
  db,
  type FilterCondition,
  hashContactValue,
  member,
  messageSend,
  organization,
  segment,
  subscription,
  tenant,
  topic,
  user,
  workflow,
  workflowExecution,
} from "@wraps/db";
import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { getAddressDetail } from "../address-detail";
import { getContactAnalytics, getContactTimeline } from "../contacts-analytics";
import {
  bulkSubscribeContactsToTopics,
  bulkUnsubscribeContactsFromTopics,
  subscribeContactToTopics,
  unsubscribeContactFromTopics,
} from "../contacts-topics";
import { exportAllContacts } from "../export";
import { importContacts } from "../import-contacts";
import { universalSearch } from "../search";
import {
  createSegment,
  deleteSegment,
  getSegment,
  listSegments,
  splitSegment,
  updateSegment,
} from "../segments";
import {
  deleteTopic,
  getTopic,
  getTopicSubscribers,
  listTopics,
  updateTopic,
} from "../topics";

const PREFIX = `own-rows-${crypto.randomUUID().slice(0, 8)}`;
const ORG = `${PREFIX}-org`;
const TENANT = crypto.randomUUID();
const USER = { id: `${PREFIX}-user`, email: `${PREFIX}@example.com` };

vi.mock("next/headers", () => ({ headers: () => new Headers() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@wraps/auth", () => ({
  auth: { api: { getSession: vi.fn(async () => ({ user: USER })) } },
}));
vi.mock("@/lib/activation-tracking", () => ({
  trackContactsImported: vi.fn(),
}));

const EVERYONE = {
  logic: "AND" as const,
  groups: [
    { filters: [{ field: "email", operator: "exists" as const, value: null }] },
  ],
};

/** The ids of one owner's rows. Every name in the fixture contains `PREFIX`. */
function idsFor(owner: string) {
  const id = (kind: string) => `${PREFIX}-${owner}-${kind}`;
  return {
    contact: id("contact"),
    email: `${id("contact")}@example.com`,
    topic: id("topic"),
    segment: id("segment"),
    broadcast: id("broadcast"),
    workflow: id("workflow"),
    execution: id("execution"),
    event: id("event"),
    send: id("send"),
  };
}
type Ids = ReturnType<typeof idsFor>;

const own = idsFor("own");
const theirs = idsFor("tenant");
/** Own contact and topic without a link between them, or to any other row. */
const freeContact = idsFor("free").contact;
const freeTopic = idsFor("free").topic;

const newContact = (id: string, tenantId: string | null) => ({
  id,
  organizationId: ORG,
  tenantId,
  email: `${id}@example.com`,
  emailHash: hashContactValue(`${id}@example.com`),
  emailStatus: "active" as const,
  firstName: "Before",
});

async function insertRows(ids: Ids, tenantId: string | null) {
  const owned = { organizationId: ORG, tenantId, name: PREFIX };
  await db.insert(contact).values(newContact(ids.contact, tenantId));
  await db.insert(topic).values({ ...owned, id: ids.topic, slug: ids.topic });
  await db.insert(contactTopic).values({
    contactId: ids.contact,
    topicId: ids.topic,
    status: "subscribed",
  });
  await db
    .insert(segment)
    .values({ ...owned, id: ids.segment, condition: EVERYONE });
  await db.insert(batchSend).values({ ...owned, id: ids.broadcast });
  await db.insert(workflow).values({
    ...owned,
    id: ids.workflow,
    triggerType: "contact_created",
    triggerConfig: {},
  });
  const about = { organizationId: ORG, contactId: ids.contact };
  await db.insert(workflowExecution).values({
    ...about,
    id: ids.execution,
    workflowId: ids.workflow,
    status: "active",
    startedAt: new Date(),
  });
  await db
    .insert(contactEvent)
    .values({ ...about, id: ids.event, eventName: "signup" });
  await db.insert(messageSend).values({
    ...about,
    id: ids.send,
    batchSendId: ids.broadcast,
    sourceType: "batch",
    recipient: ids.email,
    status: "sent",
  });
}

const links = (contactIds: string[]) =>
  db
    .select()
    .from(contactTopic)
    .where(inArray(contactTopic.contactId, contactIds))
    .orderBy(contactTopic.contactId, contactTopic.topicId);

const auditRows = () =>
  db.select().from(auditLog).where(eq(auditLog.organizationId, ORG));

/** Every column of the tenant's rows that an action could change. */
const theirRows = async () => ({
  contacts: await db.select().from(contact).where(eq(contact.tenantId, TENANT)),
  topics: await db.select().from(topic).where(eq(topic.tenantId, TENANT)),
  segments: await db.select().from(segment).where(eq(segment.tenantId, TENANT)),
  links: await links([theirs.contact]),
});

const ownContactByEmail = async (email: string) => {
  const [row] = await db
    .select()
    .from(contact)
    .where(
      and(
        eq(contact.organizationId, ORG),
        isNull(contact.tenantId),
        eq(contact.email, email)
      )
    );
  return row;
};

/** The answer of an action that has to succeed. */
function ok<T extends { success: boolean }>(
  result: T
): Extract<T, { success: true }> {
  if (!result.success) {
    throw new Error(`The action failed: ${JSON.stringify(result)}`);
  }
  return result as Extract<T, { success: true }>;
}

beforeAll(async () => {
  const now = new Date();
  await db.insert(user).values({
    ...USER,
    name: "Own Rows User",
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  await db
    .insert(organization)
    .values({ id: ORG, name: ORG, slug: ORG, createdAt: now });
  await db.insert(member).values({
    id: `${PREFIX}-member`,
    organizationId: ORG,
    userId: USER.id,
    role: "owner",
    createdAt: now,
  });
  await db.insert(subscription).values({
    id: `${PREFIX}-subscription`,
    plan: "scale",
    referenceId: ORG,
    status: "active",
    createdAt: now,
    updatedAt: now,
  });
  await db
    .insert(tenant)
    .values({ id: TENANT, organizationId: ORG, name: "Tenant" });
});

beforeEach(async () => {
  for (const table of [
    auditLog,
    messageSend,
    batchSend,
    workflow,
    segment,
    topic,
    contact,
  ]) {
    await db.delete(table).where(eq(table.organizationId, ORG));
  }
  await insertRows(own, null);
  await insertRows(theirs, TENANT);
});

afterAll(async () => {
  await db.delete(organization).where(eq(organization.id, ORG));
  await db.delete(subscription).where(eq(subscription.referenceId, ORG));
  await db.delete(user).where(eq(user.id, USER.id));
});

describe("lists, numbers and searches", () => {
  beforeEach(async () => {
    // Links between an own row and a tenant's row, which no list may follow.
    await db.insert(contactTopic).values([
      { contactId: theirs.contact, topicId: own.topic, status: "subscribed" },
      { contactId: own.contact, topicId: theirs.topic, status: "subscribed" },
    ]);
  });

  it("finds own rows of each kind", async () => {
    const { results } = ok(await universalSearch(ORG, PREFIX));

    expect({
      contact: results.contact.map((item) => item.id),
      broadcast: results.broadcast.map((item) => item.id),
      workflow: results.workflow.map((item) => item.id),
      segment: results.segment.map((item) => item.id),
      topic: results.topic.map((item) => item.id),
    }).toEqual({
      contact: [own.contact],
      broadcast: [own.broadcast],
      workflow: [own.workflow],
      segment: [own.segment],
      topic: [own.topic],
    });
  });

  it("exports own contacts with their own topics", async () => {
    const result = ok(await exportAllContacts(ORG));

    expect(result.total).toBe(1);
    expect(
      result.contacts.map((row) => ({
        id: row.id,
        topics: row.topics?.map((link) => link.topicId),
      }))
    ).toEqual([{ id: own.contact, topics: [own.topic] }]);
  });

  it("exports no contact for a tenant's topic", async () => {
    const result = ok(await exportAllContacts(ORG, { topicId: theirs.topic }));

    expect(result).toMatchObject({ contacts: [], total: 0 });
  });

  it("lists own topics and counts own contacts in them", async () => {
    const audience = {
      id: own.topic,
      subscriberCount: 1,
      sendableCount: 1,
      pendingCount: 0,
    };

    const list = ok(await listTopics(ORG));
    expect(list.topics).toEqual([expect.objectContaining(audience)]);
    const one = ok(await getTopic(own.topic, ORG));
    expect(one.topic).toMatchObject(audience);
  });

  it("lists the own subscribers of a topic", async () => {
    const result = ok(await getTopicSubscribers(own.topic, ORG));

    expect(result.total).toBe(1);
    expect(result.subscribers.map((row) => row.contactId)).toEqual([
      own.contact,
    ]);
  });

  it("counts own contacts in the analytics", async () => {
    const { analytics } = ok(await getContactAnalytics(ORG));

    expect(analytics.totalContacts).toBe(1);
    expect(analytics.newContactsThisPeriod).toBe(1);
    expect(analytics.dailyGrowth.reduce((sum, day) => sum + day.count, 0)).toBe(
      1
    );
    expect(analytics.listHealth.active).toBe(1);
  });

  it("shows an own contact's timeline", async () => {
    const { events } = ok(await getContactTimeline(own.contact, ORG));

    expect(events.map((event) => event.id).sort()).toEqual(
      [
        `contact_created_${own.contact}`,
        own.event,
        own.send,
        `${own.execution}_started`,
      ].sort()
    );
  });

  it("lists own segments and counts own contacts in them", async () => {
    const { segments } = ok(await listSegments(ORG));

    expect(segments).toEqual([
      expect.objectContaining({ id: own.segment, memberCount: 1 }),
    ]);
  });

  it("splits a segment by own contacts", async () => {
    const result = ok(await splitSegment(own.segment, ORG, 2));

    expect(result.segments).toHaveLength(2);
    expect(
      result.segments.reduce((sum, part) => sum + part.memberCount, 0)
    ).toBe(1);
  });

  it("names an own contact for an address, and none for a tenant's", async () => {
    const mine = ok(await getAddressDetail(ORG, { address: own.email }));
    expect(mine.contact?.id).toBe(own.contact);

    const other = ok(await getAddressDetail(ORG, { address: theirs.email }));
    expect(other.contact).toBeNull();
  });
});

describe("a topic in a segment's condition", () => {
  const inTopic = (
    value: string,
    operator: "hasTopic" | "notHasTopic" = "hasTopic"
  ): FilterCondition => ({
    logic: "AND",
    groups: [{ filters: [{ field: "topics", operator, value }] }],
  });
  const nested = (inner: FilterCondition): FilterCondition => ({
    logic: "AND",
    groups: EVERYONE.groups.map((group) => ({ ...group, nested: inner })),
  });
  const GONE = `${PREFIX}-gone`;
  const missing = (id: string) => ({
    success: false,
    error: `This filter names a topic that doesn't exist: ${id}`,
  });
  const segments = () =>
    db
      .select()
      .from(segment)
      .where(eq(segment.organizationId, ORG))
      .orderBy(segment.id);

  it.each<[string, FilterCondition, string]>([
    ["a tenant's", inTopic(theirs.topic), theirs.topic],
    ["a missing one", inTopic(GONE), GONE],
    ["one in a nested group", nested(inTopic(GONE, "notHasTopic")), GONE],
  ])("is refused when it is %s", async (_what, condition, id) => {
    const before = await segments();

    expect(await createSegment(ORG, { name: "New", condition })).toEqual(
      missing(id)
    );
    expect(await updateSegment(own.segment, ORG, { condition })).toEqual(
      missing(id)
    );

    expect(await segments()).toEqual(before);
    expect(await auditRows()).toEqual([]);
  });

  it("is accepted when it is an own one", async () => {
    const condition = nested(inTopic(own.topic));

    ok(await createSegment(ORG, { name: "New", condition }));
    ok(await updateSegment(own.segment, ORG, { condition }));
  });

  it("may stay after it was deleted, but not with the other operator", async () => {
    await db
      .update(segment)
      .set({ condition: inTopic(GONE) })
      .where(eq(segment.id, own.segment));

    ok(
      await updateSegment(own.segment, ORG, {
        condition: nested(inTopic(GONE)),
      })
    );
    expect(
      await updateSegment(own.segment, ORG, {
        condition: inTopic(GONE, "notHasTopic"),
      })
    ).toEqual(missing(GONE));
  });
});

describe("a tenant's ids", () => {
  const CONTACT = { success: false, error: "Contact not found" };
  const TOPIC = { success: false, error: "Topic not found" };
  const SEGMENT = { success: false, error: "Segment not found" };

  it.each([
    [
      "getContactTimeline",
      () => getContactTimeline(theirs.contact, ORG),
      CONTACT,
    ],
    [
      "subscribeContactToTopics",
      () => subscribeContactToTopics(theirs.contact, ORG, [own.topic]),
      CONTACT,
    ],
    [
      "unsubscribeContactFromTopics",
      () => unsubscribeContactFromTopics(theirs.contact, ORG, [theirs.topic]),
      CONTACT,
    ],
    ["getTopic", () => getTopic(theirs.topic, ORG), TOPIC],
    [
      "updateTopic",
      () => updateTopic(theirs.topic, ORG, { name: "After" }),
      TOPIC,
    ],
    ["deleteTopic", () => deleteTopic(theirs.topic, ORG), TOPIC],
    [
      "getTopicSubscribers",
      () => getTopicSubscribers(theirs.topic, ORG),
      TOPIC,
    ],
    ["getSegment", () => getSegment(theirs.segment, ORG), SEGMENT],
    [
      "updateSegment",
      () => updateSegment(theirs.segment, ORG, { name: "After" }),
      SEGMENT,
    ],
    ["deleteSegment", () => deleteSegment(theirs.segment, ORG), SEGMENT],
    ["splitSegment", () => splitSegment(theirs.segment, ORG, 2), SEGMENT],
  ])(
    "are not found by %s, which writes nothing",
    async (_name, act, answer) => {
      const before = await theirRows();

      expect(await act()).toEqual(answer);

      expect(await theirRows()).toEqual(before);
      expect(await auditRows()).toEqual([]);
      expect(ok(await listSegments(ORG)).segments).toHaveLength(1);
    }
  );

  it("add no link when an own contact is subscribed to a tenant's topic", async () => {
    const before = await links([own.contact]);

    expect(
      await subscribeContactToTopics(own.contact, ORG, [theirs.topic])
    ).toEqual({ success: true });

    expect(await links([own.contact])).toEqual(before);
    expect(await auditRows()).toEqual([]);
  });

  it("count nothing in a bulk unsubscribe", async () => {
    const before = await theirRows();

    expect(
      await bulkUnsubscribeContactsFromTopics(
        ORG,
        [theirs.contact],
        [theirs.topic]
      )
    ).toEqual({ success: true, count: 0 });

    expect(await theirRows()).toEqual(before);
    expect(await auditRows()).toEqual([]);
  });

  it("count nothing in a bulk subscribe", async () => {
    const before = await theirRows();

    expect(
      await bulkSubscribeContactsToTopics(ORG, [theirs.contact], [own.topic])
    ).toEqual({ success: true, count: 0, keptUnsubscribed: 0 });

    expect(await theirRows()).toEqual(before);
    expect((await auditRows()).map((row) => row.metadata)).toEqual([
      { contactCount: 0, topicIds: [own.topic] },
    ]);
  });
});

describe("own and tenant ids together", () => {
  it("bulk subscribes the own contact only", async () => {
    await db.insert(contact).values(newContact(freeContact, null));
    await db.insert(topic).values({
      id: freeTopic,
      organizationId: ORG,
      name: PREFIX,
      slug: freeTopic,
    });
    const before = await theirRows();

    expect(
      await bulkSubscribeContactsToTopics(
        ORG,
        [freeContact, theirs.contact],
        [freeTopic, theirs.topic]
      )
    ).toEqual({ success: true, count: 1, keptUnsubscribed: 0 });

    expect(await links([freeContact])).toEqual([
      expect.objectContaining({ topicId: freeTopic, status: "subscribed" }),
    ]);
    expect(await theirRows()).toEqual(before);
  });
});

describe("an import that updates duplicates", () => {
  const importOne = (email: string, topicIds?: string[]) =>
    importContacts(ORG, {
      contacts: [{ email, firstName: "After" }],
      duplicateStrategy: "update",
      topicIds,
    });

  it("updates the own contact with the address", async () => {
    expect(await importOne(own.email)).toMatchObject({
      success: true,
      created: 0,
      updated: 1,
    });

    expect(await ownContactByEmail(own.email)).toMatchObject({
      id: own.contact,
      firstName: "After",
    });
  });

  it("leaves a tenant's contact with the address as it was", async () => {
    const before = await theirRows();

    await importOne(theirs.email);

    expect(await theirRows()).toEqual(before);
  });

  it("adds no link to a tenant's topic", async () => {
    const before = await links([own.contact]);

    expect(await importOne(own.email, [theirs.topic])).toMatchObject({
      success: true,
      updated: 1,
    });

    expect(await links([own.contact])).toEqual(before);
  });
});
