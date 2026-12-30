/**
 * The unsubscribe link and the preference centre for a tenant's contact (real DB)
 *
 * The token names a contact and an organization, and the contact row says which
 * tenant it belongs to. Every later read and write stays with that tenant.
 *
 * Only the SQS queue is mocked; `@wraps/db` and the token library are real.
 */

import { and, contact, contactTopic, db, eq, tenant, topic } from "@wraps/db";
import { Elysia } from "elysia";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  type BaseOrgFixture,
  cleanupBaseOrg,
  seedBaseOrg,
} from "../(ee)/__tests__/fixtures/real-db";

vi.mock("../services/workflow-queue", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../services/workflow-queue")>();
  return {
    ...actual,
    enqueueWorkflowStep: vi.fn().mockResolvedValue(undefined),
    enqueueWorkflowStepBatch: vi.fn().mockResolvedValue(undefined),
    deleteScheduledStep: vi.fn().mockResolvedValue(undefined),
  };
});

const { unsubscribeRoutes } = await import("../routes/unsubscribe");
const { generateUnsubscribeToken } = await import("../lib/unsubscribe-token");
const { updateTopicSubscriptions } = await import(
  "../services/preference-subscriptions"
);

const TEST_PREFIX = "unsub-tenant-db";
const TENANT = `${TEST_PREFIX}-tenant`;
const TENANT_CONTACT = `${TEST_PREFIX}-tenant-contact`;
const TENANT_TOPIC = `${TEST_PREFIX}-tenant-topic`;
const OWN_TOPIC = `${TEST_PREFIX}-own-topic`;

let fixture: BaseOrgFixture;

async function request(method: "GET" | "POST", topicId?: string) {
  const token = await generateUnsubscribeToken(
    TENANT_CONTACT,
    fixture.ids.org,
    topicId
  );
  return new Elysia()
    .use(unsubscribeRoutes)
    .handle(new Request(`http://localhost/unsubscribe/${token}`, { method }));
}

/** Email status of both contacts and status of their topic links. */
async function readState() {
  const statusOf = async (id: string) => {
    const [row] = await db
      .select({ status: contact.emailStatus })
      .from(contact)
      .where(
        and(eq(contact.id, id), eq(contact.organizationId, fixture.ids.org))
      );
    return row?.status;
  };
  const linksOf = async (id: string) =>
    Object.fromEntries(
      (
        await db
          .select()
          .from(contactTopic)
          .where(eq(contactTopic.contactId, id))
      ).map((link) => [link.topicId, link.status])
    );
  return {
    tenant: {
      email: await statusOf(TENANT_CONTACT),
      topics: await linksOf(TENANT_CONTACT),
    },
    own: {
      email: await statusOf(fixture.ids.contact),
      topics: await linksOf(fixture.ids.contact),
    },
  };
}

const UNCHANGED = {
  tenant: { email: "active", topics: { [TENANT_TOPIC]: "subscribed" } },
  own: { email: "active", topics: { [OWN_TOPIC]: "subscribed" } },
};

beforeAll(async () => {
  fixture = await seedBaseOrg(TEST_PREFIX);
  const { org } = fixture.ids;
  await db
    .insert(tenant)
    .values({ id: TENANT, organizationId: org, name: TENANT })
    .onConflictDoNothing();
  await db
    .insert(contact)
    .values({
      id: TENANT_CONTACT,
      organizationId: org,
      tenantId: TENANT,
      email: `${TENANT_CONTACT}@example.com`,
      emailHash: TENANT_CONTACT,
    })
    .onConflictDoNothing();
  await db
    .insert(topic)
    .values([
      {
        id: TENANT_TOPIC,
        organizationId: org,
        tenantId: TENANT,
        name: "Tenant news",
        slug: TENANT_TOPIC,
      },
      {
        id: OWN_TOPIC,
        organizationId: org,
        name: "Own news",
        slug: OWN_TOPIC,
      },
    ])
    .onConflictDoNothing();
});

beforeEach(async () => {
  for (const [contactId, topicId] of [
    [TENANT_CONTACT, TENANT_TOPIC],
    [fixture.ids.contact, OWN_TOPIC],
  ] as const) {
    await db
      .update(contact)
      .set({ emailStatus: "active", emailUnsubscribedAt: null })
      .where(
        and(
          eq(contact.id, contactId),
          eq(contact.organizationId, fixture.ids.org)
        )
      );
    await db.delete(contactTopic).where(eq(contactTopic.contactId, contactId));
    await db
      .insert(contactTopic)
      .values({ contactId, topicId, status: "subscribed" });
  }
});

afterAll(async () => {
  await cleanupBaseOrg(TEST_PREFIX);
});

describe("unsubscribe for a tenant's contact (real DB)", () => {
  it("a global unsubscribe changes that contact and its topic, not the organization's own", async () => {
    const res = await request("POST");

    expect(res.status).toBe(200);
    expect(await readState()).toEqual({
      tenant: {
        email: "unsubscribed",
        topics: { [TENANT_TOPIC]: "unsubscribed" },
      },
      own: UNCHANGED.own,
    });
  });

  it("the page names the tenant's topic", async () => {
    const res = await request("GET", TENANT_TOPIC);

    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Tenant news");
  });

  it("the page for the organization's own topic says 'this topic'", async () => {
    const res = await request("GET", OWN_TOPIC);

    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("this topic");
    expect(html).not.toContain("Own news");
  });

  it("a link for the tenant's topic unsubscribes that row only", async () => {
    const res = await request("POST", TENANT_TOPIC);

    expect(res.status).toBe(200);
    expect(await readState()).toEqual({
      tenant: {
        email: "active",
        topics: { [TENANT_TOPIC]: "unsubscribed" },
      },
      own: UNCHANGED.own,
    });
  });

  it("a link for the organization's own topic answers 200 and writes nothing", async () => {
    // Nothing in `contact_topic` stops this row existing.
    await db.insert(contactTopic).values({
      contactId: TENANT_CONTACT,
      topicId: OWN_TOPIC,
      status: "subscribed",
    });
    const before = await readState();

    const res = await request("POST", OWN_TOPIC);

    expect(res.status).toBe(200);
    expect(await readState()).toEqual(before);
  });

  it("the preference centre moves the tenant's topic and ignores the organization's own", async () => {
    const result = await updateTopicSubscriptions({
      organizationId: fixture.ids.org,
      contactId: TENANT_CONTACT,
      subscriptions: { [TENANT_TOPIC]: false, [OWN_TOPIC]: true },
    });

    expect(result).toEqual({
      found: true,
      pendingTopics: [],
      subscribed: 0,
      unsubscribed: 1,
    });
    expect(await readState()).toEqual({
      tenant: {
        email: "active",
        topics: { [TENANT_TOPIC]: "unsubscribed" },
      },
      own: UNCHANGED.own,
    });
  });
});
