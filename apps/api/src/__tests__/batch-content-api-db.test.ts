/**
 * GET /v1/batch/:id/content: what a broadcast will send, or sent.
 *
 * Mounts the three /v1/batch routers in the order index.ts uses, so a route
 * that shadowed /:id/content would show up here.
 *
 * Real DB (no `@wraps/db` mock). Rate limit is mocked; the plan gate is real
 * and every caller is on "pro", so a 403 here can only come from the
 * permission gate.
 */

import { batchSend, db, template } from "@wraps/db";
import { inArray } from "drizzle-orm";
import { Elysia } from "elysia";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  cleanupBaseOrg,
  seedBaseOrg,
} from "../(ee)/__tests__/fixtures/real-db";
import { createErrorHarness } from "./error-handler-harness";

vi.mock("../middleware/rate-limit", () => ({
  rateLimitMiddleware: new Elysia(),
}));

const { batchDraftRoutes } = await import("../routes/batch-drafts");
const { batchRoutes } = await import("../routes/batch");
const { batchLifecycleRoutes } = await import("../routes/batch-lifecycle");

const PREFIX = `t2x-bcnt-${crypto.randomUUID().slice(0, 8)}`;
const TEMPLATE_ID = `${PREFIX}-tpl`;
const DENIED = { error: "You don't have permission to perform this action" };

let ids: Awaited<ReturnType<typeof seedBaseOrg>>["ids"];

type Caller = { kind: "session" } | { kind: "key"; scopes: readonly string[] };

function appFor(caller: Caller = { kind: "session" }) {
  const { app } = createErrorHarness();
  const auth =
    caller.kind === "session"
      ? {
          apiKeyId: null,
          apiKeyScopes: undefined,
          organizationId: ids.org,
          userId: ids.user,
          planId: "pro",
        }
      : {
          apiKeyId: `${PREFIX}-key`,
          apiKeyScopes: [...caller.scopes],
          organizationId: ids.org,
          userId: ids.user,
          planId: "pro",
        };
  return app
    .derive(() => ({ auth }))
    .use(batchDraftRoutes)
    .use(batchRoutes)
    .use(batchLifecycleRoutes);
}

async function getContent(app: ReturnType<typeof appFor>, id: string) {
  return app.handle(new Request(`http://localhost/v1/batch/${id}/content`));
}

async function insertBatch(
  values: Partial<typeof batchSend.$inferInsert> = {}
): Promise<string> {
  const [row] = await db
    .insert(batchSend)
    .values({
      organizationId: ids.org,
      awsAccountId: ids.awsAccount,
      status: "draft",
      channel: "email",
      createdBy: ids.user,
      ...values,
    })
    .returning({ id: batchSend.id });
  return row.id;
}

async function clearRows() {
  const orgs = [ids.org, ids.otherOrg];
  await db.delete(batchSend).where(inArray(batchSend.organizationId, orgs));
  await db.delete(template).where(inArray(template.organizationId, orgs));
}

beforeAll(async () => {
  const fixture = await seedBaseOrg(PREFIX);
  ids = fixture.ids;
});

beforeEach(async () => {
  await clearRows();
  vi.stubEnv("WRAPS_LICENSE_KEY", "");
  await db.insert(template).values({
    id: TEMPLATE_ID,
    organizationId: ids.org,
    name: "Content template",
    content: {},
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await clearRows();
  await cleanupBaseOrg(PREFIX);
});

describe("GET /v1/batch/:id/content", () => {
  it("returns an email draft's content as PATCH field names", async () => {
    const scheduledFor = new Date("2030-01-02T03:04:05.000Z");
    const variableMappings = [
      {
        variableName: "firstName",
        source: { type: "contact" as const, field: "firstName" },
      },
      {
        variableName: "promo",
        source: { type: "static" as const, value: "SAVE10" },
      },
    ];
    const id = await insertBatch({
      name: "Spring launch",
      subject: "Spring is here",
      previewText: "Our spring line",
      from: "news@example.com",
      fromName: "Example News",
      replyTo: "reply@example.com",
      emailTemplateId: TEMPLATE_ID,
      htmlContent: "<p>Hello {{firstName}}</p>",
      textContent: "Hello {{firstName}}",
      variableMappings,
      audienceType: "segment",
      segmentId: `${PREFIX}-segment`,
      scheduledFor,
    });

    const res = await getContent(appFor(), id);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      id,
      status: "draft",
      channel: "email",
      name: "Spring launch",
      subject: "Spring is here",
      previewText: "Our spring line",
      from: "news@example.com",
      fromName: "Example News",
      replyTo: "reply@example.com",
      templateId: TEMPLATE_ID,
      htmlContent: "<p>Hello {{firstName}}</p>",
      textContent: "Hello {{firstName}}",
      variableMappings,
      body: null,
      senderId: null,
      audienceType: "segment",
      topicId: null,
      segmentId: `${PREFIX}-segment`,
      awsAccountId: ids.awsAccount,
      scheduledFor: scheduledFor.toISOString(),
      updatedAt: expect.any(String),
    });
    expect(Number.isNaN(Date.parse(body.updatedAt))).toBe(false);
  });

  it("returns body and senderId for an SMS broadcast, in any status", async () => {
    const id = await insertBatch({
      channel: "sms",
      status: "completed",
      name: "SMS blast",
      body: "Flash sale today only",
      senderId: "+15555550100",
      audienceType: "topic",
      topicId: `${PREFIX}-topic`,
    });

    const res = await getContent(appFor(), id);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id,
      status: "completed",
      channel: "sms",
      body: "Flash sale today only",
      senderId: "+15555550100",
      audienceType: "topic",
      topicId: `${PREFIX}-topic`,
      subject: null,
      htmlContent: null,
      templateId: null,
      scheduledFor: null,
    });
  });

  it("returns 404 for another organization's broadcast and none of its content", async () => {
    const foreignId = await insertBatch({
      organizationId: ids.otherOrg,
      awsAccountId: ids.otherAwsAccount,
      subject: "Org B secret subject",
      htmlContent: "<p>Org B body</p>",
    });

    const res = await getContent(appFor(), foreignId);

    expect(res.status).toBe(404);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ error: "Batch not found" });
    expect(text).not.toContain("Org B");
  });

  it("returns 404 for an unknown id", async () => {
    const res = await getContent(
      appFor(),
      "00000000-0000-4000-8000-000000000000"
    );
    expect(res.status).toBe(404);
  });

  it("refuses an API key without campaigns:read with 403", async () => {
    const id = await insertBatch({ subject: "Hidden subject" });

    const res = await getContent(
      appFor({ kind: "key", scopes: ["contacts:read"] }),
      id
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(DENIED);
  });

  it("serves an API key that holds campaigns:read", async () => {
    const id = await insertBatch({ subject: "Visible subject" });

    const res = await getContent(
      appFor({ kind: "key", scopes: ["campaigns:read"] }),
      id
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id, subject: "Visible subject" });
  });
});
