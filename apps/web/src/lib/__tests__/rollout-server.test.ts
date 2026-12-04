import { resetRolloutCacheForTests } from "@wraps/auth/rollout";
import { afterEach, describe, expect, it, vi } from "vitest";

// next/navigation's notFound() throws to stop the render; surface it so the
// test can tell a 404 from a pass.
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));

import { requireRollout } from "../rollout.server";

function withAllowlist(value: string) {
  vi.stubEnv("WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS", value);
  resetRolloutCacheForTests();
}

afterEach(() => {
  vi.unstubAllEnvs();
  resetRolloutCacheForTests();
});

describe("requireRollout", () => {
  it("returns for an org in the rollout", () => {
    withAllowlist("org-dogfood");
    expect(() =>
      requireRollout("org-dogfood", "template-editor")
    ).not.toThrow();
  });

  it("404s an org outside the rollout", () => {
    withAllowlist("org-dogfood");
    expect(() => requireRollout("org-other", "template-editor")).toThrow(
      "NOT_FOUND"
    );
  });

  it("404s every org while the rollout is off", () => {
    withAllowlist("");
    expect(() => requireRollout("org-dogfood", "template-editor")).toThrow(
      "NOT_FOUND"
    );
  });
});
