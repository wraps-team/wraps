/**
 * POST /v1/templates/push and /push/batch: route mapping only.
 *
 * What a push writes and when it conflicts is @wraps/template-store's
 * upsertTemplateFromCli, tested on a real database in
 * packages/template-store/src/__tests__/cli-db.test.ts. The cases that used
 * to live here against a mocked DB (conflict on lastEditedFrom=dashboard with
 * force false or absent, force=true overwrites, lastEditedFrom=cli and null
 * succeed, insert of a new slug, pushedFromCli=true, channel passthrough on
 * insert and update) moved there. This file checks how the routes call the
 * store and map its results to responses.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "../middleware/auth";

const store = vi.hoisted(() => ({
  upsertTemplateFromCli: vi.fn(),
  prepareCliPushes: vi.fn(),
}));
const calls = vi.hoisted(() => ({ order: [] as string[] }));

vi.mock("@wraps/template-store", () => store);

vi.mock("../lib/template-compiler", () => ({
  templateStoreContext: vi.fn(
    (auth: AuthContext, origin: string, database?: unknown) => ({
      organizationId: auth.organizationId,
      origin,
      db: database ?? "root-db",
    })
  ),
}));

vi.mock("../lib/require-permission", () => ({
  requirePermission: vi.fn(async () => ({
    ok: true,
    userId: "user-1",
    role: null,
  })),
}));

vi.mock("../lib/activation-tracking", () => ({
  trackFirstResourceCreated: vi.fn(async () => {}),
}));

vi.mock("@wraps/db", () => ({
  db: {
    transaction: vi.fn(async (fn: (tx: unknown) => unknown) => {
      calls.order.push("transaction");
      return fn("tx");
    }),
  },
  template: {},
  and: vi.fn(),
  desc: vi.fn(),
  encodeCursor: vi.fn(),
  eq: vi.fn(),
  or: vi.fn(),
}));

const auth: AuthContext = {
  apiKeyId: "key-1",
  organizationId: "org-1",
  userId: "user-1",
  planId: "starter",
};

function pushBody(slug = "welcome") {
  return {
    slug,
    source: 'import { Html } from "@react-email/components";',
    compiledHtml: "<html><body>Hello</body></html>",
    compiledText: "Hello",
    subject: "Welcome!",
    emailType: "transactional" as const,
    variables: [],
    sourceHash: "abc123def456",
    sesTemplateName: slug,
  };
}

async function post(path: string, body: unknown) {
  const { Elysia } = await import("elysia");
  const { templatesSyncRoutes } = await import("../routes/templates-sync");
  const app = new Elysia().derive(() => ({ auth })).use(templatesSyncRoutes);
  return app.handle(
    new Request(`http://localhost/v1/templates${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  calls.order = [];
});

describe("POST /v1/templates/push", () => {
  it("calls the store with origin cli and the body; 201 on create, echoing remoteHash", async () => {
    store.upsertTemplateFromCli.mockResolvedValue({
      id: "t-1",
      slug: "welcome",
      updatedAt: "2026-12-03T00:00:00.000Z",
      created: true,
    });
    const res = await post("/push", pushBody());
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({
      id: "t-1",
      slug: "welcome",
      status: "PUBLISHED",
      updatedAt: "2026-12-03T00:00:00.000Z",
      remoteHash: "abc123def456",
    });
    const [ctx, input] = store.upsertTemplateFromCli.mock.calls[0] as [
      { origin: string; organizationId: string },
      { body: { slug: string } },
    ];
    expect(ctx).toMatchObject({ origin: "cli", organizationId: "org-1" });
    expect(input.body.slug).toBe("welcome");
  });

  it("200 on update", async () => {
    store.upsertTemplateFromCli.mockResolvedValue({
      id: "t-1",
      slug: "welcome",
      updatedAt: "2026-12-03T00:00:00.000Z",
      created: false,
    });
    expect((await post("/push", pushBody())).status).toBe(200);
  });

  for (const [editedFrom, message] of [
    ["dashboard", "Template was edited on the dashboard since last push"],
    ["api", "Template was edited through the API since last push"],
  ] as const) {
    it(`409 carries the row's real lastEditedFrom (${editedFrom}) and a matching message`, async () => {
      store.upsertTemplateFromCli.mockResolvedValue({
        id: "t-1",
        slug: "welcome",
        updatedAt: "2026-12-01T00:00:00.000Z",
        created: false,
        conflict: true,
        lastEditedFrom: editedFrom,
      });
      const res = await post("/push", pushBody());
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: "conflict",
        message,
        lastEditedFrom: editedFrom,
        updatedAt: "2026-12-01T00:00:00.000Z",
      });
    });
  }
});

describe("POST /v1/templates/push/batch", () => {
  it("compiles every template before the transaction, then writes each inside it in order", async () => {
    const bodies = [pushBody("a"), pushBody("b")];
    store.prepareCliPushes.mockImplementation(async (_ctx, list: unknown[]) => {
      calls.order.push("prepare");
      return list.map((body) => ({ body, outcome: { ran: false } }));
    });
    store.upsertTemplateFromCli.mockImplementation(
      async (ctx: { db: unknown }, input: { body: { slug: string } }) => {
        calls.order.push(`write:${input.body.slug}:${String(ctx.db)}`);
        return {
          id: `id-${input.body.slug}`,
          slug: input.body.slug,
          updatedAt: "x",
          created: false,
        };
      }
    );
    const res = await post("/push/batch", { templates: bodies });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      results: [
        { slug: "a", id: "id-a", status: "PUBLISHED" },
        { slug: "b", id: "id-b", status: "PUBLISHED" },
      ],
    });
    expect(calls.order).toEqual([
      "prepare",
      "transaction",
      "write:a:tx",
      "write:b:tx",
    ]);
    const [, input] = store.upsertTemplateFromCli.mock.calls[0] as [
      unknown,
      { prepared: unknown },
    ];
    expect(input.prepared).toBeDefined();
  });

  it("409 lists conflicts with the row's message and still returns the committed results", async () => {
    store.prepareCliPushes.mockImplementation(async (_ctx, list: unknown[]) =>
      list.map((body) => ({ body, outcome: { ran: false } }))
    );
    store.upsertTemplateFromCli.mockImplementation(
      async (_ctx, input: { body: { slug: string } }) =>
        input.body.slug === "a"
          ? {
              id: "id-a",
              slug: "a",
              updatedAt: "u",
              created: false,
              conflict: true,
              lastEditedFrom: "api",
            }
          : { id: "id-b", slug: "b", updatedAt: "u", created: false }
    );
    const res = await post("/push/batch", {
      templates: [pushBody("a"), pushBody("b")],
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "conflict",
      conflicts: [
        {
          slug: "a",
          message: "Template was edited through the API since last push",
          updatedAt: "u",
        },
      ],
      results: [{ slug: "b", id: "id-b", status: "PUBLISHED" }],
    });
  });
});
