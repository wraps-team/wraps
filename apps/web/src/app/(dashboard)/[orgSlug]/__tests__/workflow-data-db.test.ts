/**
 * What the home page, the automation editor and the workflow AI route read from
 * the database (real DB): which rows, in which order, how many and which fields.
 */

import {
  batchSend,
  contact,
  contactEvent,
  db,
  member,
  organization,
  segment,
  subscription,
  topic,
  user,
  workflow,
  workflowExecution,
} from "@wraps/db";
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
import { POST } from "@/app/api/[orgSlug]/(ee)/workflows/ai/generate/route";
import WorkflowBuilderPage from "../(ee)/automations/[workflowId]/page";
import OrganizationDashboard, { type RecentItem } from "../page";

const PREFIX = `workflow-data-${crypto.randomUUID().slice(0, 8)}`;
const ORG = `${PREFIX}-org`;
const WORKFLOW = `${PREFIX}-workflow`;
const NAMED = `${PREFIX}-named`;
const UNNAMED = `${PREFIX}-unnamed`;
const PHONE_ONLY = `${PREFIX}-phone-only`;
const USER = { id: `${PREFIX}-user`, email: `${PREFIX}@example.com` };

vi.mock("next/headers", () => ({ headers: () => new Headers() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@wraps/auth", () => ({
  auth: { api: { getSession: vi.fn(async () => ({ user: USER })) } },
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

/** What the pages gave their component, and the route gave the model. */
const seen = vi.hoisted(() => ({
  home: {} as { recentItems?: unknown },
  editor: {} as { topics?: unknown; segments?: unknown },
  instructions: "",
}));
vi.mock("../components/overview-dashboard", () => ({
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
  streamText: (options: { instructions: string }) => {
    seen.instructions = options.instructions;
    return {
      toUIMessageStreamResponse: () => new Response(null, { status: 200 }),
    };
  },
}));
vi.mock("@ai-sdk/gateway", () => ({
  gateway: vi.fn((id: string) => ({ id })),
}));

const minute = (n: number) => new Date(Date.UTC(2026, 0, 15, 12, n));

const broadcast = (n: number, name: string | null = `Broadcast ${n}`) => ({
  id: `${PREFIX}-broadcast-${n}`,
  organizationId: ORG,
  name,
  status: "completed" as const,
  totalRecipients: n,
  createdAt: minute(n),
});
const event = (n: number, contactId = NAMED) => ({
  id: `${PREFIX}-event-${n}`,
  organizationId: ORG,
  contactId,
  eventName: `event.${n}`,
  createdAt: minute(n),
});
const execution = (n: number, contactId = NAMED) => ({
  id: `${PREFIX}-execution-${n}`,
  organizationId: ORG,
  workflowId: WORKFLOW,
  contactId,
  status: "completed" as const,
  createdAt: minute(n),
});

const broadcastItem = (n: number, title = `Broadcast ${n}`): RecentItem => ({
  id: `batch-${PREFIX}-broadcast-${n}`,
  type: "broadcast",
  title: `${title} — completed`,
  subtitle: `${n} recipients`,
  timestamp: minute(n).getTime(),
  href: `/${ORG}/emails/broadcasts/${PREFIX}-broadcast-${n}`,
});
const eventItem = (n: number, subtitle = "Ada"): RecentItem => ({
  id: `event-${PREFIX}-event-${n}`,
  type: "event",
  title: `event.${n}`,
  subtitle,
  timestamp: minute(n).getTime(),
  href: `/${ORG}/events`,
});
const executionItem = (n: number, subtitle = "Ada"): RecentItem => ({
  id: `workflow-${PREFIX}-execution-${n}`,
  type: "workflow",
  title: "Welcome — completed",
  subtitle,
  timestamp: minute(n).getTime(),
  href: `/${ORG}/automations`,
});

beforeAll(async () => {
  const now = new Date();
  await db.insert(user).values({
    ...USER,
    name: "Workflow Data User",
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
    plan: "growth",
    referenceId: ORG,
    status: "active",
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(contact).values([
    {
      id: NAMED,
      organizationId: ORG,
      email: `${NAMED}@example.com`,
      emailHash: NAMED,
      firstName: "Ada",
    },
    {
      id: UNNAMED,
      organizationId: ORG,
      email: `${UNNAMED}@example.com`,
      emailHash: UNNAMED,
    },
    {
      id: PHONE_ONLY,
      organizationId: ORG,
      phone: PHONE_ONLY,
      phoneHash: PHONE_ONLY,
    },
  ]);
  await db.insert(workflow).values({
    id: WORKFLOW,
    organizationId: ORG,
    name: "Welcome",
    triggerType: "event",
    triggerConfig: {},
  });
});

afterAll(async () => {
  await db.delete(organization).where(eq(organization.id, ORG));
  await db.delete(subscription).where(eq(subscription.referenceId, ORG));
  await db.delete(user).where(eq(user.id, USER.id));
});

describe("the home page's recent items", () => {
  const recentItems = async () => {
    renderToStaticMarkup(
      await OrganizationDashboard({ params: Promise.resolve({ orgSlug: ORG }) })
    );
    return seen.home.recentItems;
  };

  beforeEach(async () => {
    seen.home = {};
    for (const table of [batchSend, contactEvent, workflowExecution]) {
      await db.delete(table).where(eq(table.organizationId, ORG));
    }
  });

  it("are the eight newest of all kinds, newest first", async () => {
    await db
      .insert(batchSend)
      .values([broadcast(1), broadcast(4, null), broadcast(7)]);
    await db
      .insert(contactEvent)
      .values([event(2), event(5, UNNAMED), event(8)]);
    await db
      .insert(workflowExecution)
      .values([execution(3), execution(6, UNNAMED), execution(9)]);

    expect(await recentItems()).toEqual([
      executionItem(9),
      eventItem(8),
      broadcastItem(7),
      executionItem(6, `${UNNAMED}@example.com`),
      eventItem(5, `${UNNAMED}@example.com`),
      broadcastItem(4, "email broadcast"),
      executionItem(3),
      eventItem(2),
    ]);
  });

  it("show a contact that has no name and no address", async () => {
    await db.insert(contactEvent).values(event(1, PHONE_ONLY));
    await db.insert(workflowExecution).values(execution(2, PHONE_ONLY));

    expect(await recentItems()).toEqual([
      { ...executionItem(2), subtitle: null },
      eventItem(1, "Unknown"),
    ]);
  });

  it.each([
    {
      kind: "broadcasts",
      insert: (ns: number[]) =>
        db.insert(batchSend).values(ns.map((n) => broadcast(n))),
      item: broadcastItem,
    },
    {
      kind: "events",
      insert: (ns: number[]) =>
        db.insert(contactEvent).values(ns.map((n) => event(n))),
      item: eventItem,
    },
    {
      kind: "workflow executions",
      insert: (ns: number[]) =>
        db.insert(workflowExecution).values(ns.map((n) => execution(n))),
      item: executionItem,
    },
  ])("hold at most the five newest $kind", async ({ insert, item }) => {
    await insert([3, 1, 6, 4, 2, 5]);

    expect(await recentItems()).toEqual([6, 5, 4, 3, 2].map((n) => item(n)));
  });
});

describe("the topics and segments", () => {
  const COUNT = 51;
  const numbers = Array.from({ length: COUNT }, (_, i) => i + 1);
  const label = (n: number) => String(n).padStart(2, "0");
  const topicId = (n: number) => `${PREFIX}-topic-${label(n)}`;
  const segmentId = (n: number) => `${PREFIX}-segment-${label(n)}`;

  beforeAll(async () => {
    // The last name first, so neither the insert order nor the date gives the
    // order by name.
    const rows = [...numbers].reverse();
    await db.insert(topic).values(
      rows.map((n) => ({
        id: topicId(n),
        organizationId: ORG,
        name: `Topic ${label(n)}`,
        slug: `topic-${n}`,
        description: `About topic ${n}`,
        createdAt: minute(COUNT - n),
      }))
    );
    await db.insert(segment).values(
      rows.map((n) => ({
        id: segmentId(n),
        organizationId: ORG,
        name: `Segment ${label(n)}`,
        description: `About segment ${n}`,
        memberCount: n,
        condition: { logic: "AND" as const, groups: [] },
        createdAt: minute(COUNT - n),
      }))
    );
  });

  it("are all in the editor's pickers, by name, with id and name only", async () => {
    renderToStaticMarkup(
      await WorkflowBuilderPage({
        params: Promise.resolve({ orgSlug: ORG, workflowId: WORKFLOW }),
      })
    );

    expect(seen.editor.topics).toEqual(
      numbers.map((n) => ({ id: topicId(n), name: `Topic ${label(n)}` }))
    );
    expect(seen.editor.segments).toEqual(
      numbers.map((n) => ({ id: segmentId(n), name: `Segment ${label(n)}` }))
    );
  });

  it("are in the AI's instructions, the first fifty by name", async () => {
    vi.stubEnv("AI_MODEL", "anthropic/claude-sonnet-4");
    const response = await POST(
      new Request("http://localhost/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          messages: [
            { id: "m1", role: "user", parts: [{ type: "text", text: "hi" }] },
          ],
        }),
      }),
      { params: Promise.resolve({ orgSlug: ORG }) }
    );
    expect(response.status).toBe(200);

    const linesWith = (text: string) =>
      seen.instructions.split("\n").filter((line) => line.includes(text));
    const fifty = numbers.slice(0, 50);
    expect(linesWith(`${PREFIX}-topic-`)).toEqual(
      fifty.map(
        (n) => `- Topic ${label(n)} (ID: ${topicId(n)}) — About topic ${n}`
      )
    );
    expect(linesWith(`${PREFIX}-segment-`)).toEqual(
      fifty.map(
        (n) =>
          `- Segment ${label(n)} (ID: ${segmentId(n)}) — ${n} contacts — About segment ${n}`
      )
    );
  });
});
