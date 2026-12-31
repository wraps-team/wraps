/**
 * The workflow actions, the home page, the automation editor, the workflow AI
 * route and the template test send answer for the organization's own rows (real
 * DB). Rows of a tenant are not in a list or a number, and its ids read as
 * unknown ones.
 */

import {
  auditLog,
  awsAccount,
  batchSend,
  contact,
  contactEvent,
  db,
  hashContactValue,
  member,
  organization,
  organizationExtension,
  segment,
  subscription,
  template,
  tenant,
  topic,
  user,
  type WorkflowStep,
  workflow,
  workflowExecution,
  workflowStepExecution,
} from "@wraps/db";
import { aiUsageLog } from "@wraps/db/schema/usage";
import { eq } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import WorkflowBuilderPage from "@/app/(dashboard)/[orgSlug]/(ee)/automations/[workflowId]/page";
import OrganizationDashboard from "@/app/(dashboard)/[orgSlug]/page";
import { POST as generateWorkflow } from "@/app/api/[orgSlug]/(ee)/workflows/ai/generate/route";
import { POST as sendTest } from "@/app/api/[orgSlug]/emails/templates/[id]/send-test/route";
import { checkWorkflowReadiness } from "../(ee)/workflow-readiness";
import {
  deleteWorkflow,
  disableWorkflow,
  duplicateWorkflow,
  enableWorkflow,
  getWorkflow,
  getWorkflowExecution,
  getWorkflowNodeStats,
  getWorkflowStats,
  listWorkflowExecutions,
  listWorkflows,
  updateWorkflow,
} from "../(ee)/workflows";

const PREFIX = `own-workflows-${crypto.randomUUID().slice(0, 8)}`;
const ORG = `${PREFIX}-org`;
const TENANT = crypto.randomUUID();
const TEMPLATE = `${PREFIX}-template`;
const USER = { id: `${PREFIX}-user`, email: `${PREFIX}@example.com` };

vi.mock("next/headers", () => ({ headers: () => new Headers() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@wraps/auth", () => ({
  auth: {
    api: {
      getSession: vi.fn(async () => ({
        user: USER,
        session: { token: "session-token" },
      })),
    },
  },
}));
vi.mock("@/lib/setup-status", () => ({
  getSetupStatus: async () => ({
    setupStatus: {
      hasAwsAccount: true,
      hasPlatformConnection: true,
      hasVerifiedDomain: true,
      hasSentEmail: true,
      domainCount: 1,
    },
    awsAccount: null,
  }),
}));
vi.mock("@/lib/aws/credential-cache", () => ({
  getOrAssumeRole: vi.fn(async () => ({
    accessKeyId: "test-key",
    secretAccessKey: "test-secret",
    sessionToken: "test-token",
  })),
}));

type OnEnd = (event: {
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    inputTokenDetails: { cacheReadTokens: number };
  };
}) => Promise<void>;

/** What the pages, the model and SES were given. */
const seen = vi.hoisted(() => ({
  home: {} as { recentItems?: { id: string; subtitle: string | null }[] },
  editor: {} as { topics?: unknown; segments?: unknown },
  ai: {} as { instructions?: string; onEnd?: unknown },
  html: [] as string[],
}));
vi.mock("@/app/(dashboard)/[orgSlug]/components/overview-dashboard", () => ({
  OverviewDashboard: (props: typeof seen.home) => {
    seen.home = props;
    return null;
  },
}));
vi.mock("@/components/(ee)/workflow-builder/workflow-builder", () => ({
  WorkflowBuilder: (props: typeof seen.editor) => {
    seen.editor = props;
    return null;
  },
}));
vi.mock("ai", () => ({
  convertToModelMessages: vi.fn(() => [{ role: "user", content: "hi" }]),
  streamText: (options: typeof seen.ai) => {
    seen.ai = options;
    return {
      toUIMessageStreamResponse: () => new Response(null, { status: 200 }),
    };
  },
}));
vi.mock("@ai-sdk/gateway", () => ({
  gateway: vi.fn((id: string) => ({ id })),
}));
vi.mock("@aws-sdk/client-sesv2", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@aws-sdk/client-sesv2")>()),
  SESv2Client: class {
    async send(command: {
      input: { Content: { Simple: { Body: { Html: { Data: string } } } } };
    }) {
      seen.html.push(command.input.Content.Simple.Body.Html.Data);
      return { MessageId: "message-id" };
    }
  },
}));

/** The ids of one owner's rows. */
function idsFor(owner: string) {
  const id = (kind: string) => `${PREFIX}-${owner}-${kind}`;
  return {
    // The actions refuse an id that is not a UUID before they look it up.
    workflow: crypto.randomUUID(),
    contact: id("contact"),
    email: `${id("contact")}@example.com`,
    event: id("event"),
    topic: id("topic"),
    segment: id("segment"),
    broadcast: id("broadcast"),
    finished: id("finished"),
    running: id("running"),
  };
}
type Ids = ReturnType<typeof idsFor>;

const own = idsFor("own");
const theirs = idsFor("tenant");
const UNKNOWN = crypto.randomUUID();

const at = (minute: number) => new Date(Date.UTC(2026, 0, 15, 12, minute));

const STEPS: WorkflowStep[] = [
  {
    id: "trigger",
    type: "trigger",
    name: "Trigger",
    position: { x: 0, y: 0 },
    config: { type: "trigger", triggerType: "schedule" },
  },
  {
    id: "send",
    type: "send_email",
    name: "Send",
    position: { x: 0, y: 100 },
    config: { type: "send_email", templateId: TEMPLATE },
  },
];

async function insertRows(ids: Ids, tenantId: string | null) {
  const owned = { organizationId: ORG, tenantId };
  await db.insert(contact).values({
    ...owned,
    id: ids.contact,
    email: ids.email,
    emailHash: hashContactValue(ids.email),
    phone: ids.contact,
    phoneHash: hashContactValue(ids.contact),
    emailStatus: "active",
  });
  await db
    .insert(topic)
    .values({ ...owned, id: ids.topic, name: ids.topic, slug: ids.topic });
  await db.insert(segment).values({
    ...owned,
    id: ids.segment,
    name: ids.segment,
    memberCount: 1,
    condition: { logic: "AND", groups: [] },
  });
  await db
    .insert(batchSend)
    .values({ ...owned, id: ids.broadcast, name: ids.broadcast });
  await db.insert(workflow).values({
    ...owned,
    id: ids.workflow,
    name: ids.workflow,
    status: "enabled",
    // Enabling, disabling, changing and deleting it would call the schedule API.
    triggerType: "schedule",
    triggerConfig: { schedule: "0 9 * * *" },
    steps: STEPS,
    transitions: [{ id: "next", fromStepId: "trigger", toStepId: "send" }],
  });
  const about = { organizationId: ORG, contactId: ids.contact };
  await db
    .insert(contactEvent)
    .values({ ...about, id: ids.event, eventName: ids.event });
  await db.insert(workflowExecution).values([
    {
      ...about,
      id: ids.finished,
      workflowId: ids.workflow,
      status: "completed",
      startedAt: at(1),
    },
    {
      ...about,
      id: ids.running,
      workflowId: ids.workflow,
      status: "active",
      startedAt: at(2),
    },
  ]);
  await db.insert(workflowStepExecution).values(
    [ids.finished, ids.running].map((executionId) => ({
      executionId,
      stepId: "send",
      stepType: "send_email" as const,
      status: "completed" as const,
      idempotencyKey: `${executionId}-send`,
      startedAt: at(3),
    }))
  );
}

const auditRows = () =>
  db.select().from(auditLog).where(eq(auditLog.organizationId, ORG));

/** Every workflow of the organization, and how many executions there are. */
const workflowRows = async () => ({
  workflows: await db
    .select()
    .from(workflow)
    .where(eq(workflow.organizationId, ORG))
    .orderBy(workflow.id),
  executions: await db.$count(
    workflowExecution,
    eq(workflowExecution.organizationId, ORG)
  ),
});

const fetchMock = vi.fn(async () => Response.json({ success: true }));

/** The answer of an action that has to succeed. */
function ok<T extends { success: boolean }>(
  result: T
): Extract<T, { success: true }> {
  if (!result.success) {
    throw new Error(`The action failed: ${JSON.stringify(result)}`);
  }
  return result as Extract<T, { success: true }>;
}

const post = (body: unknown) =>
  new Request("http://localhost/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  const now = new Date();
  await db.insert(user).values({
    ...USER,
    name: "Own Workflows User",
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  await db
    .insert(organization)
    .values({ id: ORG, name: ORG, slug: ORG, createdAt: now });
  await db
    .insert(organizationExtension)
    .values({ organizationId: ORG, defaultFrom: "hello@example.com" });
  await db.insert(member).values({
    id: `${PREFIX}-member`,
    organizationId: ORG,
    userId: USER.id,
    role: "owner",
    createdAt: now,
  });
  await db.insert(subscription).values({
    id: `${PREFIX}-subscription`,
    plan: "growth",
    referenceId: ORG,
    status: "active",
    createdAt: now,
    updatedAt: now,
  });
  await db
    .insert(tenant)
    .values({ id: TENANT, organizationId: ORG, name: "Tenant" });
  await db.insert(awsAccount).values({
    id: `${PREFIX}-aws`,
    organizationId: ORG,
    name: "AWS",
    accountId: "111122223333",
    region: "us-east-1",
    roleArn: "arn:aws:iam::111122223333:role/own-workflows",
    externalId: `${PREFIX}-aws`,
  });
  await db.insert(template).values({
    id: TEMPLATE,
    organizationId: ORG,
    name: "Template",
    content: {},
    status: "PUBLISHED",
    emailType: "marketing",
    sourceFormat: "react-email",
    compiledHtml:
      '<html><body><a href="{{unsubscribeUrl}}">Unsubscribe</a></body></html>',
  });
});

beforeEach(async () => {
  vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.example.com");
  vi.stubEnv("AI_MODEL", "anthropic/claude-sonnet-4");
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockClear();
  seen.html = [];
  for (const table of [
    auditLog,
    aiUsageLog,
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
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await db.delete(organization).where(eq(organization.id, ORG));
  await db.delete(subscription).where(eq(subscription.referenceId, ORG));
  await db.delete(user).where(eq(user.id, USER.id));
});

/** Runs the AI route, then finishes the stream as the AI SDK would. */
async function askAi(workflowId?: string) {
  const response = await generateWorkflow(
    post({
      messages: [
        { id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] },
      ],
      workflowId,
    }),
    { params: Promise.resolve({ orgSlug: ORG }) }
  );
  expect(response.status).toBe(200);
  await (seen.ai.onEnd as OnEnd)({
    usage: {
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
      inputTokenDetails: { cacheReadTokens: 0 },
    },
  });
}

describe("lists", () => {
  it("of workflows hold own ones, and so does the total", async () => {
    const result = ok(await listWorkflows(ORG));

    expect(result.workflows.map((w) => w.id)).toEqual([own.workflow]);
    expect(result.total).toBe(1);
  });

  it("in the editor hold own topics and segments", async () => {
    renderToStaticMarkup(
      await WorkflowBuilderPage({
        params: Promise.resolve({ orgSlug: ORG, workflowId: own.workflow }),
      })
    );

    expect(seen.editor.topics).toEqual([{ id: own.topic, name: own.topic }]);
    expect(seen.editor.segments).toEqual([
      { id: own.segment, name: own.segment },
    ]);
  });

  it("in the AI's instructions hold own topics and segments", async () => {
    await askAi();

    const { instructions } = seen.ai;
    expect(instructions).toContain(own.topic);
    expect(instructions).toContain(own.segment);
    expect(instructions).not.toContain(theirs.topic);
    expect(instructions).not.toContain(theirs.segment);
  });
});

describe("the home page's recent items", () => {
  const recentIds = async () => {
    renderToStaticMarkup(
      await OrganizationDashboard({ params: Promise.resolve({ orgSlug: ORG }) })
    );
    return seen.home.recentItems?.map((item) => item.id);
  };

  it("are own ones of every kind", async () => {
    expect((await recentIds())?.sort()).toEqual(
      [
        `batch-${own.broadcast}`,
        `event-${own.event}`,
        `workflow-${own.finished}`,
        `workflow-${own.running}`,
      ].sort()
    );
  });

  // Own rows from minute 1 to 5, the tenant's from 11 to 15.
  const rows = [1, 2, 3, 4, 5].flatMap((minute) => [
    { ids: own, tenantId: null, minute },
    { ids: theirs, tenantId: TENANT, minute: minute + 10 },
  ]);
  const idAt = (minute: number) => `${PREFIX}-recent-${minute}`;

  it.each([
    {
      kind: "broadcasts",
      prefix: "batch",
      insert: () =>
        db.insert(batchSend).values(
          rows.map(({ tenantId, minute }) => ({
            id: idAt(minute),
            organizationId: ORG,
            tenantId,
            createdAt: at(minute),
          }))
        ),
    },
    {
      kind: "events",
      prefix: "event",
      insert: () =>
        db.insert(contactEvent).values(
          rows.map(({ ids, minute }) => ({
            id: idAt(minute),
            organizationId: ORG,
            contactId: ids.contact,
            eventName: "signup",
            createdAt: at(minute),
          }))
        ),
    },
    {
      kind: "executions",
      prefix: "workflow",
      insert: () =>
        db.insert(workflowExecution).values(
          rows.map(({ ids, minute }) => ({
            id: idAt(minute),
            organizationId: ORG,
            workflowId: ids.workflow,
            contactId: ids.contact,
            status: "completed" as const,
            createdAt: at(minute),
          }))
        ),
    },
  ])(
    "are the five own $kind when the tenant has newer ones",
    async ({ prefix, insert }) => {
      for (const table of [batchSend, contactEvent, workflowExecution]) {
        await db.delete(table).where(eq(table.organizationId, ORG));
      }
      await insert();

      expect(await recentIds()).toEqual(
        [5, 4, 3, 2, 1].map((minute) => `${prefix}-${idAt(minute)}`)
      );
    }
  );
});

describe("a tenant's workflow", () => {
  it.each([
    ["getWorkflow", () => getWorkflow(theirs.workflow, ORG)],
    [
      "updateWorkflow",
      () =>
        updateWorkflow(theirs.workflow, ORG, {
          name: "After",
          triggerConfig: { schedule: "0 10 * * *" },
        }),
    ],
    ["deleteWorkflow", () => deleteWorkflow(theirs.workflow, ORG)],
    ["enableWorkflow", () => enableWorkflow(theirs.workflow, ORG)],
    ["disableWorkflow", () => disableWorkflow(theirs.workflow, ORG)],
    ["duplicateWorkflow", () => duplicateWorkflow(theirs.workflow, ORG)],
    ["getWorkflowStats", () => getWorkflowStats(theirs.workflow, ORG)],
    ["getWorkflowNodeStats", () => getWorkflowNodeStats(theirs.workflow, ORG)],
  ])(
    "is not found by %s, which writes nothing",
    async (_name, act: () => Promise<unknown>) => {
      const before = await workflowRows();

      expect(await act()).toEqual({
        success: false,
        error: "Workflow not found",
      });

      expect(await workflowRows()).toEqual(before);
      expect(await auditRows()).toEqual([]);
      expect(fetchMock).not.toHaveBeenCalled();
    }
  );

  it("has the readiness of an unknown one", async () => {
    const readiness = (id: string) =>
      checkWorkflowReadiness(id, ORG, { templateIds: [], conditionFields: [] });

    expect(ok(await readiness(own.workflow)).checks).not.toEqual([]);
    expect(await readiness(theirs.workflow)).toEqual(await readiness(UNKNOWN));
  });

  it("is not in the log of an AI request", async () => {
    await askAi(theirs.workflow);
    await askAi(own.workflow);

    const rows = await db
      .select({ workflowId: aiUsageLog.templateId })
      .from(aiUsageLog)
      .where(eq(aiUsageLog.organizationId, ORG));
    expect(rows.map((row) => row.workflowId).sort()).toEqual([
      own.workflow,
      null,
    ]);
  });
});

describe("executions", () => {
  it("lists own ones, the last started first, and opens one with its steps", async () => {
    const list = ok(await listWorkflowExecutions(own.workflow, ORG));
    expect(list.total).toBe(2);
    expect(list.executions.map((e) => [e.id, e.contact?.email])).toEqual([
      [own.running, own.email],
      [own.finished, own.email],
    ]);

    const { execution } = ok(await getWorkflowExecution(own.finished, ORG));
    expect(execution).toMatchObject({
      id: own.finished,
      contact: { id: own.contact, email: own.email },
      workflow: { name: own.workflow },
      stepExecutions: [{ stepId: "send", status: "completed" }],
    });
  });

  it("counts own steps", async () => {
    const { stats } = ok(await getWorkflowNodeStats(own.workflow, ORG));

    expect(stats.send).toMatchObject({ totalCount: 2, completedCount: 2 });
  });

  it("lists none for a tenant's workflow", async () => {
    expect(await listWorkflowExecutions(theirs.workflow, ORG)).toEqual({
      success: true,
      executions: [],
      total: 0,
      page: 1,
      pageSize: 50,
    });
  });

  it("does not find a tenant's one", async () => {
    expect(await getWorkflowExecution(theirs.finished, ORG)).toEqual({
      success: false,
      error: "Execution not found",
    });
  });
});

describe("a template test send", () => {
  const sendTo = async (email: string) => {
    const response = await sendTest(
      post({ recipients: [email], subject: "Test" }),
      { params: Promise.resolve({ orgSlug: ORG, id: TEMPLATE }) }
    );
    expect(response.status).toBe(200);
    return seen.html.at(-1);
  };

  it("has an unsubscribe link for an own contact, and none for a tenant's", async () => {
    expect(await sendTo(own.email)).toMatch(
      /href="https?:[^"]+\/unsubscribe\//
    );
    expect(await sendTo(theirs.email)).toContain('href=""');
  });
});
