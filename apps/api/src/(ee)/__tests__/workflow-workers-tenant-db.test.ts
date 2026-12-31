/**
 * The workflow workers and tenants (real DB)
 *
 * A workflow runs only for contacts of its own tenant, and a workflow of a
 * tenant doesn't run. Tenant A has a contact with the same address and phone as
 * the organization's own contact, so only the tenant tells the two apart.
 *
 * Mocked: SES, SMS, credentials, the queue and the scheduler. `@wraps/db` is
 * never mocked.
 */

import {
  and,
  contact,
  contactTopic,
  db,
  eq,
  messageSend,
  segment,
  template,
  tenant,
  topic,
  type WorkflowStep,
  type WorkflowStepConfig,
  workflow,
  workflowExecution,
} from "@wraps/db";
import type { SQSEvent } from "aws-lambda";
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

const mocks = vi.hoisted(() => ({
  sesSend: vi.fn(),
  smsSend: vi.fn(),
  enqueue: vi.fn(),
  enqueueBatch: vi.fn(),
  createNextSchedule: vi.fn(),
}));

vi.mock("@aws-sdk/client-sesv2", () => ({
  SESv2Client: class {
    send = mocks.sesSend;
  },
  SendEmailCommand: class {},
}));
vi.mock("@aws-sdk/client-pinpoint-sms-voice-v2", () => ({
  PinpointSMSVoiceV2Client: class {
    send = mocks.smsSend;
  },
  SendTextMessageCommand: class {},
}));
vi.mock("@wraps/email", async () => ({
  ...(await vi.importActual<typeof import("@wraps/email")>("@wraps/email")),
  upsertSESTemplate: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../services/credentials", () => ({
  getCredentials: vi.fn().mockResolvedValue({
    accessKeyId: "AKIA-TEST",
    secretAccessKey: "secret-test",
    sessionToken: "session-test",
  }),
}));
vi.mock("../../lib/activation-tracking", () => ({
  trackFirstEmailSent: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../services/workflow-queue", () => ({
  enqueueWorkflowStep: mocks.enqueue,
  enqueueWorkflowStepBatch: mocks.enqueueBatch,
  scheduleWaitTimeout: vi.fn(),
  scheduleWorkflowStep: vi.fn(),
  deleteScheduledStep: vi.fn(),
}));
vi.mock("../services/workflow-scheduler", () => ({
  createNextWorkflowSchedule: mocks.createNextSchedule,
}));

process.env.API_BASE_URL = "https://api.test.local";
process.env.APP_BASE_URL = "https://app.test.local";

const {
  handler: processor,
  handleSendEmail,
  handleSendSms,
  handleSubscribeTopic,
  handleUnsubscribeTopic,
} = await import("../workers/workflow-processor");
const { handler: deadLetterConsumer } = await import(
  "../workers/workflow-dlq-consumer"
);
const { log } = await import("../../lib/logger");

const PREFIX = "wf-workers-tenant-db";
const ids = baseOrgIds(PREFIX);
const TENANT_A = `${ids.org}-tenant-a`;
const OWN_CONTACT = ids.contact;
const A_CONTACT = `${ids.org}-contact-a`;
const OWN_TOPIC = `${ids.org}-topic-own`;
const A_TOPIC = `${ids.org}-topic-a`;
const OWN_SEGMENT = `${ids.org}-segment-own`;
const TEMPLATE_ID = `${ids.org}-tmpl`;
const WF_ID = `${ids.org}-wf`;
const EXEC_ID = `${ids.org}-exec`;
const EMAIL = `${PREFIX}-c1@example.com`;
const PHONE = "+15555550123";
const EMAIL_STEP = "step-email";
const TENANT_ERROR = "Workflows of a tenant can't run yet";

const emailConfig = {
  type: "send_email",
  templateId: TEMPLATE_ID,
} as Extract<WorkflowStepConfig, { type: "send_email" }>;
const smsConfig = {
  type: "send_sms",
  body: "Hello",
} as Extract<WorkflowStepConfig, { type: "send_sms" }>;

const step = (id: string, config: WorkflowStepConfig): WorkflowStep => ({
  id,
  type: config.type,
  name: id,
  position: { x: 0, y: 0 },
  config,
});

/** An enabled workflow that sends an email right after its trigger. */
const insertWorkflow = (
  overrides: Partial<typeof workflow.$inferInsert> = {}
) =>
  db.insert(workflow).values(
    workflowRow(ids, {
      id: WF_ID,
      awsAccountId: ids.awsAccount,
      defaultFrom: "noreply@example.com",
      steps: [
        step("trigger-1", {
          type: "trigger",
          triggerType: "event",
        } as WorkflowStepConfig),
        step(EMAIL_STEP, emailConfig),
      ],
      transitions: [
        { id: "t1", fromStepId: "trigger-1", toStepId: EMAIL_STEP },
      ],
      ...overrides,
    })
  );

const scheduled = (config: Record<string, unknown> = {}) =>
  ({
    triggerType: "schedule",
    triggerConfig: { schedule: "0 9 * * 1", timezone: "UTC", ...config },
  }) as Partial<typeof workflow.$inferInsert>;

const insertExecution = async (
  overrides: Partial<typeof workflowExecution.$inferInsert> = {}
) => {
  const [row] = await db
    .insert(workflowExecution)
    .values(
      executionRow(ids, {
        id: EXEC_ID,
        workflowId: WF_ID,
        currentStepId: EMAIL_STEP,
        ...overrides,
      })
    )
    .returning();
  if (!row) throw new Error("execution not inserted");
  return row;
};

async function readContact(id: string) {
  const [row] = await db
    .select()
    .from(contact)
    .where(and(eq(contact.id, id), eq(contact.organizationId, ids.org)));
  if (!row) throw new Error(`contact ${id} not seeded`);
  return row;
}

/** Everything a job could change: the workflow, its executions and its sends. */
async function readState() {
  const [wf] = await db
    .select()
    .from(workflow)
    .where(and(eq(workflow.id, WF_ID), eq(workflow.organizationId, ids.org)));
  return {
    workflow: wf,
    executions: await db
      .select()
      .from(workflowExecution)
      .where(eq(workflowExecution.organizationId, ids.org)),
    sends: await db
      .select()
      .from(messageSend)
      .where(eq(messageSend.organizationId, ids.org)),
  };
}

const sqsEvent = (job: Record<string, unknown>) =>
  ({
    Records: [
      {
        messageId: "msg-1",
        body: JSON.stringify(job),
        attributes: { ApproximateReceiveCount: "1" },
      },
    ],
  }) as SQSEvent;

/** Runs one job. An error outside a step handler shows only in this list; an error inside one fails the execution. */
async function run(job: Record<string, unknown>) {
  const { batchItemFailures } = await processor(
    sqsEvent({ organizationId: ids.org, ...job })
  );
  expect(batchItemFailures).toEqual([]);
}

function expectNothingQueuedOrSent() {
  expect(mocks.enqueue).not.toHaveBeenCalled();
  expect(mocks.enqueueBatch).not.toHaveBeenCalled();
  expect(mocks.createNextSchedule).not.toHaveBeenCalled();
  expect(mocks.sesSend).not.toHaveBeenCalled();
  expect(mocks.smsSend).not.toHaveBeenCalled();
}

describe("Workflow workers and tenants (real DB)", () => {
  const warn = vi.spyOn(log, "warn");

  beforeAll(async () => {
    await seedBaseOrg(PREFIX);
    await db.insert(tenant).values({
      id: TENANT_A,
      organizationId: ids.org,
      name: "A",
    });
    await db
      .update(contact)
      .set({ phone: PHONE })
      .where(
        and(eq(contact.id, OWN_CONTACT), eq(contact.organizationId, ids.org))
      );
    // No `emailHash`: it keeps the row clear of the unique indexes.
    await db.insert(contact).values({
      id: A_CONTACT,
      organizationId: ids.org,
      tenantId: TENANT_A,
      email: EMAIL,
      emailStatus: "active",
      phone: PHONE,
    });
    await db.insert(topic).values([
      { id: OWN_TOPIC, organizationId: ids.org, name: "Own", slug: "own" },
      {
        id: A_TOPIC,
        organizationId: ids.org,
        tenantId: TENANT_A,
        name: "A",
        slug: "a",
      },
    ]);
    await db.insert(segment).values({
      id: OWN_SEGMENT,
      organizationId: ids.org,
      name: "Everyone",
      condition: {
        logic: "AND",
        groups: [
          { filters: [{ field: "email", operator: "exists", value: null }] },
        ],
      },
    });
    await db.insert(template).values({
      id: TEMPLATE_ID,
      organizationId: ids.org,
      name: "Test Template",
      subject: "Hello",
      emailType: "marketing",
      channel: "email",
      content: {},
      compiledHtml: "<h1>Hi</h1>",
    } as typeof template.$inferInsert);
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.sesSend.mockResolvedValue({ MessageId: "ses-1" });
    mocks.smsSend.mockResolvedValue({ MessageId: "sms-1" });
    await clearWorkflowState(ids.org);
    await db
      .delete(contactTopic)
      .where(eq(contactTopic.contactId, OWN_CONTACT));
  });

  afterAll(async () => {
    await cleanupBaseOrg(PREFIX);
  });

  describe("trigger job", () => {
    const trigger = (contactId: string) =>
      run({ type: "trigger", workflowId: WF_ID, contactId });

    it("starts nothing for a tenant's contact, and starts one for the own contact", async () => {
      await insertWorkflow();
      const before = await readState();

      await trigger(A_CONTACT);

      expect(await readState()).toEqual(before);
      expectNothingQueuedOrSent();
      expect(warn).toHaveBeenCalledWith("Workflow skip: contact not found", {
        contactId: A_CONTACT,
        workflowId: WF_ID,
      });

      await trigger(OWN_CONTACT);

      const after = await readState();
      expect(after.executions).toEqual([
        expect.objectContaining({ contactId: OWN_CONTACT, status: "active" }),
      ]);
      expect(after.workflow).toMatchObject({
        totalExecutions: 1,
        activeExecutions: 1,
      });
      expect(mocks.enqueue).toHaveBeenCalledExactlyOnceWith({
        type: "execute",
        executionId: after.executions[0]?.id,
        stepId: EMAIL_STEP,
        organizationId: ids.org,
      });
    });

    it("starts nothing for a contact that doesn't exist, and doesn't fail", async () => {
      await insertWorkflow();
      const before = await readState();

      await trigger("no-such-contact");

      expect(await readState()).toEqual(before);
      expectNothingQueuedOrSent();
      expect(warn).toHaveBeenCalledWith("Workflow skip: contact not found", {
        contactId: "no-such-contact",
        workflowId: WF_ID,
      });
    });
  });

  it("fails an execution of an own workflow with a tenant's contact at its next step", async () => {
    await insertWorkflow({ activeExecutions: 1 });
    await insertExecution({ contactId: A_CONTACT });

    await run({ type: "execute", executionId: EXEC_ID, stepId: EMAIL_STEP });

    const { executions, sends } = await readState();
    expect(executions).toEqual([
      expect.objectContaining({ status: "failed", error: "Contact not found" }),
    ]);
    expect(sends).toEqual([]);
    expectNothingQueuedOrSent();
  });

  describe("send step with an own workflow", () => {
    it.each([
      {
        name: "handleSendEmail",
        send: mocks.sesSend,
        call: async (contactId: string) =>
          handleSendEmail(
            emailConfig,
            await insertExecution({ contactId }),
            await readContact(contactId),
            ids.org,
            EMAIL_STEP
          ),
      },
      {
        name: "handleSendSms",
        send: mocks.smsSend,
        call: async (contactId: string) =>
          handleSendSms(
            smsConfig,
            await insertExecution({ contactId }),
            await readContact(contactId),
            ids.org
          ),
      },
    ])(
      "$name skips a tenant's contact, and sends to the own contact",
      async ({ send, call }) => {
        await insertWorkflow();

        expect(await call(A_CONTACT)).toMatchObject({
          action: "next",
          data: { skipped: true, reason: "no_aws_account" },
        });
        expect((await readState()).sends).toEqual([]);
        expect(send).not.toHaveBeenCalled();

        await db
          .delete(workflowExecution)
          .where(eq(workflowExecution.organizationId, ids.org));
        await call(OWN_CONTACT);

        expect((await readState()).sends).toEqual([
          expect.objectContaining({ contactId: OWN_CONTACT, status: "sent" }),
        ]);
        expect(send).toHaveBeenCalledTimes(1);
      }
    );
  });

  it.each([
    { name: "everyone", config: {} },
    { name: "an own segment", config: { segmentId: OWN_SEGMENT } },
  ])(
    "a scheduled run for $name queues own contacts only",
    async ({ config }) => {
      await insertWorkflow(scheduled(config));

      await run({ type: "schedule-trigger", workflowId: WF_ID });

      expect(mocks.enqueueBatch).toHaveBeenCalledExactlyOnceWith([
        expect.objectContaining({ type: "trigger", contactId: OWN_CONTACT }),
      ]);
      expect(mocks.createNextSchedule).toHaveBeenCalledTimes(1);
    }
  );

  describe("workflow of a tenant, with that tenant's contact", () => {
    it("a trigger job starts nothing", async () => {
      await insertWorkflow({ tenantId: TENANT_A });
      const before = await readState();

      await run({
        type: "trigger",
        workflowId: WF_ID,
        contactId: A_CONTACT,
      });

      expect(await readState()).toEqual(before);
      expectNothingQueuedOrSent();
      expect(warn).toHaveBeenCalledWith("Workflow of a tenant can't run yet", {
        workflowId: WF_ID,
      });
    });

    it.each([
      {
        type: "execute",
        status: "active" as const,
        job: { stepId: EMAIL_STEP },
      },
      {
        type: "resume",
        status: "waiting" as const,
        job: { branch: "timeout" },
      },
    ])(
      "a job of type $type fails the execution",
      async ({ type, status, job }) => {
        await insertWorkflow({ tenantId: TENANT_A, activeExecutions: 1 });
        await insertExecution({ contactId: A_CONTACT, status });

        await run({ type, executionId: EXEC_ID, ...job });

        const after = await readState();
        expect(after.executions).toEqual([
          expect.objectContaining({
            status: "failed",
            error: TENANT_ERROR,
            errorStepId: EMAIL_STEP,
          }),
        ]);
        expect(after.workflow).toMatchObject({
          activeExecutions: 0,
          failedExecutions: 1,
        });
        expect(after.sends).toEqual([]);
        expectNothingQueuedOrSent();
      }
    );

    it("a schedule-trigger job queues nothing and ends the chain", async () => {
      await insertWorkflow({ tenantId: TENANT_A, ...scheduled() });
      const before = await readState();

      await run({ type: "schedule-trigger", workflowId: WF_ID });

      expect(await readState()).toEqual(before);
      expectNothingQueuedOrSent();
    });

    it("the dead-letter consumer doesn't repair its chain, and repairs an own one", async () => {
      const event = sqsEvent({
        type: "schedule-trigger",
        workflowId: WF_ID,
        organizationId: ids.org,
      });
      const consume = () =>
        deadLetterConsumer(event, {} as never, () => undefined);
      await insertWorkflow({ tenantId: TENANT_A, ...scheduled() });

      await consume();
      expectNothingQueuedOrSent();

      await clearWorkflowState(ids.org);
      await insertWorkflow(scheduled());
      await consume();
      expect(mocks.createNextSchedule).toHaveBeenCalledTimes(1);
    });
  });

  describe("topic step for the own contact", () => {
    const readLinks = () =>
      db
        .select()
        .from(contactTopic)
        .where(eq(contactTopic.contactId, OWN_CONTACT));

    it("doesn't subscribe it to a tenant's topic", async () => {
      const own = await readContact(OWN_CONTACT);
      const subscribe = (topicId: string) =>
        handleSubscribeTopic(
          { type: "subscribe_topic", topicId, channel: "email" },
          own,
          ids.org
        );

      await expect(subscribe(A_TOPIC)).rejects.toThrow(
        `Topic ${A_TOPIC} not found`
      );
      expect(await readLinks()).toEqual([]);

      await subscribe(OWN_TOPIC);
      expect(await readLinks()).toEqual([
        expect.objectContaining({ topicId: OWN_TOPIC, status: "subscribed" }),
      ]);
    });

    it("doesn't change its link to a tenant's topic when it unsubscribes", async () => {
      const own = await readContact(OWN_CONTACT);
      const unsubscribe = (topicId: string) =>
        handleUnsubscribeTopic(
          { type: "unsubscribe_topic", topicId, channel: "email" },
          own,
          ids.org
        );
      await db.insert(contactTopic).values([
        { contactId: OWN_CONTACT, topicId: A_TOPIC, status: "subscribed" },
        { contactId: OWN_CONTACT, topicId: OWN_TOPIC, status: "subscribed" },
      ]);

      await unsubscribe(A_TOPIC);
      expect((await readLinks()).map((link) => link.status)).toEqual([
        "subscribed",
        "subscribed",
      ]);

      await unsubscribe(OWN_TOPIC);
      const links = await readLinks();
      expect(
        Object.fromEntries(links.map((link) => [link.topicId, link.status]))
      ).toEqual({ [A_TOPIC]: "subscribed", [OWN_TOPIC]: "unsubscribed" });
    });
  });

  it.each([
    { type: "execute", status: "active" as const, job: { stepId: EMAIL_STEP } },
    { type: "resume", status: "waiting" as const, job: { branch: "timeout" } },
  ])(
    "a job of type $type with another organization changes nothing",
    async ({ type, status, job }) => {
      await insertWorkflow({ activeExecutions: 1 });
      await insertExecution({ status });
      const before = await readState();

      await run({
        type,
        executionId: EXEC_ID,
        ...job,
        organizationId: ids.otherOrg,
      });

      expect(await readState()).toEqual(before);
      expectNothingQueuedOrSent();

      await run({ type, executionId: EXEC_ID, ...job });
      expect((await readState()).executions).toEqual([
        expect.objectContaining({ status: "completed" }),
      ]);
    }
  );
});
