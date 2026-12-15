import { resetRolloutCacheForTests } from "@wraps/auth/rollout";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORG = { id: "org-in", slug: "in-org", userRole: "owner" };
const READ_ONLY = {
  id: "org-in",
  slug: "read-only-org",
  userRole: "read-only",
};
const OUTSIDE = { id: "org-out", slug: "out-org", userRole: "owner" };
const OUTSIDE_READ_ONLY = {
  id: "org-out",
  slug: "out-read-only-org",
  userRole: "read-only",
};

const getSession = vi.hoisted(() => vi.fn());
vi.mock("@wraps/auth", () => ({ auth: { api: { getSession } } }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/logger", () => ({
  createRequestLogger: () => ({
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  }),
}));
vi.mock("@/lib/organization", () => ({
  getOrganizationWithMembership: vi.fn(
    async (slug: string) =>
      [ORG, READ_ONLY, OUTSIDE, OUTSIDE_READ_ONLY].find(
        (o) => o.slug === slug
      ) ?? null
  ),
}));

import { POST as keepRoute } from "../drafts/[turnId]/keep/route";
import { DELETE as discardRoute } from "../drafts/[turnId]/route";
import { POST as undoRoute } from "../drafts/[turnId]/undo/route";
import { GET as inlineRoute } from "../inline/route";
import { POST as opsRoute } from "../ops/route";
import { POST as renderRoute } from "../render/route";
import { GET as treeRoute } from "../tree/route";

type Params = { orgSlug: string; id: string; turnId?: string };
type Handler = (
  request: Request,
  context: { params: Promise<Params> }
) => Promise<Response>;

type RouteCase = {
  name: string;
  handler: Handler;
  method: "GET" | "POST" | "DELETE";
  permission: "read" | "write";
  upstream: string;
  body?: string;
  /** The request URL, when the route reads its query. */
  url?: string;
};

const ROUTES: RouteCase[] = [
  {
    name: "tree",
    handler: treeRoute as Handler,
    method: "GET",
    permission: "read",
    upstream: "/v1/templates/tpl_1/tree",
  },
  {
    name: "inline",
    handler: inlineRoute as Handler,
    method: "GET",
    permission: "read",
    upstream: "/v1/templates/tpl_1/inline?nodeId=0.1%23abcdef",
    url: "http://localhost/x?nodeId=0.1%23abcdef",
  },
  {
    name: "render",
    handler: renderRoute as Handler,
    method: "POST",
    permission: "read",
    upstream: "/v1/templates/tpl_1/render",
    body: JSON.stringify({ nodeIds: true }),
  },
  {
    name: "ops",
    handler: opsRoute as Handler,
    method: "POST",
    permission: "write",
    upstream: "/v1/templates/tpl_1/ops",
    body: JSON.stringify({
      ops: [{ op: "setText", id: "0.1#a", text: "Hi" }],
      bundleHash: "h1",
      turnId: "turn_1",
    }),
  },
  {
    name: "keep",
    handler: keepRoute as Handler,
    method: "POST",
    permission: "write",
    upstream: "/v1/templates/tpl_1/drafts/turn_1/keep",
  },
  {
    name: "undo",
    handler: undoRoute as Handler,
    method: "POST",
    permission: "write",
    upstream: "/v1/templates/tpl_1/drafts/turn_1/undo",
    body: JSON.stringify({ seq: 4 }),
  },
  {
    name: "discard",
    handler: discardRoute as Handler,
    method: "DELETE",
    permission: "write",
    upstream: "/v1/templates/tpl_1/drafts/turn_1",
  },
];

const WRITE_ROUTES = ROUTES.filter((r) => r.permission === "write");
const READ_ROUTES = ROUTES.filter((r) => r.permission === "read");

const fetchMock = vi.fn();

function call(
  route: RouteCase,
  orgSlug: string,
  {
    id = "tpl_1",
    turnId = "turn_1",
    url = route.url ?? "http://localhost/x",
  } = {}
) {
  return route.handler(
    new Request(url, {
      method: route.method,
      ...(route.body === undefined ? {} : { body: route.body }),
    }),
    { params: Promise.resolve({ orgSlug, id, turnId }) }
  );
}

const upstreamOk = (body: unknown = { ok: true }, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

beforeEach(() => {
  vi.stubEnv("WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS", ORG.id);
  vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.test");
  resetRolloutCacheForTests();
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => upstreamOk());
  getSession.mockResolvedValue({
    user: { id: "u1", email: "u@example.com" },
    session: { token: "session-token" },
  });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetRolloutCacheForTests();
});

describe("template editor proxy routes", () => {
  describe.each(ROUTES)("$name", (route) => {
    it("is a 404 outside the template-editor rollout and never calls the API", async () => {
      const res = await call(route, OUTSIDE.slug);
      expect(res.status).toBe(404);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("is 401 without a session and 403 for a non-member, with no API call", async () => {
      getSession.mockResolvedValueOnce(null);
      expect((await call(route, ORG.slug)).status).toBe(401);
      expect((await call(route, "someone-elses-org")).status).toBe(403);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("is a 404 for an id that could leave /v1/templates, with no API call", async () => {
      for (const id of ["..", ".", "a/b", "%2e%2e", "x".repeat(65)]) {
        expect((await call(route, ORG.slug, { id })).status).toBe(404);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("forwards method, body, the session Bearer and the slug's org id, and returns the API's status and body", async () => {
      fetchMock.mockResolvedValueOnce(upstreamOk({ seq: 7 }, 201));
      const res = await call(route, ORG.slug);
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({ seq: 7 });
      expect(res.headers.get("cache-control")).toBe("no-store");
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(`https://api.test${route.upstream}`);
      expect(init.method).toBe(route.method);
      expect(init.cache).toBe("no-store");
      expect(init.headers).toMatchObject({
        Authorization: "Bearer session-token",
        "X-Organization-Id": ORG.id,
      });
      if (route.body === undefined) {
        expect(init.body).toBeUndefined();
        expect(init.headers).not.toHaveProperty("Content-Type");
      } else {
        expect(init.body).toBe(route.body);
        expect(init.headers).toMatchObject({
          "Content-Type": "application/json",
        });
      }
    });

    it("passes a 409, a 422 and a 429 with its Retry-After through as they are", async () => {
      fetchMock.mockResolvedValueOnce(
        upstreamOk({ error: "conflict", reason: "bundleHash" }, 409)
      );
      const conflict = await call(route, ORG.slug);
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toEqual({
        error: "conflict",
        reason: "bundleHash",
      });

      fetchMock.mockResolvedValueOnce(
        upstreamOk({ error: "invalid_op", message: "nope", opIndex: 0 }, 422)
      );
      const invalid = await call(route, ORG.slug);
      expect(invalid.status).toBe(422);
      expect(await invalid.json()).toMatchObject({ message: "nope" });

      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "rate" }), {
          status: 429,
          headers: { "retry-after": "17" },
        })
      );
      const limited = await call(route, ORG.slug);
      expect(limited.status).toBe(429);
      expect(limited.headers.get("retry-after")).toBe("17");
    });

    it("is a 502 when the API is unreachable", async () => {
      fetchMock.mockRejectedValueOnce(new Error("boom"));
      expect((await call(route, ORG.slug)).status).toBe(502);
    });
  });

  describe.each(WRITE_ROUTES)("$name (write)", (route) => {
    it("is 403 for a read-only member, with no API call", async () => {
      expect((await call(route, READ_ONLY.slug)).status).toBe(403);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("is a 404, not a 403, for a read-only member outside the rollout", async () => {
      expect((await call(route, OUTSIDE_READ_ONLY.slug)).status).toBe(404);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe.each(READ_ROUTES)("$name (read)", (route) => {
    it("lets a read-only member through", async () => {
      expect((await call(route, READ_ONLY.slug)).status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe.each(
    ROUTES.filter((r) => r.name !== "tree" && r.upstream.includes("turn_1"))
  )("$name (turnId)", (route) => {
    it("is a 404 for a turnId outside the API's pattern, with no API call", async () => {
      for (const turnId of ["..", "a/b", "a.b", "x".repeat(65)]) {
        expect((await call(route, ORG.slug, { turnId })).status).toBe(404);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("tree ?turnId=", () => {
    const tree = ROUTES[0] as RouteCase;

    it("forwards a valid turnId and nothing else from the query", async () => {
      await call(tree, ORG.slug, {
        url: "http://localhost/x?turnId=turn_9&evil=1",
      });
      const [url] = fetchMock.mock.calls[0] as [string];
      expect(url).toBe(
        "https://api.test/v1/templates/tpl_1/tree?turnId=turn_9"
      );
    });

    it("is a 404 for a turnId outside the API's pattern, with no API call", async () => {
      const res = await call(tree, ORG.slug, {
        url: "http://localhost/x?turnId=..%2Fx",
      });
      expect(res.status).toBe(404);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("inline ?nodeId=", () => {
    const inline = ROUTES[1] as RouteCase;
    const at = (query: string) => ({ url: `http://localhost/x?${query}` });

    it("passes a node id upstream unchanged as a query parameter, with turnId and nothing else", async () => {
      await call(
        inline,
        ORG.slug,
        at(`nodeId=${encodeURIComponent("0.2.1#a1b2c3")}&turnId=turn_9&evil=1`)
      );
      const [url] = fetchMock.mock.calls[0] as [string];
      const upstream = new URL(url);
      expect(upstream.pathname).toBe("/v1/templates/tpl_1/inline");
      expect([...upstream.searchParams]).toEqual([
        ["nodeId", "0.2.1#a1b2c3"],
        ["turnId", "turn_9"],
      ]);
    });

    it("is a 422 for a malformed node id, with no API call", async () => {
      for (const nodeId of [
        "",
        "0.2.1",
        "0.2/1#a1b2c3",
        "../0#a1b2c3",
        "0.2%2F1#a1b2c3",
        "0.2.1#A1B2C3",
        "0.2.1#a1b2c3/..",
        `${"0.".repeat(511)}0#a1b2c3`,
      ]) {
        const res = await call(
          inline,
          ORG.slug,
          at(`nodeId=${encodeURIComponent(nodeId)}`)
        );
        expect(res.status, nodeId).toBe(422);
      }
      expect((await call(inline, ORG.slug, at(""))).status).toBe(422);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("refuses a malformed node id only after the rollout check: outside it, still the 404", async () => {
      const res = await call(inline, OUTSIDE.slug, at("nodeId=nope"));
      expect(res.status).toBe(404);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
