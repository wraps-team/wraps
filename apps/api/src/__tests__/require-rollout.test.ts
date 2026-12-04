import { resetRolloutCacheForTests } from "@wraps/auth/rollout";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../middleware/auth", () => ({
  getAuth: (ctx: { auth: unknown }) => ctx.auth,
}));

import { requireRollout } from "../lib/require-rollout";

// No requestId, even though the request has one: an unknown route's body has
// none (see require-rollout-app.test.ts).
const NOT_FOUND = { error: "Not found", code: "NOT_FOUND" };

function ctxFor(organizationId: string, apiKeyId: string | null = null) {
  return {
    auth: { apiKeyId, organizationId, userId: "user-1", planId: "pro" },
    requestId: "req-1",
    set: { status: 200 },
  };
}

// The shape every gated editor route takes: gate first, then the work.
function gatedHandler(ctx: ReturnType<typeof ctxFor>) {
  const gate = requireRollout(ctx, "template-editor");
  if (!gate.ok) {
    return gate.body;
  }
  return { data: "editor payload" };
}

function withAllowlist(value: string) {
  vi.stubEnv("WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS", value);
  resetRolloutCacheForTests();
}

afterEach(() => {
  vi.unstubAllEnvs();
  resetRolloutCacheForTests();
});

// Parity with a real unknown route is pinned against the app itself in
// require-rollout-app.test.ts.
describe("requireRollout", () => {
  it("returns 404 with the not-found body for an org outside the rollout", () => {
    withAllowlist("org-dogfood");
    const ctx = ctxFor("org-other");
    expect(gatedHandler(ctx)).toEqual(NOT_FOUND);
    expect(ctx.set.status).toBe(404);
  });

  it("runs the handler for an org in the rollout and leaves the status alone", () => {
    withAllowlist("org-dogfood");
    const ctx = ctxFor("org-dogfood");
    expect(gatedHandler(ctx)).toEqual({ data: "editor payload" });
    expect(ctx.set.status).toBe(200);
  });

  it("gates an API key by its org the same way", () => {
    withAllowlist("org-dogfood");
    const allowed = ctxFor("org-dogfood", "key-1");
    const denied = ctxFor("org-other", "key-2");
    expect(gatedHandler(allowed)).toEqual({ data: "editor payload" });
    expect(gatedHandler(denied)).toEqual(NOT_FOUND);
    expect(denied.set.status).toBe(404);
  });

  it("404s every org while the rollout is off", () => {
    withAllowlist("");
    const ctx = ctxFor("org-dogfood");
    expect(gatedHandler(ctx)).toEqual(NOT_FOUND);
    expect(ctx.set.status).toBe(404);
  });
});
