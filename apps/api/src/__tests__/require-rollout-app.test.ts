/**
 * Against the real app (src/index.ts): a route gated by `requireRollout`
 * answers an org outside the rollout exactly as the app answers a path that
 * does not exist, so the gate does not reveal that the route is there.
 */
import { resetRolloutCacheForTests } from "@wraps/auth/rollout";
import { Elysia } from "elysia";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { requireRollout } from "../lib/require-rollout";

// index.ts starts a local server unless it thinks it runs on Lambda.
vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "require-rollout-app-test");
const { app } = await import("../index");

// One gated route per caller org. The org is fixed per route rather than read
// from a request header, because CORS echoes request headers into
// access-control-expose-headers and the responses would differ for that alone.
const REFUSED_PATH = "/v1/__rollout-parity-test/refused";
const ALLOWED_PATH = "/v1/__rollout-parity-test/allowed";

// Mounted the way index.ts mounts every route group: a plugin `.use`d on the
// app, after its requestId derive, errorContract and onError. The derive
// stands in for `createAuthenticatedRoutes`, which would need a real key.
function gatedRoute(path: string, organizationId: string) {
  return new Elysia()
    .derive(() => ({
      auth: { apiKeyId: null, organizationId, userId: "user-1", planId: "pro" },
    }))
    .get(path, (ctx) => {
      const gate = requireRollout(ctx, "template-editor");
      if (!gate.ok) {
        return gate.body;
      }
      return { data: "editor payload" };
    });
}

app
  .use(gatedRoute(REFUSED_PATH, "org-other"))
  .use(gatedRoute(ALLOWED_PATH, "org-dogfood"));

function get(path: string, headers: Record<string, string> = {}) {
  return app.handle(new Request(`http://localhost${path}`, { headers }));
}

beforeAll(() => {
  vi.stubEnv("WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS", "org-dogfood");
  resetRolloutCacheForTests();
});

afterAll(() => {
  vi.unstubAllEnvs();
  resetRolloutCacheForTests();
});

async function snapshot(res: Response) {
  return {
    status: res.status,
    headers: [...res.headers.entries()],
    body: await res.text(),
  };
}

describe("a rollout-gated route in the real app", () => {
  it.each([
    ["with an x-request-id", { "x-request-id": "req-parity" }],
    ["without an x-request-id", {}],
  ])(
    "answers a refused org exactly like an unknown path, %s",
    async (_label, headers: Record<string, string>) => {
      const unknown = await snapshot(
        await get("/v1/no-such-route-xyz", headers)
      );
      const gated = await snapshot(await get(REFUSED_PATH, headers));

      expect(unknown.status).toBe(404);
      expect(JSON.parse(unknown.body)).toMatchObject({ code: "NOT_FOUND" });
      expect(gated).toEqual(unknown);
    }
  );

  it("runs the handler for an org in the rollout", async () => {
    const res = await get(ALLOWED_PATH);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: "editor payload" });
  });
});
