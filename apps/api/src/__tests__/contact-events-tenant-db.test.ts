/**
 * Contact events and SES webhooks for a tenant's contact (real DB)
 *
 * An event about a contact starts, cancels and resumes only workflows of that
 * contact's tenant, and a webhook changes the one contact its message names.
 *
 * The organization and tenant A each have a contact with the same address, a
 * topic, a segment, and one enabled workflow per trigger type. Each also has
 * workflows that name the other's topic and segment, so only the scope keeps
 * those out.
 *
 * Only the SQS queue and the activation tracker are mocked.
 */

import {
  and,
  contact,
  contactEvent,
  db,
  eq,
  hashContactValue,
  messageSend,
  segment,
  subscription,
  type TenantScope,
  tenant,
  topic,
  workflow,
  workflowExecution,
} from "@wraps/db";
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
  clearWorkflowState,
  executionRow,
  messageSendRow,
  seedBaseOrg,
  workflowRow,
} from "../(ee)/__tests__/fixtures/real-db";
import {
  buildBounceEvent,
  buildClickEvent,
  buildComplaintEvent,
  buildDeliveryEvent,
  buildOpenEvent,
  buildRenderingFailureEvent,
  buildSuppressionEvent,
} from "./fixtures/ses-events";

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

vi.mock("../lib/activation-tracking", () => ({
  trackFirstEmailDelivered: vi.fn().mockResolvedValue(undefined),
}));

const { webhooksRoutes } = await import("../routes/webhooks");
const { unsubscribeRoutes } = await import("../routes/unsubscribe");
const { generateUnsubscribeToken } = await import("../lib/unsubscribe-token");
const queue = await import("../services/workflow-queue");
const events = await import("../services/workflow-events");

const PREFIX = `events-tenant-${crypto.randomUUID().slice(0, 8)}`;
const ORG = `${PREFIX}-org`;
const TENANT = `${PREFIX}-tenant-a`;
const SHARED_EMAIL = `${PREFIX}-shared@example.com`;
const A_ONLY_EMAIL = `${PREFIX}-a-only@example.com`;
const A_ONLY_CONTACT = `${PREFIX}-a-only-contact`;
const EVENT = "order.placed";

const TRIGGER_TYPES = [
  "event",
  "contact_created",
  "contact_updated",
  "topic_subscribed",
  "topic_unsubscribed",
  "segment_entry",
  "segment_exit",
] as const;
type TriggerType = (typeof TRIGGER_TYPES)[number];

const side = (label: "own" | "a", tenantId: string | null) => ({
  scope: { organizationId: ORG, tenantId } satisfies TenantScope,
  contactId: `${PREFIX}-${label}-contact`,
  topicId: `${PREFIX}-${label}-topic`,
  segmentId: `${PREFIX}-${label}-segment`,
  /** The workflow that names this side's own topic and segment. */
  workflow: (type: TriggerType) => `${PREFIX}-${label}-${type}`,
  /** The workflow that names the other side's topic or segment. */
  crossed: (type: TriggerType) => `${PREFIX}-${label}-crossed-${type}`,
});
type Side = ReturnType<typeof side>;

const own = side("own", null);
const a = side("a", TENANT);
const SIDES = [
  { name: "the organization's own contact", me: own, other: a },
  { name: "a tenant's contact", me: a, other: own },
];

let fixture: BaseOrgFixture;
let messages = 0;

const inOrg = (table: typeof contact, id: string) =>
  and(eq(table.id, id), eq(table.organizationId, ORG));

function workflowsOf(me: Side, other: Side) {
  const row = (id: string, triggerType: TriggerType, names: Side) =>
    workflowRow(fixture.ids, {
      id,
      tenantId: me.scope.tenantId,
      triggerType,
      triggerConfig: {
        eventName: EVENT,
        topicId: names.topicId,
        segmentId: names.segmentId,
      },
    });
  return [
    ...TRIGGER_TYPES.map((type) => row(me.workflow(type), type, me)),
    ...TRIGGER_TYPES.filter((type) => /^(topic|segment)_/.test(type)).map(
      (type) => row(me.crossed(type), type, other)
    ),
  ];
}

/** Every queued trigger, as `[workflowId, contactId]`. */
const triggered = () =>
  vi
    .mocked(queue.enqueueWorkflowStepBatch)
    .mock.calls.flatMap(([jobs]) => jobs)
    .map((job) => {
      if (job.type !== "trigger") {
        throw new Error(`Unexpected ${job.type} job`);
      }
      return [job.workflowId, job.contactId];
    })
    .sort();

const resumed = () =>
  vi.mocked(queue.enqueueWorkflowStep).mock.calls.map(([job]) => job);

async function readContact(id: string) {
  const [row] = await db
    .select({
      emailStatus: contact.emailStatus,
      opened: contact.emailsOpened,
      clicked: contact.emailsClicked,
    })
    .from(contact)
    .where(inOrg(contact, id));
  return row;
}

const UNTOUCHED = { emailStatus: "active", opened: 0, clicked: 0 };

async function setStatus(id: string, emailStatus: "active" | "soft_bounced") {
  await db.update(contact).set({ emailStatus }).where(inOrg(contact, id));
}

/** The contacts that have a `contact_updated` event row. */
async function contactsWithUpdatedEvent() {
  const rows = await db
    .select({ contactId: contactEvent.contactId })
    .from(contactEvent)
    .where(
      and(
        eq(contactEvent.organizationId, ORG),
        eq(contactEvent.eventName, "contact_updated")
      )
    );
  return rows.map((row) => row.contactId);
}

async function insertExecution(
  id: string,
  workflowId: string,
  contactId: string,
  values: Partial<typeof workflowExecution.$inferInsert> = {}
) {
  await db
    .insert(workflowExecution)
    .values(
      executionRow(fixture.ids, { id, workflowId, contactId, ...values })
    );
}

async function executionStatus(id: string) {
  const [row] = await db
    .select({ status: workflowExecution.status })
    .from(workflowExecution)
    .where(
      and(
        eq(workflowExecution.id, id),
        eq(workflowExecution.organizationId, ORG)
      )
    );
  return row?.status;
}

async function counters(id: string) {
  const [row] = await db
    .select({
      active: workflow.activeExecutions,
      failed: workflow.failedExecutions,
    })
    .from(workflow)
    .where(and(eq(workflow.id, id), eq(workflow.organizationId, ORG)));
  return row;
}

async function setActive(id: string, activeExecutions: number) {
  await db
    .update(workflow)
    .set({ activeExecutions })
    .where(and(eq(workflow.id, id), eq(workflow.organizationId, ORG)));
}

/** A new message id, with a message row when `row` is given. */
async function newMessage(
  row: Partial<typeof messageSend.$inferInsert> | null
): Promise<string> {
  messages += 1;
  const messageId = `${PREFIX}-message-${messages}`;
  if (row) {
    await db
      .insert(messageSend)
      .values(
        messageSendRow(fixture.ids, { id: messageId, messageId, ...row })
      );
  }
  return messageId;
}

async function postEvent(event: Record<string, unknown>) {
  const response = await new Elysia().use(webhooksRoutes).handle(
    new Request(`http://localhost/webhooks/ses/${fixture.accountNumber}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-wraps-api-key": fixture.secret,
      },
      body: JSON.stringify(event),
    })
  );
  expect(response.status).toBe(200);
}

beforeAll(async () => {
  fixture = await seedBaseOrg(PREFIX);
  await db
    .update(subscription)
    .set({ plan: "business" })
    .where(eq(subscription.id, fixture.ids.subscription));
  await db
    .insert(tenant)
    .values({ id: TENANT, organizationId: ORG, name: "a" });
  await db.insert(contact).values([
    {
      ...own.scope,
      id: own.contactId,
      email: SHARED_EMAIL,
      emailHash: hashContactValue(SHARED_EMAIL),
    },
    // No hash: the organization's unique index refuses the same one twice.
    { ...a.scope, id: a.contactId, email: SHARED_EMAIL },
    {
      ...a.scope,
      id: A_ONLY_CONTACT,
      email: A_ONLY_EMAIL,
      emailHash: hashContactValue(A_ONLY_EMAIL),
    },
  ]);
  for (const { scope, topicId, segmentId } of [own, a]) {
    await db
      .insert(topic)
      .values({ ...scope, id: topicId, name: topicId, slug: topicId });
    await db.insert(segment).values({
      ...scope,
      id: segmentId,
      name: segmentId,
      condition: {
        logic: "AND",
        groups: [
          {
            filters: [{ field: "status", operator: "equals", value: "active" }],
          },
        ],
      },
    });
  }
});

beforeEach(async () => {
  vi.clearAllMocks();
  await clearWorkflowState(ORG);
  await db.delete(contactEvent).where(eq(contactEvent.organizationId, ORG));
  await db
    .update(contact)
    .set({
      emailStatus: "active",
      emailSoftBounceCount: 0,
      emailLastSoftBouncedAt: null,
      emailsOpened: 0,
      emailsClicked: 0,
    })
    .where(eq(contact.organizationId, ORG));
  await db
    .insert(workflow)
    .values([...workflowsOf(own, a), ...workflowsOf(a, own)]);
});

afterAll(async () => {
  await cleanupBaseOrg(PREFIX);
});

describe.each(SIDES)("an event about $name", ({ me, other }) => {
  const { scope, contactId, topicId } = me;
  const expectOnly = (type: TriggerType) =>
    expect(triggered()).toEqual([[me.workflow(type), contactId]]);

  it("emitWorkflowEvent", async () => {
    await events.emitWorkflowEvent({ eventName: EVENT, contactId, scope });
    expectOnly("event");
  });

  it("emitContactCreated", async () => {
    await events.emitContactCreated({ contactId, scope });
    expectOnly("contact_created");
  });

  it("emitContactUpdated", async () => {
    await events.emitContactUpdated({ contactId, scope });
    expectOnly("contact_updated");
    expect(await contactsWithUpdatedEvent()).toEqual([contactId]);
  });

  it("emitContactsUpdated drops the contact of another scope", async () => {
    const item = { updatedFields: ["email"], changeSource: "api" as const };
    const result = await events.emitContactsUpdated(scope, [
      { ...item, contactId },
      { ...item, contactId: other.contactId },
    ]);
    expect(result).toEqual({ workflowsTriggered: 1, contactsFound: 1 });
    expectOnly("contact_updated");
    expect(await contactsWithUpdatedEvent()).toEqual([contactId]);
  });

  it("emitTopicSubscribed", async () => {
    await events.emitTopicSubscribed({ contactId, scope, topicId });
    expectOnly("topic_subscribed");
  });

  it("emitTopicUnsubscribed", async () => {
    await events.emitTopicUnsubscribed({ contactId, scope, topicId });
    expectOnly("topic_unsubscribed");
  });

  it("getSegmentMembership", async () => {
    expect(await events.getSegmentMembership({ contactId, scope })).toEqual([
      me.segmentId,
    ]);
  });

  it("checkSegmentEntry", async () => {
    await events.checkSegmentEntry({
      contactId,
      scope,
      previousSegmentIds: [],
    });
    expectOnly("segment_entry");
  });

  it("checkSegmentExit", async () => {
    await db
      .update(contact)
      .set({ emailStatus: "bounced" })
      .where(eq(contact.organizationId, ORG));
    await events.checkSegmentExit({
      contactId,
      scope,
      previousSegmentIds: [own.segmentId, a.segmentId],
    });
    expectOnly("segment_exit");
  });
});

describe("unsubscribing a tenant's contact", () => {
  it("from all email records contact_updated and starts only its workflow", async () => {
    const token = await generateUnsubscribeToken(a.contactId, ORG);
    const response = await new Elysia()
      .use(unsubscribeRoutes)
      .handle(
        new Request(`http://localhost/unsubscribe/${token}`, { method: "POST" })
      );

    expect(response.status).toBe(200);
    expect(await contactsWithUpdatedEvent()).toEqual([a.contactId]);
    expect(triggered()).toEqual([[a.workflow("contact_updated"), a.contactId]]);
  });

  it("from a topic cancels only its executions of the tenant's workflow", async () => {
    // A second workflow of the tenant for the same topic, for the own contact.
    const secondWorkflow = `${PREFIX}-a-second-topic_subscribed`;
    await db.insert(workflow).values(
      workflowRow(fixture.ids, {
        id: secondWorkflow,
        tenantId: TENANT,
        triggerType: "topic_subscribed",
        triggerConfig: { topicId: a.topicId },
      })
    );
    const tenantWorkflow = a.workflow("topic_subscribed");
    const ownWorkflow = own.crossed("topic_subscribed");
    const [cancelled, inOwnWorkflow, ofOwnContact] = [1, 2, 3].map(
      (n) => `${PREFIX}-cancel-${n}`
    ) as [string, string, string];
    await insertExecution(cancelled, tenantWorkflow, a.contactId);
    await insertExecution(inOwnWorkflow, ownWorkflow, a.contactId);
    await insertExecution(ofOwnContact, secondWorkflow, own.contactId);
    for (const id of [tenantWorkflow, ownWorkflow, secondWorkflow]) {
      await setActive(id, 1);
    }

    const cancel = (contactId: string) =>
      events.cancelExecutionsForTopicUnsubscribe({
        contactId,
        scope: a.scope,
        topicId: a.topicId,
      });
    expect(await cancel(a.contactId)).toEqual({ executionsCancelled: 1 });
    // The own contact isn't in the tenant's scope.
    expect(await cancel(own.contactId)).toEqual({ executionsCancelled: 0 });

    expect({
      cancelled: await executionStatus(cancelled),
      inOwnWorkflow: await executionStatus(inOwnWorkflow),
      ofOwnContact: await executionStatus(ofOwnContact),
    }).toEqual({
      cancelled: "cancelled",
      inOwnWorkflow: "active",
      ofOwnContact: "active",
    });
    expect({
      tenantWorkflow: (await counters(tenantWorkflow))?.active,
      ownWorkflow: (await counters(ownWorkflow))?.active,
      secondWorkflow: (await counters(secondWorkflow))?.active,
    }).toEqual({ tenantWorkflow: 0, ownWorkflow: 1, secondWorkflow: 1 });
  });
});

describe("a message row that names a tenant's contact", () => {
  const forTenantContact = () =>
    newMessage({ contactId: a.contactId, recipient: SHARED_EMAIL });

  it.each([
    { name: "hard bounce", build: buildBounceEvent, status: "bounced" },
    { name: "complaint", build: buildComplaintEvent, status: "complained" },
    { name: "suppression", build: buildSuppressionEvent, status: "suppressed" },
  ])(
    "$name changes that contact and starts only its workflow",
    async ({ build, status }) => {
      const messageId = await forTenantContact();
      await postEvent(
        build({ mail: { messageId, destination: [SHARED_EMAIL] } })
      );

      expect(await readContact(a.contactId)).toEqual({
        ...UNTOUCHED,
        emailStatus: status,
      });
      expect(await readContact(own.contactId)).toEqual(UNTOUCHED);
      expect(await contactsWithUpdatedEvent()).toEqual([a.contactId]);
      expect(triggered()).toEqual([
        [a.workflow("contact_updated"), a.contactId],
      ]);
    }
  );

  it.each([
    { branch: "opened", build: buildOpenEvent },
    { branch: "clicked", build: buildClickEvent },
  ])(
    "$branch updates that contact and resumes its waiting execution",
    async ({ branch, build }) => {
      const messageId = await forTenantContact();
      const waiting = {
        status: "waiting",
        waitingForEvent: `email_engagement:${messageId}`,
      } as const;
      const execution = `${messageId}-a`;
      await insertExecution(
        execution,
        a.workflow("event"),
        a.contactId,
        waiting
      );
      await insertExecution(
        `${messageId}-own`,
        own.workflow("event"),
        own.contactId,
        waiting
      );

      await postEvent(
        build({ mail: { messageId, destination: [SHARED_EMAIL] } })
      );

      expect(await readContact(a.contactId)).toEqual({
        ...UNTOUCHED,
        [branch]: 1,
      });
      expect(await readContact(own.contactId)).toEqual(UNTOUCHED);
      expect(resumed()).toEqual([
        {
          type: "resume",
          executionId: execution,
          branch,
          organizationId: ORG,
        },
      ]);
    }
  );
});

describe.each([
  { name: "that has a row", hasRow: true },
  { name: "that has no row", hasRow: false },
])("a message without a contact $name", ({ hasRow }) => {
  const mailTo = async (recipient: string) => ({
    mail: {
      messageId: await newMessage(
        hasRow
          ? { contactId: null, sourceType: "transactional", recipient }
          : null
      ),
      destination: [recipient],
    },
  });

  it("changes the organization's own contact for a shared address", async () => {
    await postEvent(buildBounceEvent(await mailTo(SHARED_EMAIL)));

    expect(await readContact(own.contactId)).toEqual({
      ...UNTOUCHED,
      emailStatus: "bounced",
    });
    expect(await readContact(a.contactId)).toEqual(UNTOUCHED);
    expect(triggered()).toEqual([
      [own.workflow("contact_updated"), own.contactId],
    ]);
  });

  it("clears a soft bounce of the organization's own contact", async () => {
    await setStatus(own.contactId, "soft_bounced");
    await setStatus(a.contactId, "soft_bounced");
    await postEvent(buildDeliveryEvent(await mailTo(SHARED_EMAIL)));

    expect((await readContact(own.contactId))?.emailStatus).toBe("active");
    expect((await readContact(a.contactId))?.emailStatus).toBe("soft_bounced");
  });

  it("changes no contact for an address that only a tenant has", async () => {
    await postEvent(buildBounceEvent(await mailTo(A_ONLY_EMAIL)));
    expect(await readContact(A_ONLY_CONTACT)).toEqual(UNTOUCHED);
    expect(triggered()).toEqual([]);

    await setStatus(A_ONLY_CONTACT, "soft_bounced");
    await postEvent(buildDeliveryEvent(await mailTo(A_ONLY_EMAIL)));
    expect((await readContact(A_ONLY_CONTACT))?.emailStatus).toBe(
      "soft_bounced"
    );
  });
});

describe("a rendering failure whose tag names an execution", () => {
  it.each([
    { of: "a tenant's contact", contactId: a.contactId, fails: "a" },
    { of: "no contact", contactId: null, fails: "own" },
  ])("message of $of", async ({ contactId, fails }) => {
    const names: [string, Side][] = [
      ["own", own],
      ["a", a],
    ];
    for (const [label, { workflow: workflowId, contactId: of }] of names) {
      const id = `${PREFIX}-tagged-${label}`;
      await insertExecution(id, workflowId("event"), of);
      await setActive(workflowId("event"), 1);
      const messageId = await newMessage({ contactId });
      await postEvent(
        buildRenderingFailureEvent({
          mail: { messageId, tags: { executionId: [id] } },
        })
      );

      const failed = label === fails;
      expect(await executionStatus(id)).toBe(failed ? "failed" : "active");
      expect(await counters(workflowId("event"))).toEqual(
        failed ? { active: 0, failed: 1 } : { active: 1, failed: 0 }
      );
    }
  });
});
