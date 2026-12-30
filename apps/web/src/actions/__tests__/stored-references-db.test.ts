/**
 * Every id of a template, AWS account, topic, segment or brand kit that a
 * dashboard request stores must belong to the organization. Runs against the
 * real test database with two organizations that own one row of each kind.
 */

import type { TriggerConfig, WorkflowStep } from "@wraps/db";
import {
  aiConversation,
  auditLog,
  awsAccount,
  brandKit,
  db,
  member,
  organization,
  organizationExtension,
  segment,
  subscription,
  template,
  topic,
  user,
  workflow,
} from "@wraps/db";
import { aiUsageLog } from "@wraps/db/schema/usage";
import { and, eq, inArray } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const suffix = crypto.randomUUID().slice(0, 8);
const USER_ID = `stored-refs-user-${suffix}`;
const USER_EMAIL = `stored-refs-${suffix}@example.com`;

vi.mock("next/headers", () => ({ headers: () => new Headers() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@wraps/auth", () => ({
  auth: {
    api: {
      getSession: vi.fn(async () => ({
        user: { id: USER_ID, email: USER_EMAIL, name: "Stored Refs" },
        session: { id: `stored-refs-session-${suffix}`, userId: USER_ID },
      })),
    },
  },
}));
vi.mock("@/lib/activation-tracking", () => ({
  trackWorkflowCreated: vi.fn(async () => {}),
}));

type OnEnd = (event: {
  text: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    inputTokenDetails: { cacheReadTokens: number };
  };
}) => Promise<void>;

const streamed = vi.hoisted(() => ({ onEnd: undefined as unknown }));
vi.mock("ai", () => ({
  convertToModelMessages: vi.fn(() => [{ role: "user", content: "hi" }]),
  streamText: (options: { onEnd: unknown }) => {
    streamed.onEnd = options.onEnd;
    return {
      toUIMessageStreamResponse: () => new Response(null, { status: 200 }),
    };
  },
}));
vi.mock("@ai-sdk/gateway", () => ({
  gateway: vi.fn((id: string) => ({ id })),
}));

import { createWorkflow, updateWorkflow } from "../(ee)/workflows";
import { updateSenderDefaultsAction } from "../organizations";

function orgFixture(name: "own" | "other") {
  const id = (kind: string) => `stored-refs-${name}-${kind}-${suffix}`;
  return {
    org: id("org"),
    template: id("template"),
    awsAccount: id("aws"),
    topic: id("topic"),
    segment: id("segment"),
    brandKit: id("kit"),
    workflow: id("workflow"),
  };
}

const own = orgFixture("own");
const other = orgFixture("other");
const DELETED_TEMPLATE = `stored-refs-deleted-${suffix}`;

const position = { x: 0, y: 0 };
const step = (
  config: WorkflowStep["config"],
  extra: Partial<WorkflowStep> = {}
): WorkflowStep => ({
  id: `step-${config.type}`,
  type: config.type,
  name: config.type,
  position,
  config,
  ...extra,
});
const trigger = (config: TriggerConfig = {}) =>
  step({ type: "trigger", triggerType: "event", ...config });

beforeAll(async () => {
  await db.insert(user).values({
    id: USER_ID,
    email: USER_EMAIL,
    name: "Stored Refs",
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  for (const ids of [own, other]) {
    await db.insert(organization).values({
      id: ids.org,
      name: ids.org,
      slug: ids.org,
      createdAt: new Date(),
    });
    await db.insert(organizationExtension).values({ organizationId: ids.org });
    await db.insert(awsAccount).values({
      id: ids.awsAccount,
      organizationId: ids.org,
      name: ids.awsAccount,
      accountId: "111122223333",
      region: "us-east-1",
      roleArn: "arn:aws:iam::111122223333:role/stored-refs",
      externalId: ids.awsAccount,
    });
    await db.insert(template).values({
      id: ids.template,
      organizationId: ids.org,
      name: ids.template,
      content: {},
    });
    await db.insert(topic).values({
      id: ids.topic,
      organizationId: ids.org,
      name: ids.topic,
      slug: ids.topic,
    });
    await db.insert(segment).values({
      id: ids.segment,
      organizationId: ids.org,
      name: ids.segment,
      condition: { logic: "AND", groups: [] },
    });
    await db.insert(brandKit).values({
      id: ids.brandKit,
      organizationId: ids.org,
      name: ids.brandKit,
    });
  }
  await db.insert(member).values({
    id: `stored-refs-member-${suffix}`,
    organizationId: own.org,
    userId: USER_ID,
    role: "owner",
    createdAt: new Date(),
  });
  await db.insert(subscription).values({
    id: `stored-refs-subscription-${suffix}`,
    plan: "scale",
    referenceId: own.org,
    status: "active",
    createdAt: new Date(),
    updatedAt: new Date(),
  });
});

afterAll(async () => {
  const orgs = [own.org, other.org];
  await db.delete(subscription).where(eq(subscription.referenceId, own.org));
  await db.delete(auditLog).where(inArray(auditLog.organizationId, orgs));
  await db.delete(workflow).where(inArray(workflow.organizationId, orgs));
  await db.delete(organization).where(inArray(organization.id, orgs));
  await db.delete(user).where(eq(user.id, USER_ID));
});

const auditRows = (action: string) =>
  db
    .select({ id: auditLog.id })
    .from(auditLog)
    .where(
      and(eq(auditLog.organizationId, own.org), eq(auditLog.action, action))
    );

describe("createWorkflow", () => {
  const created = (name: string) =>
    db.query.workflow.findFirst({
      where: and(eq(workflow.organizationId, own.org), eq(workflow.name, name)),
    });

  it.each([
    ["awsAccountId", other.awsAccount, "AWS account not found"],
    ["topicId", other.topic, "Topic not found"],
  ])("refuses another organization's %s", async (field, id, error) => {
    const name = `refused ${field}`;
    const before = await auditRows("workflow.created");

    const result = await createWorkflow(own.org, { name, [field]: id });

    expect(result).toEqual({ success: false, error });
    expect(await created(name)).toBeUndefined();
    expect(await auditRows("workflow.created")).toEqual(before);
  });

  it("stores the organization's own ids", async () => {
    const result = await createWorkflow(own.org, {
      name: "own ids",
      awsAccountId: own.awsAccount,
      topicId: own.topic,
    });

    expect(result.success).toBe(true);
    expect(await created("own ids")).toMatchObject({
      awsAccountId: own.awsAccount,
      topicId: own.topic,
    });
  });

  it("reads an empty string as no id", async () => {
    const result = await createWorkflow(own.org, {
      name: "empty ids",
      awsAccountId: "",
      topicId: "",
    });

    expect(result.success).toBe(true);
    expect(await created("empty ids")).toMatchObject({
      awsAccountId: null,
      topicId: null,
    });
  });
});

describe("updateWorkflow", () => {
  type Update = Parameters<typeof updateWorkflow>[2];
  type Ids = typeof own;

  // One row per place a workflow holds a reference.
  const FIELDS: [string, (ids: Ids) => Update, string][] = [
    [
      "awsAccountId",
      (ids) => ({ awsAccountId: ids.awsAccount }),
      "AWS account not found",
    ],
    ["topicId", (ids) => ({ topicId: ids.topic }), "Topic not found"],
    [
      "triggerConfig.segmentId",
      (ids) => ({ triggerConfig: { segmentId: ids.segment } }),
      "Segment not found",
    ],
    [
      "triggerConfig.topicId",
      (ids) => ({ triggerConfig: { topicId: ids.topic } }),
      "Topic not found",
    ],
    [
      "the trigger step's segmentId",
      (ids) => ({ steps: [trigger({ segmentId: ids.segment })] }),
      "Segment not found",
    ],
    [
      "the trigger step's topicId",
      (ids) => ({ steps: [trigger({ topicId: ids.topic })] }),
      "Topic not found",
    ],
    [
      "send_email templateId",
      (ids) => ({
        steps: [
          trigger(),
          step({ type: "send_email", templateId: ids.template }),
        ],
      }),
      "Template not found",
    ],
    [
      "send_sms templateId",
      (ids) => ({
        steps: [
          trigger(),
          step({ type: "send_sms", templateId: ids.template }),
        ],
      }),
      "Template not found",
    ],
    [
      "subscribe_topic topicId",
      (ids) => ({
        steps: [
          trigger(),
          step({
            type: "subscribe_topic",
            topicId: ids.topic,
            channel: "email",
          }),
        ],
      }),
      "Topic not found",
    ],
    [
      "unsubscribe_topic topicId",
      (ids) => ({
        steps: [
          trigger(),
          step({
            type: "unsubscribe_topic",
            topicId: ids.topic,
            channel: "email",
          }),
        ],
      }),
      "Topic not found",
    ],
    [
      "cascadeChannels templateId",
      (ids) => ({
        steps: [
          trigger(),
          step(
            { type: "send_email", templateId: "" },
            { cascadeChannels: [{ type: "email", templateId: ids.template }] }
          ),
        ],
      }),
      "Template not found",
    ],
  ];

  const stored = () =>
    db.query.workflow.findFirst({ where: eq(workflow.id, own.workflow) });
  const storeWorkflow = async (
    values: Partial<typeof workflow.$inferInsert> = {}
  ) => {
    await db.delete(workflow).where(eq(workflow.id, own.workflow));
    await db.insert(workflow).values({
      id: own.workflow,
      organizationId: own.org,
      name: "Stored",
      triggerType: "event",
      triggerConfig: {},
      steps: [trigger()],
      transitions: [],
      ...values,
    });
  };

  beforeEach(() => storeWorkflow());

  it.each(FIELDS)(
    "refuses another organization's id in %s",
    async (_name, update, error) => {
      const before = await stored();
      const auditBefore = await auditRows("workflow.updated");

      const result = await updateWorkflow(own.workflow, own.org, update(other));

      expect(result).toEqual({ success: false, error });
      expect(await stored()).toEqual(before);
      expect(await auditRows("workflow.updated")).toEqual(auditBefore);
    }
  );

  it.each(FIELDS)("stores the own id in %s", async (_name, update) => {
    const auditBefore = await auditRows("workflow.updated");

    const result = await updateWorkflow(own.workflow, own.org, update(own));

    expect(result.success).toBe(true);
    expect(await stored()).toMatchObject(update(own));
    expect(await auditRows("workflow.updated")).toHaveLength(
      auditBefore.length + 1
    );
  });

  it("saves an unfinished draft with null columns and empty ids", async () => {
    const update: Update = {
      awsAccountId: null,
      topicId: null,
      triggerConfig: { segmentId: "", topicId: "" },
      steps: [
        trigger({ segmentId: "", topicId: "" }),
        step({ type: "send_email", templateId: "" }),
        step({ type: "subscribe_topic", topicId: "", channel: "email" }),
      ],
    };

    const result = await updateWorkflow(own.workflow, own.org, update);

    expect(result.success).toBe(true);
    expect(await stored()).toMatchObject(update);
  });

  it("saves the stored columns sent back unchanged", async () => {
    await storeWorkflow({ awsAccountId: own.awsAccount, topicId: own.topic });

    const result = await updateWorkflow(own.workflow, own.org, {
      name: "Renamed",
      awsAccountId: own.awsAccount,
      topicId: own.topic,
    });

    expect(result.success).toBe(true);
    expect((await stored())?.name).toBe("Renamed");
  });

  describe("a workflow that already holds an id that no longer resolves", () => {
    const deleted = step({ type: "send_email", templateId: DELETED_TEMPLATE });

    beforeEach(() => storeWorkflow({ steps: [trigger(), deleted] }));

    it("still saves", async () => {
      const steps = [trigger(), { ...deleted, name: "Renamed" }];

      const result = await updateWorkflow(own.workflow, own.org, { steps });

      expect(result.success).toBe(true);
      expect((await stored())?.steps).toEqual(steps);
    });

    it("refuses a new id beside it", async () => {
      const result = await updateWorkflow(own.workflow, own.org, {
        steps: [
          trigger(),
          deleted,
          step({ type: "send_sms", templateId: other.template }),
        ],
      });

      expect(result).toEqual({ success: false, error: "Template not found" });
    });

    it("refuses the same id as another kind", async () => {
      const result = await updateWorkflow(own.workflow, own.org, {
        steps: [trigger({ segmentId: DELETED_TEMPLATE }), deleted],
      });

      expect(result).toEqual({ success: false, error: "Segment not found" });
    });
  });
});

describe("updateSenderDefaultsAction", () => {
  const stored = async () =>
    (
      await db.query.organizationExtension.findFirst({
        where: eq(organizationExtension.organizationId, own.org),
      })
    )?.defaultAwsAccountId;

  it("refuses another organization's AWS account", async () => {
    const before = await auditRows("settings.sender_defaults_updated");

    const result = await updateSenderDefaultsAction(own.org, {
      defaultAwsAccountId: other.awsAccount,
    });

    expect(result).toEqual({ success: false, error: "AWS account not found" });
    expect(await stored()).toBeNull();
    expect(await auditRows("settings.sender_defaults_updated")).toEqual(before);
  });

  it("stores the own AWS account, and clears it with null", async () => {
    const saved = await updateSenderDefaultsAction(own.org, {
      defaultAwsAccountId: own.awsAccount,
    });
    expect(saved.success).toBe(true);
    expect(await stored()).toBe(own.awsAccount);

    const cleared = await updateSenderDefaultsAction(own.org, {
      defaultAwsAccountId: null,
    });
    expect(cleared.success).toBe(true);
    expect(await stored()).toBeNull();
  });
});

describe("PUT /api/[orgSlug]/emails/templates/[id]", () => {
  const put = async (body: Record<string, unknown>) => {
    const { PUT } = await import(
      "@/app/api/[orgSlug]/emails/templates/[id]/route"
    );
    return PUT(
      new Request("http://localhost/", {
        method: "PUT",
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ orgSlug: own.org, id: own.template }) }
    );
  };
  const stored = () =>
    db.query.template.findFirst({ where: eq(template.id, own.template) });

  it("refuses another organization's brand kit", async () => {
    const before = await stored();
    const auditBefore = await auditRows("template.updated");

    const response = await put({ brandKitId: other.brandKit });

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Brand kit not found" });
    expect(await stored()).toEqual(before);
    expect(await auditRows("template.updated")).toEqual(auditBefore);
  });

  it("stores the own brand kit, and clears it with null", async () => {
    expect((await put({ brandKitId: own.brandKit })).status).toBe(200);
    expect((await stored())?.brandKitId).toBe(own.brandKit);

    expect((await put({ brandKitId: null })).status).toBe(200);
    expect((await stored())?.brandKitId).toBeNull();
  });
});

describe("AI usage and conversation logging", () => {
  type Route = {
    POST: (
      request: Request,
      context: { params: Promise<{ orgSlug: string }> }
    ) => Promise<Response>;
  };

  /** Runs the route, then finishes the stream as the AI SDK would. */
  const generate = async (route: Route, body: Record<string, unknown>) => {
    const response = await route.POST(
      new Request("http://localhost/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: [
            { id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] },
          ],
          ...body,
        }),
      }),
      { params: Promise.resolve({ orgSlug: own.org }) }
    );
    expect(response.status).toBe(200);
    await (streamed.onEnd as OnEnd)({
      text: "done",
      usage: {
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
        inputTokenDetails: { cacheReadTokens: 0 },
      },
    });
  };

  const usageIds = async () =>
    (
      await db
        .select({ templateId: aiUsageLog.templateId })
        .from(aiUsageLog)
        .where(eq(aiUsageLog.organizationId, own.org))
    ).map((row) => row.templateId);
  const conversationIds = async () =>
    (
      await db
        .select({ templateId: aiConversation.templateId })
        .from(aiConversation)
        .where(eq(aiConversation.organizationId, own.org))
    ).map((row) => row.templateId);

  beforeEach(async () => {
    vi.stubEnv("AI_MODEL", "anthropic/claude-sonnet-4");
    await db.delete(aiUsageLog).where(eq(aiUsageLog.organizationId, own.org));
    await db
      .delete(aiConversation)
      .where(eq(aiConversation.organizationId, own.org));
    await db
      .update(template)
      .set({ aiConversationId: null })
      .where(eq(template.id, own.template));
  });

  const templateRoute = () =>
    import("@/app/api/[orgSlug]/emails/templates/ai/generate-code/route");
  const workflowRoute = () =>
    import("@/app/api/[orgSlug]/(ee)/workflows/ai/generate/route");

  it.each([
    ["another organization's template", other.template, null],
    ["a deleted template", DELETED_TEMPLATE, null],
    ["the own template", own.template, own.template],
    ["no template", undefined, null],
  ])("template chat with %s", async (_name, templateId, logged) => {
    await generate(await templateRoute(), { templateId });

    expect(await usageIds()).toEqual([logged]);
    expect(await conversationIds()).toEqual([logged]);
  });

  it.each([
    ["another organization's workflow", other.workflow, null],
    ["the own workflow", own.workflow, own.workflow],
    ["no workflow", undefined, null],
  ])("workflow chat with %s", async (_name, workflowId, logged) => {
    await db
      .insert(workflow)
      .values(
        [own, other].map((ids) => ({
          id: ids.workflow,
          organizationId: ids.org,
          name: "Chat",
          triggerType: "event" as const,
          triggerConfig: {},
          steps: [trigger()],
          transitions: [],
        }))
      )
      .onConflictDoNothing();

    await generate(await workflowRoute(), { workflowId });

    expect(await usageIds()).toEqual([logged]);
  });
});
