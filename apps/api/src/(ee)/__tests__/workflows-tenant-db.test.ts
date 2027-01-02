/**
 * The workflow routes for an organization that has a tenant (real DB).
 *
 * Every route acts for the organization's own rows: a tenant's workflow or
 * execution answers like one that doesn't exist, a workflow starts only for
 * contacts of its own scope, and a push refuses a slug that a tenant's workflow
 * uses.
 *
 * Mocked: the SQS queue, the EventBridge schedules, activation tracking and the
 * rate limiter. `@wraps/db` is real.
 */

import {
  and,
  contact,
  db,
  eq,
  tenant,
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
  seedBaseOrg,
  workflowRow,
} from "./fixtures/real-db";

const mocks = vi.hoisted(() => ({
  enqueueWorkflowStep: vi.fn(),
  enqueueWorkflowStepBatch: vi.fn(),
  deleteScheduledStep: vi.fn(),
  createNextWorkflowSchedule: vi.fn(),
  deleteWorkflowSchedule: vi.fn(),
  updateWorkflowSchedule: vi.fn(),
}));

vi.mock("../../services/workflow-queue", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  enqueueWorkflowStep: mocks.enqueueWorkflowStep,
  enqueueWorkflowStepBatch: mocks.enqueueWorkflowStepBatch,
  deleteScheduledStep: mocks.deleteScheduledStep,
}));

vi.mock("../services/workflow-scheduler", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createNextWorkflowSchedule: mocks.createNextWorkflowSchedule,
  deleteWorkflowSchedule: mocks.deleteWorkflowSchedule,
  updateWorkflowSchedule: mocks.updateWorkflowSchedule,
}));

vi.mock("../../lib/activation-tracking", () => ({
  trackFirstResourceCreated: vi.fn(),
}));

vi.mock("../../middleware/rate-limit", () => ({
  rateLimitMiddleware: new Elysia(),
}));

const { workflowScheduleRoutes } = await import("../routes/workflow-schedules");
const { workflowsRoutes } = await import("../routes/workflows");
const { workflowsReadRoutes } = await import("../routes/workflows-read");
const { workflowsSyncRoutes } = await import("../routes/workflows-sync");

// Ids are path params, capped at 36 characters.
const PREFIX = `wft-${crypto.randomUUID().slice(0, 8)}`;
const TENANT = `${PREFIX}-tenant`;
const OWN_WORKFLOW = `${PREFIX}-wf-own`;
const TENANT_WORKFLOW = `${PREFIX}-wf-tenant`;
const TENANT_SLUG = `${PREFIX}-taken`;
/** Has the same address as the organization's own contact. */
const TENANT_CONTACT = `${PREFIX}-c-tenant`;
const TENANT_ONLY_CONTACT = `${PREFIX}-c-tenant-only`;
const TENANT_ONLY_EMAIL = `${PREFIX}-tenant-only@example.com`;
const OWN_FAILED = `${PREFIX}-ex-own-failed`;
const TENANT_FAILED = `${PREFIX}-ex-failed`;
const TENANT_ACTIVE = `${PREFIX}-ex-active`;

const STEP = "send-email";
const failedAtStep = {
  status: "failed",
  errorStepId: STEP,
  // Only the step id matters to the retry check.
  definitionSnapshot: {
    steps: [{ id: STEP }],
    transitions: [],
  } as unknown as typeof workflowExecution.$inferInsert.definitionSnapshot,
} as const;

let ids: BaseOrgFixture["ids"];
let sharedEmail: string;

async function call(
  method: "GET" | "POST" | "PUT",
  path: string,
  body?: unknown,
  planId = "pro"
) {
  const response = await new Elysia()
    .derive(() => ({
      auth: {
        apiKeyId: null,
        organizationId: ids.org,
        userId: ids.user,
        planId,
      },
    }))
    .use(workflowsRoutes)
    .use(workflowsSyncRoutes)
    .use(workflowsReadRoutes)
    .use(workflowScheduleRoutes)
    .handle(
      new Request(`http://localhost${path}`, {
        method,
        headers: body ? { "Content-Type": "application/json" } : {},
        body: body ? JSON.stringify(body) : undefined,
      })
    );
  return { status: response.status, body: await response.json() };
}

/** Every workflow and execution of the organization, in every column. */
async function readState() {
  const byId = (a: { id: string }, b: { id: string }) =>
    a.id.localeCompare(b.id);
  const workflows = await db
    .select()
    .from(workflow)
    .where(eq(workflow.organizationId, ids.org));
  const executions = await db
    .select()
    .from(workflowExecution)
    .where(eq(workflowExecution.organizationId, ids.org));
  return {
    workflows: workflows.sort(byId),
    executions: executions.sort(byId),
  };
}

function expectNoJobOrSchedule() {
  const called = Object.entries(mocks)
    .filter(([, mock]) => mock.mock.calls.length > 0)
    .map(([name]) => name);
  expect(called).toEqual([]);
}

beforeAll(async () => {
  ({ ids } = await seedBaseOrg(PREFIX));
  const [own] = await db
    .select({ email: contact.email })
    .from(contact)
    .where(
      and(eq(contact.id, ids.contact), eq(contact.organizationId, ids.org))
    );
  sharedEmail = own?.email ?? "";

  await db
    .insert(tenant)
    .values({ id: TENANT, organizationId: ids.org, name: TENANT });
  const tenantRow = { organizationId: ids.org, tenantId: TENANT };
  await db.insert(contact).values([
    // No `emailHash`: it keeps the row clear of the unique indexes.
    { ...tenantRow, id: TENANT_CONTACT, email: sharedEmail },
    { ...tenantRow, id: TENANT_ONLY_CONTACT, email: TENANT_ONLY_EMAIL },
  ]);
});

beforeEach(async () => {
  vi.clearAllMocks();
  await clearWorkflowState(ids.org, ids.otherOrg);

  const enabled = { status: "enabled", triggerType: "api" } as const;
  await db.insert(workflow).values([
    workflowRow(ids, {
      ...enabled,
      id: OWN_WORKFLOW,
      name: "Own",
      slug: `${PREFIX}-own`,
      pushedFromCli: true,
      failedExecutions: 1,
    }),
    workflowRow(ids, {
      ...enabled,
      id: TENANT_WORKFLOW,
      tenantId: TENANT,
      name: "Tenant's",
      slug: TENANT_SLUG,
      pushedFromCli: true,
      lastEditedFrom: "dashboard",
    }),
  ]);
  await db.insert(workflowExecution).values([
    executionRow(ids, {
      ...failedAtStep,
      id: OWN_FAILED,
      workflowId: OWN_WORKFLOW,
    }),
    executionRow(ids, {
      ...failedAtStep,
      id: TENANT_FAILED,
      workflowId: TENANT_WORKFLOW,
      contactId: TENANT_CONTACT,
    }),
    executionRow(ids, {
      id: TENANT_ACTIVE,
      workflowId: TENANT_WORKFLOW,
      contactId: TENANT_CONTACT,
      status: "active",
      currentStepId: STEP,
    }),
  ]);
});

afterAll(async () => {
  await clearWorkflowState(ids.org, ids.otherOrg);
  await cleanupBaseOrg(PREFIX);
});

describe("triggering the organization's own workflow", () => {
  const single = `/v1/workflows/${OWN_WORKFLOW}/trigger`;
  const batch = `/v1/workflows/${OWN_WORKFLOW}/trigger/batch`;
  const job = () => ({
    type: "trigger",
    workflowId: OWN_WORKFLOW,
    contactId: ids.contact,
    organizationId: ids.org,
    eventData: {},
  });

  it("starts for the own contact when a tenant's contact has the same address", async () => {
    const res = await call("POST", single, { contactEmail: sharedEmail });

    expect(res.body).toMatchObject({ success: true, contactId: ids.contact });
    expect(mocks.enqueueWorkflowStep.mock.calls).toEqual([[job()]]);
  });

  it("starts for the own contact in a batch too", async () => {
    const res = await call("POST", batch, {
      contacts: [{ contactEmail: sharedEmail }],
    });

    expect(res.body).toMatchObject({ success: true, triggered: 1, errors: [] });
    expect(mocks.enqueueWorkflowStepBatch.mock.calls).toEqual([[[job()]]]);
  });

  describe.each([
    { by: "id", target: { contactId: TENANT_CONTACT }, shown: TENANT_CONTACT },
    {
      by: "address",
      target: { contactEmail: TENANT_ONLY_EMAIL },
      shown: TENANT_ONLY_EMAIL,
    },
  ])("with a tenant's contact, by $by", ({ target, shown }) => {
    it("does not find the contact", async () => {
      expect(await call("POST", single, target)).toEqual({
        status: 200,
        body: { success: false, error: "Contact not found" },
      });
      expectNoJobOrSchedule();
    });

    it("does not find the contact in a batch", async () => {
      expect(await call("POST", batch, { contacts: [target] })).toEqual({
        status: 200,
        body: {
          success: false,
          workflowId: OWN_WORKFLOW,
          workflowName: "Own",
          triggered: 0,
          errors: [`Contact not found: ${shown}`],
        },
      });
      expect(mocks.enqueueWorkflowStepBatch.mock.calls).toEqual([[[]]]);
    });
  });
});

describe("a tenant's workflow or execution", () => {
  const cron = { cronExpression: "0 9 * * *" };
  const noWorkflow = "Workflow not found";
  const noExecution = "Execution not found";

  it.each([
    {
      name: "trigger",
      method: "POST",
      path: `/v1/workflows/${TENANT_WORKFLOW}/trigger`,
      send: { contactId: TENANT_CONTACT },
      answer: { status: 200, body: { success: false, error: noWorkflow } },
    },
    {
      name: "batch trigger",
      method: "POST",
      path: `/v1/workflows/${TENANT_WORKFLOW}/trigger/batch`,
      send: { contacts: [{ contactId: TENANT_CONTACT }] },
      answer: { status: 200, body: { success: false, error: noWorkflow } },
    },
    {
      name: "get",
      method: "GET",
      path: `/v1/workflows/${TENANT_WORKFLOW}`,
      answer: { status: 404, body: { error: noWorkflow } },
    },
    {
      name: "list executions",
      method: "GET",
      path: `/v1/workflows/${TENANT_WORKFLOW}/executions`,
      answer: { status: 404, body: { error: noWorkflow } },
    },
    {
      name: "enable the schedule",
      method: "POST",
      path: `/v1/workflow-schedules/${TENANT_WORKFLOW}/enable`,
      send: cron,
      answer: { status: 404, body: { success: false, error: noWorkflow } },
    },
    {
      name: "disable the schedule",
      method: "POST",
      path: `/v1/workflow-schedules/${TENANT_WORKFLOW}/disable`,
      answer: { status: 404, body: { success: false, error: noWorkflow } },
    },
    {
      name: "update the schedule",
      method: "PUT",
      path: `/v1/workflow-schedules/${TENANT_WORKFLOW}`,
      send: cron,
      answer: { status: 404, body: { success: false, error: noWorkflow } },
    },
    {
      name: "retry",
      method: "POST",
      path: `/v1/workflows/executions/${TENANT_FAILED}/retry`,
      answer: { status: 200, body: { success: false, error: noExecution } },
    },
    {
      name: "cancel",
      method: "POST",
      path: `/v1/workflows/executions/${TENANT_ACTIVE}/cancel`,
      answer: { status: 200, body: { success: false, error: noExecution } },
    },
    {
      name: "get an execution",
      method: "GET",
      path: `/v1/workflows/executions/${TENANT_ACTIVE}`,
      answer: { status: 404, body: { error: noExecution } },
    },
  ] as {
    name: string;
    method: "GET" | "POST" | "PUT";
    path: string;
    send?: unknown;
    answer: unknown;
  }[])(
    "$name: is not found and nothing is written",
    async ({ method, path, send, answer }) => {
      const before = await readState();

      expect(await call(method, path, send)).toEqual(answer);

      expect(await readState()).toEqual(before);
      expectNoJobOrSchedule();
    }
  );

  it("is left out of the workflow list", async () => {
    const { body } = await call("GET", "/v1/workflows");
    expect(body.workflows.map((w: { id: string }) => w.id)).toEqual([
      OWN_WORKFLOW,
    ]);
    expect(body.total).toBe(1);
  });
});

describe("pushing from the CLI", () => {
  const pushed = (slug: string, force?: boolean) => ({
    slug,
    name: slug,
    sourceTs: "",
    sourceHash: "h",
    steps: [],
    transitions: [],
    triggerType: "schedule",
    triggerConfig: { schedule: "0 9 * * 1", timezone: "UTC" },
    ...(force === undefined ? {} : { force }),
  });
  const newSlug = `${PREFIX}-new`;

  it.each([
    { route: "/push", force: false },
    { route: "/push", force: true },
    { route: "/push/batch", force: false },
    { route: "/push/batch", force: true },
  ])(
    "$route with force $force refuses a slug a tenant's workflow uses",
    async ({ route, force }) => {
      const before = await readState();
      const taken = pushed(TENANT_SLUG, force);

      const res = await call(
        "POST",
        `/v1/workflows${route}`,
        route === "/push"
          ? taken
          : { workflows: [pushed(newSlug, force), taken] }
      );

      expect(res).toEqual({
        status: 422,
        body: {
          error: "slug_taken",
          message: `A tenant's workflow already uses the slug "${TENANT_SLUG}". Rename this workflow's file and push again.`,
        },
      });
      expect(await readState()).toEqual(before);
      expectNoJobOrSchedule();
    }
  );

  it("creates the organization's own workflow with a free slug", async () => {
    const res = await call("POST", "/v1/workflows/push", pushed(newSlug));

    expect(res.status).toBe(201);
    const { workflows } = await readState();
    expect(workflows.find((w) => w.slug === newSlug)?.tenantId).toBeNull();
    expect(mocks.updateWorkflowSchedule).toHaveBeenCalledTimes(1);
  });

  it("pulls only the organization's own workflows", async () => {
    const { body } = await call("GET", "/v1/workflows/pull");
    expect(body.workflows.map((w: { id: string }) => w.id)).toEqual([
      OWN_WORKFLOW,
    ]);
  });

  it("counts a tenant's workflow in the plan limit", async () => {
    const before = await readState();

    const res = await call(
      "POST",
      "/v1/workflows/push",
      pushed(newSlug),
      "free"
    );

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("workflow_limit");
    expect(await readState()).toEqual(before);
  });
});

describe("retrying an execution", () => {
  it("succeeds once when two retries race", async () => {
    const path = `/v1/workflows/executions/${OWN_FAILED}/retry`;

    const results = await Promise.all([call("POST", path), call("POST", path)]);

    expect(results.filter((r) => r.body.success)).toHaveLength(1);
    expect(results.filter((r) => !r.body.success)).toHaveLength(1);
    expect(mocks.enqueueWorkflowStep).toHaveBeenCalledTimes(1);
    const { workflows, executions } = await readState();
    expect(executions.find((e) => e.id === OWN_FAILED)).toMatchObject({
      status: "active",
      currentStepId: STEP,
      errorStepId: null,
      retryCount: 1,
    });
    expect(workflows.find((w) => w.id === OWN_WORKFLOW)).toMatchObject({
      activeExecutions: 1,
      failedExecutions: 0,
    });
  });

  it("puts the execution back when the retry can't be enqueued", async () => {
    mocks.enqueueWorkflowStep.mockRejectedValueOnce(new Error("queue down"));

    const { body } = await call(
      "POST",
      `/v1/workflows/executions/${OWN_FAILED}/retry`
    );

    expect(body.success).toBe(false);
    expect(mocks.enqueueWorkflowStep).toHaveBeenCalledTimes(1);
    const { workflows, executions } = await readState();
    expect(executions.find((e) => e.id === OWN_FAILED)).toMatchObject({
      status: "failed",
      errorStepId: STEP,
      retryCount: 0,
    });
    expect(workflows.find((w) => w.id === OWN_WORKFLOW)).toMatchObject({
      activeExecutions: 0,
      failedExecutions: 1,
    });
  });
});
