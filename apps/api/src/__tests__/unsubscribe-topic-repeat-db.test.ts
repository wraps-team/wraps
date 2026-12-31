/**
 * POST /unsubscribe/:token for a topic link (real DB)
 *
 * `topic_unsubscribed` fires only when the request moved a row of the
 * token's org from a live status to `unsubscribed`. A repeat of the same
 * link, a link for a topic the contact has no row for, and a link whose
 * topic belongs to another org each fire nothing and write nothing.
 *
 * Boundary mocked: the SQS queue. The workflow-events emitters are wrapped
 * around their real implementations so calls can be counted.
 */

import { and, contactTopic, db, eq, topic } from "@wraps/db";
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

vi.mock("../services/workflow-events", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../services/workflow-events")>();
  return {
    ...actual,
    emitTopicUnsubscribed: vi.fn(actual.emitTopicUnsubscribed),
  };
});

const { unsubscribeRoutes } = await import("../routes/unsubscribe");
const { generateUnsubscribeToken } = await import("../lib/unsubscribe-token");
const { emitTopicUnsubscribed } = await import("../services/workflow-events");

const TEST_PREFIX = "unsub-topic-repeat-db";
const TOPIC = `${TEST_PREFIX}-topic`;
const OTHER_ORG_TOPIC = `${TEST_PREFIX}-other`;

const mockedUnsubscribed = vi.mocked(emitTopicUnsubscribed);

let fixture: BaseOrgFixture;

function postUnsubscribe(token: string) {
  return new Elysia()
    .use(unsubscribeRoutes)
    .handle(
      new Request(`http://localhost/unsubscribe/${token}`, { method: "POST" })
    );
}

async function rowOf(contactId: string, topicId: string) {
  const [row] = await db
    .select()
    .from(contactTopic)
    .where(
      and(
        eq(contactTopic.contactId, contactId),
        eq(contactTopic.topicId, topicId)
      )
    );
  return row;
}

describe("POST /unsubscribe/:token with a topic (real DB)", () => {
  beforeAll(async () => {
    fixture = await seedBaseOrg(TEST_PREFIX);
    const { ids } = fixture;
    await db
      .insert(topic)
      .values([
        {
          id: TOPIC,
          organizationId: ids.org,
          name: "Newsletter",
          slug: `${TEST_PREFIX}-topic`,
        },
        {
          id: OTHER_ORG_TOPIC,
          organizationId: ids.otherOrg,
          name: "Other org topic",
          slug: `${TEST_PREFIX}-other`,
        },
      ])
      .onConflictDoNothing();
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    await db
      .delete(contactTopic)
      .where(eq(contactTopic.contactId, fixture.ids.contact));
  });

  afterAll(async () => {
    for (const id of [TOPIC, OTHER_ORG_TOPIC]) {
      await db.delete(contactTopic).where(eq(contactTopic.topicId, id));
      await db.delete(topic).where(eq(topic.id, id));
    }
    await cleanupBaseOrg(TEST_PREFIX);
  });

  it("still unsubscribes a subscribed row and fires one topic_unsubscribed with the stored name", async () => {
    const { ids } = fixture;
    await db
      .insert(contactTopic)
      .values({ contactId: ids.contact, topicId: TOPIC, status: "subscribed" });
    const token = await generateUnsubscribeToken(ids.contact, ids.org, TOPIC);

    const res = await postUnsubscribe(token);

    expect(res.status).toBe(200);
    expect((await rowOf(ids.contact, TOPIC))?.status).toBe("unsubscribed");
    expect(mockedUnsubscribed).toHaveBeenCalledTimes(1);
    expect(mockedUnsubscribed).toHaveBeenCalledWith({
      contactId: ids.contact,
      scope: { organizationId: ids.org, tenantId: null },
      topicId: TOPIC,
      topicName: "Newsletter",
    });
  });

  it("repeating the link fires no second topic_unsubscribed and keeps the first unsubscribedAt", async () => {
    const { ids } = fixture;
    await db
      .insert(contactTopic)
      .values({ contactId: ids.contact, topicId: TOPIC, status: "subscribed" });
    const token = await generateUnsubscribeToken(ids.contact, ids.org, TOPIC);
    expect((await postUnsubscribe(token)).status).toBe(200);
    const first = (await rowOf(ids.contact, TOPIC))?.unsubscribedAt;
    vi.clearAllMocks();

    const second = await postUnsubscribe(token);

    expect(second.status).toBe(200);
    expect(mockedUnsubscribed).not.toHaveBeenCalled();
    expect((await rowOf(ids.contact, TOPIC))?.unsubscribedAt).toEqual(first);
  });

  it("a link for a topic the contact has no row for fires nothing", async () => {
    const { ids } = fixture;
    const token = await generateUnsubscribeToken(ids.contact, ids.org, TOPIC);

    const res = await postUnsubscribe(token);

    expect(res.status).toBe(200);
    expect(await rowOf(ids.contact, TOPIC)).toBeUndefined();
    expect(mockedUnsubscribed).not.toHaveBeenCalled();
  });

  it("a link whose topic belongs to another org neither writes nor fires", async () => {
    const { ids } = fixture;
    // contact_topic has no org column, so nothing stops this row existing.
    await db.insert(contactTopic).values({
      contactId: ids.contact,
      topicId: OTHER_ORG_TOPIC,
      status: "subscribed",
    });
    const token = await generateUnsubscribeToken(
      ids.contact,
      ids.org,
      OTHER_ORG_TOPIC
    );

    const res = await postUnsubscribe(token);

    expect(res.status).toBe(200);
    expect((await rowOf(ids.contact, OTHER_ORG_TOPIC))?.status).toBe(
      "subscribed"
    );
    expect(mockedUnsubscribed).not.toHaveBeenCalled();
  });

  it("still unsubscribes a pending row and reports it", async () => {
    const { ids } = fixture;
    await db
      .insert(contactTopic)
      .values({ contactId: ids.contact, topicId: TOPIC, status: "pending" });
    const token = await generateUnsubscribeToken(ids.contact, ids.org, TOPIC);

    const res = await postUnsubscribe(token);

    expect(res.status).toBe(200);
    expect((await rowOf(ids.contact, TOPIC))?.status).toBe("unsubscribed");
    expect(mockedUnsubscribed).toHaveBeenCalledTimes(1);
  });
});
