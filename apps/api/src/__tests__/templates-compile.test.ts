/**
 * Plan 097: POST /v1/templates/compile, the dashboard's path to the renderer.
 * The renderer is unset and NODE_ENV is "test", so the adapter compiles in
 * process; the adapter's Lambda path has its own tests
 * (template-compiler.test.ts).
 */
import { swagger } from "@elysiajs/swagger";
import { Elysia } from "elysia";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  planLimiterCalls: 0,
  compileCount: 1,
  counterKeys: [] as string[],
  selfHosted: false,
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
  incrementCounter: vi.fn(async (_org: string, sk: string) => {
    state.counterKeys.push(sk);
    return state.compileCount;
  }),
  formatMinuteKey: () => "2026-12-03-15-00",
}));

vi.mock("../(ee)/lib/license", () => ({
  isSelfHosted: () => state.selfHosted,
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
        return {
          ok: false,
          body: { error: "You don't have permission to perform this action" },
        };
      }
      return { ok: true, userId: "u", role: "member" };
    }
  ),
}));

// Any DB access from the route (beyond the mocked auth and permission) fails the test.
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

const { templatesCompileRoutes, COMPILE_PER_MINUTE } = await import(
  "../routes/templates-compile"
);

const ORG = "org_compile_route";
const SET = {
  entry: "templates/t.tsx",
  files: {
    "templates/t.tsx": `import { Html, Text } from "@react-email/components";
export const subject = "Hi";
export default function T() { return (<Html><Text>Hello</Text></Html>); }
`,
  },
};

function app(apiKeyId: string | null = null) {
  return new Elysia()
    .derive(() => ({
      auth: { apiKeyId, organizationId: ORG, userId: "u", planId: "pro" },
    }))
    .use(templatesCompileRoutes);
}

function post(body: unknown, apiKeyId: string | null = null) {
  return app(apiKeyId).handle(
    new Request("http://localhost/v1/templates/compile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

beforeEach(() => {
  state.planLimiterCalls = 0;
  state.compileCount = 1;
  state.counterKeys = [];
  state.selfHosted = false;
  state.permitted = true;
  state.permissionCalls = [];
  state.dbTouched = [];
  vi.stubEnv("TEMPLATE_RENDERER_FUNCTION", "");
  vi.stubEnv("NODE_ENV", "test");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("POST /v1/templates/compile", () => {
  it("compiles the module set for the caller's org and reads no rows", async () => {
    const res = await post({ moduleSet: SET, timeoutMs: 5000 });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ subject: "Hi", issues: [], codeOnly: false });
    expect(body.compiledHtml).toContain("Hello");
    expect(state.dbTouched).toEqual([]);
  });

  it("refuses API keys: sessions only", async () => {
    const res = await post({ moduleSet: SET }, "key_1");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "This endpoint accepts dashboard sessions only",
    });
    expect(state.permissionCalls).toEqual([]);
  });

  it("needs templates:write", async () => {
    state.permitted = false;
    const res = await post({ moduleSet: SET });
    expect(res.status).toBe(403);
    expect(state.permissionCalls).toEqual([["templates", ["write"]]]);
  });

  it("goes through the plan's request limiter", async () => {
    await post({ moduleSet: SET });
    expect(state.planLimiterCalls).toBe(1);
  });

  it(`allows ${COMPILE_PER_MINUTE} compiles per org per minute, then 429`, async () => {
    state.compileCount = COMPILE_PER_MINUTE;
    expect((await post({ moduleSet: SET })).status).toBe(200);
    state.compileCount = COMPILE_PER_MINUTE + 1;
    const res = await post({ moduleSet: SET });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({
      error: "Compile rate limit exceeded: 60 per minute",
    });
    expect(state.counterKeys).toEqual([
      "compile:2026-12-03-15-00",
      "compile:2026-12-03-15-00",
    ]);
  });

  it("skips the compile counter on self-host, like the plan limiter", async () => {
    state.selfHosted = true;
    state.compileCount = 1000;
    expect((await post({ moduleSet: SET })).status).toBe(200);
    expect(state.counterKeys).toEqual([]);
  });

  it.each([
    [
      "more than 50 files",
      {
        moduleSet: {
          entry: "templates/t.tsx",
          files: Object.fromEntries(
            Array.from({ length: 51 }, (_, i) => [
              i === 0 ? "templates/t.tsx" : `f${i}.ts`,
              "x",
            ])
          ),
        },
      },
    ],
    [
      "more than 1 MB",
      {
        moduleSet: {
          entry: "templates/t.tsx",
          files: { "templates/t.tsx": "a".repeat(1_000_001) },
        },
      },
    ],
    [
      "an entry missing from files",
      { moduleSet: { entry: "x.tsx", files: {} } },
    ],
    ["a timeout over 9 s", { moduleSet: SET, timeoutMs: 9001 }],
    ["an unknown field", { moduleSet: SET, extra: true }],
  ])("rejects a body with %s", async (_label, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid compile request" });
  });

  it("answers 503 with the adapter's message when the renderer isn't configured", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const res = await post({ moduleSet: SET });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: "template renderer not configured",
    });
  });
});

describe("OpenAPI", () => {
  it("leaves the route out of the published spec (no SDK counterpart)", async () => {
    const app = new Elysia()
      .use(
        swagger({
          path: "/swagger",
          documentation: {},
          exclude: ["/swagger", "/swagger/json"],
        })
      )
      .use(templatesCompileRoutes)
      // Control: a visible route on the same app does appear.
      .get("/v1/templates/visible-control", () => ({ ok: true }));
    const res = await app.handle(new Request("http://localhost/swagger/json"));
    expect(res.status).toBe(200);
    const spec = (await res.json()) as { paths: Record<string, unknown> };
    expect(spec.paths["/v1/templates/visible-control"]).toBeDefined();
    expect(spec.paths["/v1/templates/compile"]).toBeUndefined();
    expect(JSON.stringify(spec)).not.toContain("/v1/templates/compile");
  });
});
