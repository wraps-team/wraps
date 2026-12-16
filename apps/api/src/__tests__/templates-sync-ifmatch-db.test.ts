/**
 * Push with ifMatch through the real routes and the real DB (the worktree's
 * wt-* branch): the races the store's WHERE clause and `ON CONFLICT DO
 * NOTHING` settle. Compile runs in process (NODE_ENV "test", no renderer).
 *
 * File suffix `-db.test.ts` = real Neon test branch (no `@wraps/db` mocks).
 */
import { and, db, eq, template } from "@wraps/db";
import { sourceHash } from "@wraps/template-engine";
import { inArray } from "drizzle-orm";
import { Elysia } from "elysia";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  cleanupBaseOrg,
  seedBaseOrg,
} from "../(ee)/__tests__/fixtures/real-db";
import type { AuthContext } from "../middleware/auth";

vi.mock("../middleware/rate-limit", () => ({
  rateLimitMiddleware: new Elysia(),
}));

const { templatesSyncRoutes } = await import("../routes/templates-sync");

const PREFIX = `tsim-${crypto.randomUUID().slice(0, 8)}`;
let ids: Awaited<ReturnType<typeof seedBaseOrg>>["ids"];

const SOURCE = `import { Html, Text } from "@react-email/components";
export default function T() {
  return (
    <Html>
      <Text>Version</Text>
    </Html>
  );
}
`;
const saying = (text: string) => SOURCE.replace("Version", text);

function pushBody(slug: string, source: string, extra = {}) {
  return {
    slug,
    source,
    compiledHtml: "<p>cli</p>",
    compiledText: "cli",
    subject: slug,
    emailType: "transactional" as const,
    variables: [],
    sourceHash: sourceHash(source),
    sesTemplateName: slug,
    cliProjectPath: `templates/${slug}.tsx`,
    ...extra,
  };
}

function app() {
  const auth: AuthContext = {
    apiKeyId: null,
    organizationId: ids.org,
    userId: ids.user,
    planId: "pro",
  };
  return new Elysia().derive(() => ({ auth })).use(templatesSyncRoutes);
}

async function post(path: string, body: unknown) {
  const res = await app().handle(
    new Request(`http://localhost/v1/templates${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })
  );
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: test reads of JSON bodies
  return { status: res.status, body: (text ? JSON.parse(text) : null) as any };
}

async function sourceOf(slug: string) {
  const [row] = await db
    .select({ source: template.source })
    .from(template)
    .where(and(eq(template.organizationId, ids.org), eq(template.slug, slug)));
  return row?.source;
}

const slug = (name: string) => `${PREFIX}-${name}`;

beforeAll(async () => {
  ids = (await seedBaseOrg(PREFIX)).ids;
});

afterAll(async () => {
  await db
    .delete(template)
    .where(inArray(template.organizationId, [ids.org, ids.otherOrg]));
  await cleanupBaseOrg(PREFIX);
});

describe("push with ifMatch", () => {
  it("a stale ifMatch is a 409 in the existing shape plus currentSourceHash", async () => {
    const s = slug("stale");
    expect((await post("/push", pushBody(s, saying("One")))).status).toBe(201);
    const res = await post(
      "/push",
      pushBody(s, saying("Two"), { ifMatch: sourceHash(saying("Zero")) })
    );
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: "conflict",
      message:
        "Template was pushed from another machine since your last push or pull",
      lastEditedFrom: "cli",
      updatedAt: expect.any(String),
      currentSourceHash: sourceHash(saying("One")),
    });
    expect(await sourceOf(s)).toBe(saying("One"));
  });

  it("the current ifMatch writes", async () => {
    const s = slug("current");
    await post("/push", pushBody(s, saying("One")));
    const res = await post(
      "/push",
      pushBody(s, saying("Two"), { ifMatch: sourceHash(saying("One")) })
    );
    expect(res.status).toBe(200);
    expect(await sourceOf(s)).toBe(saying("Two"));
  });

  it("two concurrent pushes with the same ifMatch: one 200, one 409", async () => {
    const s = slug("race");
    await post("/push", pushBody(s, saying("One")));
    const ifMatch = sourceHash(saying("One"));
    const results = await Promise.all([
      post("/push", pushBody(s, saying("A"), { ifMatch })),
      post("/push", pushBody(s, saying("B"), { ifMatch })),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it("two concurrent first pushes of one slug through /push/batch: no 500", async () => {
    const s = slug("first");
    const results = await Promise.all([
      post("/push/batch", { templates: [pushBody(s, saying("A"))] }),
      post("/push/batch", { templates: [pushBody(s, saying("B"))] }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect([saying("A"), saying("B")]).toContain(await sourceOf(s));
  });

  it("a body with an unknown field is accepted on both routes", async () => {
    expect(
      (await post("/push", pushBody(slug("extra"), SOURCE, { future: 1 })))
        .status
    ).toBe(201);
    expect(
      (
        await post("/push/batch", {
          templates: [pushBody(slug("extra-b"), SOURCE, { future: 1 })],
          alsoFuture: true,
        })
      ).status
    ).toBe(200);
  });
});
