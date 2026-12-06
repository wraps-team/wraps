/**
 * Workflow topic steps and contact topic reads use only the org's own topics
 * (real DB).
 *
 * A workflow's `subscribe_topic` / `unsubscribe_topic` step names a topic by
 * id. The step runs against the executing org's contact, so it only ever
 * touches a topic that belongs to that org: a topic id from another org fails
 * the subscribe step and writes nothing, and the unsubscribe step leaves the
 * row alone. Contact topic reads join only the org's own topics.
 *
 * What is mocked: the SQS/scheduler boundary, the SES/SMS clients and the
 * workflow event emitters. @wraps/db is real.
 *
 * TEST_PREFIX: wf-topic-org-db (unique across all *-db.test.ts files)
 */

import {
  and,
  contact,
  contactTopic,
  db,
  eq,
  topic,
  workflow,
  workflowExecution,
  workflowStepExecution,
} from "@wraps/db";
import { inArray } from "drizzle-orm";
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
  baseOrgIds,
  cleanupBaseOrg,
  clearWorkflowState,
  executionRow,
  seedBaseOrg,
  workflowRow,
} from "./fixtures/real-db";
import { makeSQSEvent } from "./fixtures/workflow-fixtures";

vi.mock("../../services/workflow-queue", async () => {
  const actual = await vi.importActual<
    typeof import("../../services/workflow-queue")
  >("../../services/workflow-queue");
  return {
    ...actual,
    enqueueWorkflowStep: vi.fn().mockResolvedValue(undefined),
    enqueueWorkflowStepBatch: vi.fn().mockResolvedValue(undefined),
    scheduleWorkflowStep: vi.fn().mockResolvedValue("sched-step"),
    scheduleWaitTimeout: vi.fn().mockResolvedValue("sched-wait"),
    deleteScheduledStep: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("@aws-sdk/client-sesv2", () => ({
  SESv2Client: vi.fn().mockImplementation(() => ({ send: vi.fn() })),
  SendEmailCommand: vi.fn(),
}));

vi.mock("@aws-sdk/client-pinpoint-sms-voice-v2", () => ({
  PinpointSMSVoiceV2Client: vi
    .fn()
    .mockImplementation(() => ({ send: vi.fn() })),
  SendTextMessageCommand: vi.fn(),
}));

vi.mock("@wraps/email", () => ({
  sendTopicConfirmationEmail: vi.fn().mockResolvedValue(true),
}));

vi.mock("../../services/workflow-events", async () => {
  const actual = await vi.importActual<
    typeof import("../../services/workflow-events")
  >("../../services/workflow-events");
  return {
    ...actual,
    checkSegmentEntry: vi.fn().mockResolvedValue(undefined),
    checkSegmentExit: vi.fn().mockResolvedValue(undefined),
    getSegmentMembership: vi.fn().mockResolvedValue([]),
    emitTopicSubscribed: vi.fn().mockResolvedValue(undefined),
    emitTopicUnsubscribed: vi.fn().mockResolvedValue(undefined),
  };
});

const TEST_PREFIX = "wf-topic-org-db";
const ids = baseOrgIds(TEST_PREFIX);

const { handler } = await import("../workers/workflow-processor");
const { contactsRoutes } = await import("../../routes/contacts");
const { contactsTopicsRoutes } = await import("../../routes/contacts-topics");
const { FULL_ACCESS_PERMISSIONS } = await import("../../services/api-keys");
const { emitTopicUnsubscribed } = await import(
  "../../services/workflow-events"
);

const OWN_TOPIC = `${TEST_PREFIX}-own-topic`;
const OTHER_ORG_TOPIC = `${TEST_PREFIX}-other-org-topic`;
const WF_ID = `${ids.org}-wf`;
const EXEC_ID = `${ids.org}-exec`;

function topicRow(id: string, organizationId: string) {
  const now = new Date();
  return {
    id,
    organizationId,
    name: `${id} name`,
    slug: id,
    description: null,
    public: true,
    doubleOptIn: false,
    createdAt: now,
    updatedAt: now,
    createdBy: null,
  } as typeof topic.$inferInsert;
}

function topicStepWorkflow(
  stepType: "subscribe_topic" | "unsubscribe_topic",
  topicId: string
) {
  return workflowRow(ids, {
    id: WF_ID,
    steps: [
      {
        id: "trigger-1",
        type: "trigger",
        name: "Trigger",
        position: { x: 0, y: 0 },
        config: { type: "trigger", triggerType: "event" },
      },
      {
        id: "step-topic",
        type: stepType,
        name: "Topic",
        position: { x: 0, y: 100 },
        config: { type: stepType, topicId, channel: "email" },
      },
    ],
    transitions: [
      { id: "t1", fromStepId: "trigger-1", toStepId: "step-topic" },
    ],
  } as Partial<typeof workflow.$inferInsert>);
}

async function runTopicStep(
  stepType: "subscribe_topic" | "unsubscribe_topic",
  topicId: string
) {
  await db.insert(workflow).values(topicStepWorkflow(stepType, topicId));
  await db.insert(workflowExecution).values(
    executionRow(ids, {
      id: EXEC_ID,
      status: "active",
      currentStepId: "step-topic",
    })
  );
  await handler(
    makeSQSEvent({
      type: "execute",
      executionId: EXEC_ID,
      stepId: "step-topic",
      organizationId: ids.org,
    })
  );
  const [stepExec] = await db
    .select()
    .from(workflowStepExecution)
    .where(eq(workflowStepExecution.executionId, EXEC_ID));
  return stepExec;
}

async function contactTopicRow(contactId: string, topicId: string) {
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

async function seedSubscription(contactId: string, topicId: string) {
  await db.insert(contactTopic).values({
    contactId,
    topicId,
    status: "subscribed",
    subscribedAt: new Date(),
  });
}

function contactsApp() {
  return new Elysia()
    .derive(() => ({
      auth: {
        apiKeyId: `${TEST_PREFIX}-key`,
        organizationId: ids.org,
        userId: ids.user,
        planId: "pro",
        apiKeyScopes: [...FULL_ACCESS_PERMISSIONS],
      },
    }))
    .use(contactsRoutes)
    .use(contactsTopicsRoutes);
}

beforeAll(async () => {
  await seedBaseOrg(TEST_PREFIX);
  await db
    .insert(topic)
    .values([
      topicRow(OWN_TOPIC, ids.org),
      topicRow(OTHER_ORG_TOPIC, ids.otherOrg),
    ])
    .onConflictDoNothing();
});

afterAll(async () => {
  await db.delete(topic).where(inArray(topic.id, [OWN_TOPIC, OTHER_ORG_TOPIC]));
  await cleanupBaseOrg(TEST_PREFIX);
});

describe("workflow topic steps use only the org's own topics", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await clearWorkflowState(ids.org);
    await db
      .delete(contactTopic)
      .where(eq(contactTopic.contactId, ids.contact));
  });

  it("subscribe step on the org's own topic subscribes the contact", async () => {
    const stepExec = await runTopicStep("subscribe_topic", OWN_TOPIC);

    expect(stepExec.status).toBe("completed");
    const row = await contactTopicRow(ids.contact, OWN_TOPIC);
    expect(row?.status).toBe("subscribed");
  });

  it("subscribe step naming another org's topic fails the step and writes no subscription", async () => {
    const stepExec = await runTopicStep("subscribe_topic", OTHER_ORG_TOPIC);

    expect(stepExec.status).toBe("failed");
    expect(await contactTopicRow(ids.contact, OTHER_ORG_TOPIC)).toBeUndefined();
    const [execution] = await db
      .select({ status: workflowExecution.status })
      .from(workflowExecution)
      .where(eq(workflowExecution.id, EXEC_ID));
    expect(execution.status).toBe("failed");
  });

  it("unsubscribe step naming another org's topic leaves that subscription unchanged", async () => {
    await seedSubscription(ids.contact, OTHER_ORG_TOPIC);

    await runTopicStep("unsubscribe_topic", OTHER_ORG_TOPIC);

    const row = await contactTopicRow(ids.contact, OTHER_ORG_TOPIC);
    expect(row?.status).toBe("subscribed");
    expect(row?.unsubscribedAt).toBeNull();
  });

  it("unsubscribe step on the org's own topic unsubscribes the contact", async () => {
    await seedSubscription(ids.contact, OWN_TOPIC);

    const stepExec = await runTopicStep("unsubscribe_topic", OWN_TOPIC);

    expect(stepExec.status).toBe("completed");
    const row = await contactTopicRow(ids.contact, OWN_TOPIC);
    expect(row?.status).toBe("unsubscribed");
  });
});

describe("contact topic reads join only the org's own topics", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    await db
      .delete(contactTopic)
      .where(eq(contactTopic.contactId, ids.contact));
    await seedSubscription(ids.contact, OWN_TOPIC);
    await seedSubscription(ids.contact, OTHER_ORG_TOPIC);
  });

  it("GET /v1/contacts/:id lists only the org's own topics", async () => {
    const [seeded] = await db
      .select({ email: contact.email })
      .from(contact)
      .where(eq(contact.id, ids.contact));
    const res = await contactsApp().handle(
      new Request(
        `http://localhost/v1/contacts/${encodeURIComponent(seeded.email ?? "")}`
      )
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { topics: Array<{ topicId: string }> };
    expect(body.topics.map((t) => t.topicId)).toEqual([OWN_TOPIC]);
  });

  it("PUT /v1/contacts/:id/topics emits topic events only for the org's own topics", async () => {
    const res = await contactsApp().handle(
      new Request(`http://localhost/v1/contacts/${ids.contact}/topics`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ topicIds: [] }),
      })
    );

    expect(res.status).toBe(200);
    const unsubscribedTopicIds = vi
      .mocked(emitTopicUnsubscribed)
      .mock.calls.map(([event]) => event.topicId);
    expect(unsubscribedTopicIds).toEqual([OWN_TOPIC]);
  });
});
