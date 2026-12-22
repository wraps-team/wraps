/**
 * POST /v1/templates/migrate-variables: the engine's codemod for hand-written
 * `{{name}}` strings, over a source the caller sends. It reads no rows.
 */
import { resetRolloutCacheForTests } from "@wraps/auth/rollout";
import { LIMITS } from "@wraps/template-engine";
import { Elysia } from "elysia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notFoundBody } from "../lib/error-handler";

const state = vi.hoisted(() => ({
  planLimiterCalls: 0,
  permitted: true,
  permissionCalls: [] as unknown[],
  dbTouched: [] as PropertyKey[],
}));

vi.mock("../middleware/rate-limit", () => ({
  rateLimitMiddleware: new Elysia({ name: "rate-limit" }).derive(
    { as: "scoped" },
    () => {
      state.planLimiterCalls += 1;
      return {};
    }
  ),
}));

vi.mock("../lib/require-permission", () => ({
  requirePermission: vi.fn(
    async (
      ctx: { set: { status: number } },
      resource: string,
      actions: string[]
    ) => {
      state.permissionCalls.push([resource, actions]);
      if (!state.permitted) {
        ctx.set.status = 403;
        return { ok: false, body: { error: "forbidden" } };
      }
      return { ok: true, userId: "u", role: "member" };
    }
  ),
}));

// Any DB access from the route fails the test.
vi.mock("@wraps/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@wraps/db")>()),
  db: new Proxy(
    {},
    {
      get(_target, key) {
        state.dbTouched.push(key);
        throw new Error(`db.${String(key)} touched`);
      },
    }
  ),
}));

const { templatesMigrateRoutes } = await import("../routes/templates-migrate");

const ORG = "org_migrate_route";

const PATH = "templates/t.tsx";

const SOURCE = `import { Html, Link, Text } from "@react-email/components";
export default function T({}) {
  return (<Html><Link href="{{url}}">go</Link><Text>{"Hi {{name|there}}"}</Text></Html>);
}
`;

function post(
  body: unknown,
  { org = ORG, apiKeyId = null as string | null } = {}
) {
  return new Elysia()
    .derive(() => ({
      auth: { apiKeyId, organizationId: org, userId: "u", planId: "pro" },
    }))
    .use(templatesMigrateRoutes)
    .handle(
      new Request("http://localhost/v1/templates/migrate-variables", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
    );
}

beforeEach(() => {
  state.planLimiterCalls = 0;
  state.permitted = true;
  state.permissionCalls = [];
  state.dbTouched = [];
  vi.stubEnv("WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS", ORG);
  resetRolloutCacheForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetRolloutCacheForTests();
});

describe("POST /v1/templates/migrate-variables", () => {
  it("returns the rewritten source and its sites, and reads no rows", async () => {
    const res = await post({ source: SOURCE, path: PATH });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.source).toContain("<Link href={url}>");
    expect(body.source).toContain('{`Hi ${name || "there"}`}');
    expect(body.source).toContain("T({ url, name })");
    expect(body.migrated).toEqual([
      { site: { line: 3, column: 28 }, kind: "bare" },
      { site: { line: 3, column: 54 }, kind: "engine-only" },
    ]);
    expect(body.skipped).toEqual([]);
    expect(state.permissionCalls).toEqual([["templates", ["read"]]]);
    expect(state.planLimiterCalls).toBe(1);
    expect(state.dbTouched).toEqual([]);
  });

  it("leaves engine-only sites alone when asked", async () => {
    const res = await post({ source: SOURCE, path: PATH, engineOnly: false });
    const body = await res.json();
    expect(body.source).toContain('{"Hi {{name|there}}"}');
    expect(body.source).toContain("T({ url })");
    expect(body.skipped).toEqual([
      { site: { line: 3, column: 54 }, reason: "engine-only" },
    ]);
  });

  it("rewrites nothing in a file that isn't a template entry", async () => {
    const res = await post({
      source: SOURCE,
      path: "templates/_components/footer.tsx",
    });
    const body = await res.json();
    expect(body.source).toBe(SOURCE);
    expect(body.migrated).toEqual([]);
    expect(body.skipped).toHaveLength(2);
  });

  it("answers an API key", async () => {
    const res = await post(
      { source: SOURCE, path: PATH },
      { apiKeyId: "key_1" }
    );
    expect(res.status).toBe(200);
  });

  it.each([
    ["a valid body", { source: SOURCE, path: PATH }],
    ["an invalid body", { nope: 1 }],
  ])(
    "answers an org outside the rollout with the unknown-route 404, for %s",
    async (_what, body) => {
      const res = await post(body, { org: "org_other" });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(notFoundBody(undefined));
      expect(state.permissionCalls).toEqual([]);
    }
  );

  it("checks the permission before it reads the body", async () => {
    state.permitted = false;
    const res = await post({ nope: 1 });
    expect(res.status).toBe(403);
  });

  it.each([
    ["no source", { path: PATH }],
    ["no path", { source: "" }],
    ["a path that isn't a string", { source: "", path: 1 }],
    ["a path over the cap", { source: "", path: "a".repeat(257) }],
    ["a source that isn't a string", { source: 1, path: PATH }],
    [
      "a source over the cap",
      { source: "a".repeat(LIMITS.sourceBytes + 1), path: PATH },
    ],
    [
      "engineOnly that isn't a boolean",
      { source: "", path: PATH, engineOnly: "no" },
    ],
    ["an unknown key", { source: "", path: PATH, write: true }],
  ])("refuses %s with 400", async (_what, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid migrate request" });
  });

  it("answers 422 for a source that doesn't parse, and logs none of it", async () => {
    const spies = (["log", "info", "warn", "error"] as const).map((m) =>
      vi.spyOn(console, m)
    );
    // The parse error names the identifier, so a log of it would hold it.
    const res = await post({
      source: "const secretCustomerWord = 1;\nconst secretCustomerWord = 2;",
      path: "templates/secretCustomerPath.tsx",
    });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toContain("secretCustomerWord");
    for (const spy of spies) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain("secretCustomer");
    }
  });
});
