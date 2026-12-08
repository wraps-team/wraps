import { resetRolloutCacheForTests } from "@wraps/auth/rollout";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ORG = { id: "org-in", slug: "in-org", userRole: "owner" };
const VIEWER = { id: "org-in", slug: "no-read-org", userRole: "no-such-role" };
const OUTSIDE = { id: "org-out", slug: "out-org", userRole: "owner" };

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
      [ORG, OUTSIDE, VIEWER].find((o) => o.slug === slug) ?? null
  ),
}));

import { GET } from "../[orgSlug]/emails/templates/[id]/changes/route";

const fetchMock = vi.fn();
const call = (orgSlug: string, id = "tpl_1") =>
  GET(new Request("http://localhost/x"), {
    params: Promise.resolve({ orgSlug, id }),
  });

beforeEach(() => {
  vi.stubEnv("WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS", ORG.id);
  vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.test");
  resetRolloutCacheForTests();
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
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

describe("GET /api/[orgSlug]/emails/templates/[id]/changes", () => {
  it("is a 404 outside the template-editor rollout and never calls the API", async () => {
    const res = await call(OUTSIDE.slug);
    expect(res.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forwards to the head route with the session Bearer and org, uncached, and returns status and body as they are", async () => {
    const head = { lastSeq: 3, currentBundleHash: "h", drafts: [] };
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify(head), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    const res = await call(ORG.slug, "tpl_1");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(head);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.test/v1/templates/tpl_1/ops/head");
    expect(init.cache).toBe("no-store");
    expect(init.headers).toMatchObject({
      Authorization: "Bearer session-token",
      "X-Organization-Id": ORG.id,
    });
  });

  it("passes a 422 unsupported_template and a 429 with its Retry-After through", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "unsupported_template" }), {
        status: 422,
      })
    );
    const unsupported = await call(ORG.slug);
    expect(unsupported.status).toBe(422);
    expect(await unsupported.json()).toMatchObject({
      error: "unsupported_template",
    });

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "rate_limited" }), {
        status: 429,
        headers: { "retry-after": "17" },
      })
    );
    const limited = await call(ORG.slug);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("17");
  });

  it("is 401 without a session and 403 for a non-member, with no API call", async () => {
    getSession.mockResolvedValueOnce(null);
    expect((await call(ORG.slug)).status).toBe(401);
    expect((await call("someone-elses-org")).status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("is a 404 for an id that could leave /v1/templates, and never calls the API", async () => {
    for (const id of ["..", ".", "a/b", "%2e%2e", "x".repeat(65)]) {
      expect((await call(ORG.slug, id)).status).toBe(404);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("is 403 for a member whose role lacks templates:read, with no API call", async () => {
    expect((await call(VIEWER.slug)).status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("is a 502 when the API is unreachable", async () => {
    fetchMock.mockRejectedValue(new Error("boom"));
    expect((await call(ORG.slug)).status).toBe(502);
  });
});
