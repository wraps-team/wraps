/**
 * POST /v1/preference-events/update (real DB)
 *
 * The preference centre's topic save. Authenticated only by the unsubscribe
 * token; the API writes `contact_topic` itself. Topic workflow events fire
 * only for changes this request made, with topic names read from the
 * database, and a repeated request that changes nothing fires nothing. A
 * double opt-in topic goes `pending` and sends one confirmation email, when
 * the row first becomes pending.
 *
 * Boundary mocked: the SQS queue and the confirmation email. The
 * workflow-events emitters are wrapped around their real implementations so
 * calls can be counted. `@wraps/db` and the token library are real.
 */

import { and, contactTopic, db, eq, topic } from "@wraps/db";
import { Elysia } from "elysia";
import * as jose from "jose";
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
    emitTopicSubscribed: vi.fn(actual.emitTopicSubscribed),
    emitTopicUnsubscribed: vi.fn(actual.emitTopicUnsubscribed),
  };
});

vi.mock("@wraps/email", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@wraps/email")>();
  return {
    ...actual,
    sendTopicConfirmationEmail: vi.fn().mockResolvedValue(true),
  };
});

const { preferenceEventsRoutes } = await import("../routes/preference-events");
const { generateUnsubscribeToken } = await import("../lib/unsubscribe-token");
const { emitTopicSubscribed, emitTopicUnsubscribed } = await import(
  "../services/workflow-events"
);
const { sendTopicConfirmationEmail } = await import("@wraps/email");

const TEST_PREFIX = "pref-update-db";
const PLAIN = `${TEST_PREFIX}-plain`;
const PLAIN_B = `${TEST_PREFIX}-plain-b`;
const DOUBLE = `${TEST_PREFIX}-double`;
const DOUBLE_B = `${TEST_PREFIX}-double-b`;
const OTHER_ORG_TOPIC = `${TEST_PREFIX}-other`;
const ALL_TOPICS = [PLAIN, PLAIN_B, DOUBLE, DOUBLE_B, OTHER_ORG_TOPIC];

const mockedSubscribed = vi.mocked(emitTopicSubscribed);
const mockedUnsubscribed = vi.mocked(emitTopicUnsubscribed);
const mockedEmail = vi.mocked(sendTopicConfirmationEmail);

let fixture: BaseOrgFixture;

function update(body: unknown) {
  return new Elysia().use(preferenceEventsRoutes).handle(
    new Request("http://localhost/v1/preference-events/update", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

async function save(subscriptions: Record<string, boolean>) {
  const { ids } = fixture;
  const token = await generateUnsubscribeToken(ids.contact, ids.org);
  return update({ token, subscriptions });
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

async function seedRow(
  topicId: string,
  values: Partial<typeof contactTopic.$inferInsert> & { status: string }
) {
  await db
    .insert(contactTopic)
    .values({ contactId: fixture.ids.contact, topicId, ...values });
}

/** A token signed with the same secret the route verifies with, already expired. */
async function expiredToken(contactId: string, organizationId: string) {
  const secret = new TextEncoder().encode(
    process.env.UNSUBSCRIBE_SECRET ??
      "dev-unsubscribe-secret-change-in-production"
  );
  const now = Math.floor(Date.now() / 1000);
  return await new jose.SignJWT({
    cid: contactId,
    oid: organizationId,
    type: "unsub",
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt(now - 7200)
    .setExpirationTime(now - 3600)
    .sign(secret);
}

describe("POST /v1/preference-events/update (real DB)", () => {
  beforeAll(async () => {
    fixture = await seedBaseOrg(TEST_PREFIX);
    const { ids } = fixture;
    await db
      .insert(topic)
      .values([
        {
          id: PLAIN,
          organizationId: ids.org,
          name: "Newsletter",
          slug: `${TEST_PREFIX}-plain`,
        },
        {
          id: PLAIN_B,
          organizationId: ids.org,
          name: "Product updates",
          slug: `${TEST_PREFIX}-plain-b`,
        },
        {
          id: DOUBLE,
          organizationId: ids.org,
          name: "Security notices",
          slug: `${TEST_PREFIX}-double`,
          doubleOptIn: true,
        },
        {
          id: DOUBLE_B,
          organizationId: ids.org,
          name: "Billing notices",
          slug: `${TEST_PREFIX}-double-b`,
          doubleOptIn: true,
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
    const { ids } = fixture;
    for (const id of [ids.contact, ids.otherContact]) {
      await db.delete(contactTopic).where(eq(contactTopic.contactId, id));
    }
  });

  afterAll(async () => {
    for (const id of ALL_TOPICS) {
      await db.delete(contactTopic).where(eq(contactTopic.topicId, id));
      await db.delete(topic).where(eq(topic.id, id));
    }
    await cleanupBaseOrg(TEST_PREFIX);
  });

  describe("subscribing", () => {
    it("a double opt-in topic with no row becomes pending, sends one confirmation email and fires no workflow event", async () => {
      const { ids } = fixture;

      const res = await save({ [DOUBLE]: true });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        success: true,
        pendingTopics: [DOUBLE],
      });
      expect(await rowOf(ids.contact, DOUBLE)).toMatchObject({
        status: "pending",
        confirmedAt: null,
      });
      expect(mockedEmail).toHaveBeenCalledTimes(1);
      expect(mockedEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          contactId: ids.contact,
          organizationId: ids.org,
          topicId: DOUBLE,
          topicName: "Security notices",
        })
      );
      expect(mockedSubscribed).not.toHaveBeenCalled();
      expect(mockedUnsubscribed).not.toHaveBeenCalled();
    });

    it("several topics going pending in one save each get their email, without waiting on one another", async () => {
      const { ids } = fixture;
      // Each send finishes only once both have started, so the two emails
      // must be in flight together; a send that waits more than 2 s fails.
      let started = 0;
      let release: () => void = () => undefined;
      const bothStarted = new Promise<void>((resolve) => {
        release = resolve;
      });
      const delivered: string[] = [];
      const send = async ({ topicId }: { topicId: string }) => {
        started += 1;
        if (started === 2) {
          release();
        }
        await Promise.race([
          bothStarted,
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("send waited on another")), 2000)
          ),
        ]);
        delivered.push(topicId);
        return true;
      };
      mockedEmail.mockImplementationOnce(send).mockImplementationOnce(send);

      const res = await save({ [DOUBLE]: true, [DOUBLE_B]: true });

      expect(res.status).toBe(200);
      expect((await res.json()).pendingTopics.sort()).toEqual(
        [DOUBLE, DOUBLE_B].sort()
      );
      expect((await rowOf(ids.contact, DOUBLE))?.status).toBe("pending");
      expect((await rowOf(ids.contact, DOUBLE_B))?.status).toBe("pending");
      expect(delivered.sort()).toEqual([DOUBLE, DOUBLE_B].sort());
      expect(mockedSubscribed).not.toHaveBeenCalled();
    });

    it("repeating the request on a pending row sends no second email, fires nothing and still reports it pending", async () => {
      const { ids } = fixture;
      expect((await save({ [DOUBLE]: true })).status).toBe(200);
      vi.clearAllMocks();

      const res = await save({ [DOUBLE]: true });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ pendingTopics: [DOUBLE] });
      expect((await rowOf(ids.contact, DOUBLE))?.status).toBe("pending");
      expect(mockedEmail).not.toHaveBeenCalled();
      expect(mockedSubscribed).not.toHaveBeenCalled();
    });

    it("a plain topic with no row becomes subscribed and fires one topic_subscribed with the stored name", async () => {
      const { ids } = fixture;

      const res = await save({ [PLAIN]: true });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ success: true });
      expect(await rowOf(ids.contact, PLAIN)).toMatchObject({
        status: "subscribed",
      });
      expect(mockedSubscribed).toHaveBeenCalledTimes(1);
      expect(mockedSubscribed).toHaveBeenCalledWith({
        contactId: ids.contact,
        scope: { organizationId: ids.org, tenantId: null },
        topicId: PLAIN,
        topicName: "Newsletter",
      });
      expect(mockedEmail).not.toHaveBeenCalled();
    });

    it("repeating subscribed on an already subscribed row fires nothing and keeps the row", async () => {
      const { ids } = fixture;
      const subscribedAt = new Date("2026-01-01T00:00:00Z");
      await seedRow(PLAIN, { status: "subscribed", subscribedAt });

      const res = await save({ [PLAIN]: true });

      expect(res.status).toBe(200);
      const row = await rowOf(ids.contact, PLAIN);
      expect(row?.status).toBe("subscribed");
      expect(row?.subscribedAt?.toISOString()).toBe(subscribedAt.toISOString());
      expect(mockedSubscribed).not.toHaveBeenCalled();
      expect(mockedEmail).not.toHaveBeenCalled();
    });

    it("an already subscribed double opt-in topic is not sent back to pending", async () => {
      const { ids } = fixture;
      await seedRow(DOUBLE, { status: "subscribed" });

      const res = await save({ [DOUBLE]: true });

      expect(res.status).toBe(200);
      expect((await rowOf(ids.contact, DOUBLE))?.status).toBe("subscribed");
      expect(mockedEmail).not.toHaveBeenCalled();
      expect(mockedSubscribed).not.toHaveBeenCalled();
    });

    it("resubscribing a previously confirmed double opt-in topic skips confirmation and fires topic_subscribed", async () => {
      const { ids } = fixture;
      const confirmedAt = new Date("2026-01-01T00:00:00Z");
      await seedRow(DOUBLE, {
        status: "unsubscribed",
        confirmedAt,
        unsubscribedAt: new Date("2026-02-01T00:00:00Z"),
      });

      const res = await save({ [DOUBLE]: true });

      expect(res.status).toBe(200);
      const row = await rowOf(ids.contact, DOUBLE);
      expect(row?.status).toBe("subscribed");
      expect(row?.confirmedAt?.toISOString()).toBe(confirmedAt.toISOString());
      expect(row?.unsubscribedAt).toBeNull();
      expect(mockedEmail).not.toHaveBeenCalled();
      expect(mockedSubscribed).toHaveBeenCalledTimes(1);
    });

    it("resubscribing a never-confirmed double opt-in topic goes pending and sends one email", async () => {
      const { ids } = fixture;
      await seedRow(DOUBLE, {
        status: "unsubscribed",
        unsubscribedAt: new Date("2026-02-01T00:00:00Z"),
      });

      const res = await save({ [DOUBLE]: true });

      expect(res.status).toBe(200);
      expect((await rowOf(ids.contact, DOUBLE))?.status).toBe("pending");
      expect(mockedEmail).toHaveBeenCalledTimes(1);
      expect(mockedSubscribed).not.toHaveBeenCalled();
    });

    it.each([
      [
        "a pending row on a topic that no longer needs confirmation",
        PLAIN,
        "Newsletter",
        null,
      ],
      [
        "a pending row the contact already confirmed once",
        DOUBLE,
        "Security notices",
        new Date("2026-01-01T00:00:00Z"),
      ],
    ] as const)(
      "%s becomes subscribed, sends no email and fires one topic_subscribed",
      async (_case, topicId, topicName, confirmedAt) => {
        const { ids } = fixture;
        await seedRow(topicId, { status: "pending", confirmedAt });

        const res = await save({ [topicId]: true });

        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
          pendingTopics: [],
          subscribed: 1,
        });
        const row = await rowOf(ids.contact, topicId);
        expect(row?.status).toBe("subscribed");
        expect(row?.subscribedAt).not.toBeNull();
        expect(mockedEmail).not.toHaveBeenCalled();
        expect(mockedSubscribed).toHaveBeenCalledTimes(1);
        expect(mockedSubscribed).toHaveBeenCalledWith(
          expect.objectContaining({
            contactId: ids.contact,
            topicId,
            topicName,
          })
        );
      }
    );

    it("two identical requests at once fire one topic_subscribed", async () => {
      const { ids } = fixture;

      const [a, b] = await Promise.all([
        save({ [PLAIN]: true }),
        save({ [PLAIN]: true }),
      ]);

      expect([a.status, b.status]).toEqual([200, 200]);
      expect((await rowOf(ids.contact, PLAIN))?.status).toBe("subscribed");
      expect(mockedSubscribed).toHaveBeenCalledTimes(1);
    });
  });

  describe("unsubscribing", () => {
    it("a subscribed row becomes unsubscribed and fires one topic_unsubscribed with the stored name", async () => {
      const { ids } = fixture;
      await seedRow(PLAIN, { status: "subscribed" });

      const res = await save({ [PLAIN]: false });

      expect(res.status).toBe(200);
      const row = await rowOf(ids.contact, PLAIN);
      expect(row?.status).toBe("unsubscribed");
      expect(row?.unsubscribedAt).not.toBeNull();
      expect(mockedUnsubscribed).toHaveBeenCalledTimes(1);
      expect(mockedUnsubscribed).toHaveBeenCalledWith({
        contactId: ids.contact,
        scope: { organizationId: ids.org, tenantId: null },
        topicId: PLAIN,
        topicName: "Newsletter",
      });
    });

    it("repeating the request on an unsubscribed row fires nothing and keeps the first unsubscribedAt", async () => {
      const { ids } = fixture;
      const unsubscribedAt = new Date("2026-02-01T00:00:00Z");
      await seedRow(PLAIN, { status: "unsubscribed", unsubscribedAt });

      const res = await save({ [PLAIN]: false });

      expect(res.status).toBe(200);
      const row = await rowOf(ids.contact, PLAIN);
      expect(row?.unsubscribedAt?.toISOString()).toBe(
        unsubscribedAt.toISOString()
      );
      expect(mockedUnsubscribed).not.toHaveBeenCalled();
    });

    it("a topic the contact has no row for fires nothing and writes nothing", async () => {
      const { ids } = fixture;

      const res = await save({ [PLAIN]: false });

      expect(res.status).toBe(200);
      expect(await rowOf(ids.contact, PLAIN)).toBeUndefined();
      expect(mockedUnsubscribed).not.toHaveBeenCalled();
    });

    it("a pending row becomes unsubscribed and fires topic_unsubscribed", async () => {
      const { ids } = fixture;
      await seedRow(DOUBLE, { status: "pending", subscribedAt: null });

      const res = await save({ [DOUBLE]: false });

      expect(res.status).toBe(200);
      expect((await rowOf(ids.contact, DOUBLE))?.status).toBe("unsubscribed");
      expect(mockedUnsubscribed).toHaveBeenCalledTimes(1);
    });

    it("two identical requests at once fire one topic_unsubscribed", async () => {
      await seedRow(PLAIN, { status: "subscribed" });

      const [a, b] = await Promise.all([
        save({ [PLAIN]: false }),
        save({ [PLAIN]: false }),
      ]);

      expect([a.status, b.status]).toEqual([200, 200]);
      expect(mockedUnsubscribed).toHaveBeenCalledTimes(1);
    });
  });

  describe("what a request can touch", () => {
    it("a mixed request changes only the topics it names, one event per change", async () => {
      const { ids } = fixture;
      await seedRow(PLAIN, { status: "subscribed" });
      await seedRow(PLAIN_B, { status: "subscribed" });

      const res = await save({ [PLAIN]: false, [DOUBLE]: true });

      expect(res.status).toBe(200);
      expect((await rowOf(ids.contact, PLAIN))?.status).toBe("unsubscribed");
      expect((await rowOf(ids.contact, DOUBLE))?.status).toBe("pending");
      expect((await rowOf(ids.contact, PLAIN_B))?.status).toBe("subscribed");
      expect(mockedUnsubscribed).toHaveBeenCalledTimes(1);
      expect(mockedSubscribed).not.toHaveBeenCalled();
    });

    it("another org's topic and an unknown topic are ignored: nothing written, nothing fired", async () => {
      const { ids } = fixture;

      const res = await save({
        [OTHER_ORG_TOPIC]: true,
        "no-such-topic": true,
      });

      expect(res.status).toBe(200);
      expect(await rowOf(ids.contact, OTHER_ORG_TOPIC)).toBeUndefined();
      expect(await rowOf(ids.contact, "no-such-topic")).toBeUndefined();
      expect(mockedSubscribed).not.toHaveBeenCalled();
      expect(mockedEmail).not.toHaveBeenCalled();
    });

    it("a row pointing at another org's topic is not unsubscribed or reported", async () => {
      const { ids } = fixture;
      // contact_topic has no org column, so nothing stops this row existing.
      await seedRow(OTHER_ORG_TOPIC, { status: "subscribed" });

      const res = await save({ [OTHER_ORG_TOPIC]: false });

      expect(res.status).toBe(200);
      expect((await rowOf(ids.contact, OTHER_ORG_TOPIC))?.status).toBe(
        "subscribed"
      );
      expect(mockedUnsubscribed).not.toHaveBeenCalled();
    });

    it("a token pairing a contact with another org's id writes nothing, fires nothing and answers 404", async () => {
      const { ids } = fixture;
      // Org B's contact paired with org A.
      const token = await generateUnsubscribeToken(ids.otherContact, ids.org);

      const res = await update({ token, subscriptions: { [PLAIN]: true } });

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Contact not found" });
      expect(await rowOf(ids.otherContact, PLAIN)).toBeUndefined();
      expect(mockedSubscribed).not.toHaveBeenCalled();
    });

    it("a request cannot carry its own contact or org: the token decides", async () => {
      const { ids } = fixture;
      const token = await generateUnsubscribeToken(ids.contact, ids.org);

      const res = await update({
        token,
        contactId: ids.otherContact,
        organizationId: ids.otherOrg,
        subscriptions: { [PLAIN]: true },
      });

      expect(res.status).toBe(200);
      expect((await rowOf(ids.contact, PLAIN))?.status).toBe("subscribed");
      expect(await rowOf(ids.otherContact, PLAIN)).toBeUndefined();
    });
  });

  describe("refused requests write nothing", () => {
    it.each([
      ["an invalid token", async () => "not-a-real-token"],
      [
        "an expired token",
        async () => expiredToken(fixture.ids.contact, fixture.ids.org),
      ],
    ])("%s answers 401 with an error", async (_name, token) => {
      const { ids } = fixture;

      const res = await update({
        token: await token(),
        subscriptions: { [PLAIN]: true },
      });

      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: expect.any(String) });
      expect(await rowOf(ids.contact, PLAIN)).toBeUndefined();
      expect(mockedSubscribed).not.toHaveBeenCalled();
    });

    it("accepts the largest allowed request and refuses one more topic", async () => {
      const { ids } = fixture;
      const token = await generateUnsubscribeToken(ids.contact, ids.org);
      const subscriptions = (count: number) =>
        Object.fromEntries(
          Array.from({ length: count }, (_, i) => [
            `${TEST_PREFIX}-x-${i}`,
            true,
          ])
        );

      const atBound = await update({
        token,
        subscriptions: subscriptions(500),
      });
      const overBound = await update({
        token,
        subscriptions: { ...subscriptions(500), [PLAIN]: true },
      });

      expect(atBound.status).toBe(200);
      expect(overBound.status).toBe(422);
      expect(await rowOf(ids.contact, PLAIN)).toBeUndefined();
    });

    it("a non-boolean value is refused", async () => {
      const { ids } = fixture;
      const token = await generateUnsubscribeToken(ids.contact, ids.org);

      const res = await update({ token, subscriptions: { [PLAIN]: "yes" } });

      expect(res.status).toBe(422);
      expect(await rowOf(ids.contact, PLAIN)).toBeUndefined();
    });
  });
});
