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
import { Client } from "pg";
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

  it("two pushes with the same ifMatch queued on one row lock: one 200, one 409", async () => {
    const s = slug("queued");
    await post("/push", pushBody(s, saying("One")));
    const ifMatch = sourceHash(saying("One"));
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    const watcher = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    await watcher.connect();
    try {
      // Hold the row so both pushes reach their write before either commits.
      await holder.query("BEGIN");
      const {
        rows: [{ pid }],
      } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await holder.query(
        "SELECT id FROM template WHERE organization_id = $1 AND slug = $2 FOR UPDATE",
        [ids.org, s]
      );
      const pushes = Promise.all([
        post("/push", pushBody(s, saying("A"), { ifMatch })),
        post("/push", pushBody(s, saying("B"), { ifMatch })),
      ]);
      let waiting = 0;
      const deadline = Date.now() + 20_000;
      while (waiting < 2 && Date.now() < deadline) {
        // Backends blocked by the holder, or by a backend the holder blocks
        // (the second push queues behind the first on the row).
        const { rows } = await watcher.query<{ n: number }>(
          `WITH direct AS (
             SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
           )
           SELECT count(*)::int AS n FROM pg_stat_activity a
            WHERE a.pid IN (SELECT pid FROM direct)
               OR EXISTS (SELECT 1 FROM direct d WHERE d.pid = ANY(pg_blocking_pids(a.pid)))`,
          [pid]
        );
        waiting = rows[0]?.n ?? 0;
        if (waiting < 2) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      await holder.query("COMMIT");
      expect(waiting).toBe(2);
      const results = await pushes;
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
      await watcher.end();
    }
  }, 60_000);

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

describe("push with ifUpdatedAt", () => {
  async function rowOf(name: string) {
    const [row] = await db
      .select()
      .from(template)
      .where(
        and(eq(template.organizationId, ids.org), eq(template.slug, name))
      );
    return row;
  }

  /** What a dashboard subject edit leaves on the row. */
  async function retitleOnDashboard(name: string) {
    await db
      .update(template)
      .set({
        subject: "Retitled",
        lastEditedFrom: "dashboard",
        updatedAt: new Date(),
      })
      .where(
        and(eq(template.organizationId, ids.org), eq(template.slug, name))
      );
  }

  for (const path of ["/push", "/push/batch"] as const) {
    const send = (body: object) =>
      post(path, path === "/push" ? body : { templates: [body] });
    const first = (res: Awaited<ReturnType<typeof post>>) =>
      path === "/push" ? res.body : res.body.results[0];
    const refusal = (res: Awaited<ReturnType<typeof post>>) =>
      path === "/push" ? res.body : res.body.conflicts[0];

    it(`${path} refuses a push over a dashboard subject edit, then takes it once seen`, async () => {
      const s = slug(`seen-${path.length}`);
      const synced = await send(pushBody(s, saying("One")));
      expect(first(synced).updatedAt).toBe(
        (await rowOf(s))?.updatedAt.toISOString()
      );
      const guard = {
        ifMatch: sourceHash(saying("One")),
        ifUpdatedAt: first(synced).updatedAt,
      };
      await retitleOnDashboard(s);

      const refused = await send(pushBody(s, saying("Two"), guard));

      expect(refused.status).toBe(409);
      expect(refusal(refused)).toMatchObject({
        lastEditedFrom: "dashboard",
        currentSourceHash: sourceHash(saying("One")),
      });
      expect((await rowOf(s))?.subject).toBe("Retitled");

      const seen = await send(
        pushBody(s, saying("Two"), {
          ...guard,
          ifUpdatedAt: refusal(refused).updatedAt,
        })
      );
      expect(seen.status).toBeLessThan(300);
      expect(await sourceOf(s)).toBe(saying("Two"));
    });

    it(`${path} rejects an ifUpdatedAt that is not a time`, async () => {
      const res = await send(
        pushBody(slug("badtime"), saying("One"), { ifUpdatedAt: "yesterday" })
      );
      expect(res.status).toBe(422);
    });
  }
});
