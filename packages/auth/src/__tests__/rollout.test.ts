import { afterEach, describe, expect, it, vi } from "vitest";
import { orgInRollout, resetRolloutCacheForTests } from "../rollout";

const VAR = "WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS";

function withAllowlist(value: string | undefined) {
  vi.stubEnv(VAR, value);
  resetRolloutCacheForTests();
}

afterEach(() => {
  vi.unstubAllEnvs();
  resetRolloutCacheForTests();
});

describe("orgInRollout", () => {
  it("is off for every org when the variable is unset", () => {
    withAllowlist(undefined);
    expect(orgInRollout("org-1", "template-editor")).toBe(false);
  });

  it("is off for every org when the variable is empty or only separators", () => {
    withAllowlist("");
    expect(orgInRollout("org-1", "template-editor")).toBe(false);
    withAllowlist(" , ,");
    expect(orgInRollout("org-1", "template-editor")).toBe(false);
    expect(orgInRollout("", "template-editor")).toBe(false);
  });

  it("lets in the one listed org and no other", () => {
    withAllowlist("org-1");
    expect(orgInRollout("org-1", "template-editor")).toBe(true);
    expect(orgInRollout("org-2", "template-editor")).toBe(false);
  });

  it("trims spaces around several IDs and skips empty entries", () => {
    withAllowlist(" org-1 ,org-2,, org-3 ");
    expect(orgInRollout("org-1", "template-editor")).toBe(true);
    expect(orgInRollout("org-2", "template-editor")).toBe(true);
    expect(orgInRollout("org-3", "template-editor")).toBe(true);
    expect(orgInRollout(" org-1 ", "template-editor")).toBe(false);
  });

  it("denies an unknown org, including a prefix of a listed one", () => {
    withAllowlist("org-1,org-2");
    expect(orgInRollout("org-9", "template-editor")).toBe(false);
    expect(orgInRollout("org", "template-editor")).toBe(false);
  });

  it("lets every org in when `*` is the only entry", () => {
    withAllowlist(" * ");
    expect(orgInRollout("org-1", "template-editor")).toBe(true);
    expect(orgInRollout("any-other-org", "template-editor")).toBe(true);
  });

  it("treats `*` beside an ID as a literal entry, not a wildcard", () => {
    withAllowlist("org-1,*");
    expect(orgInRollout("org-1", "template-editor")).toBe(true);
    expect(orgInRollout("org-2", "template-editor")).toBe(false);
  });

  it("keeps the first parse until the cache is reset", () => {
    withAllowlist("org-1");
    expect(orgInRollout("org-2", "template-editor")).toBe(false);

    vi.stubEnv(VAR, "org-2");
    expect(orgInRollout("org-2", "template-editor")).toBe(false);

    resetRolloutCacheForTests();
    expect(orgInRollout("org-2", "template-editor")).toBe(true);
    expect(orgInRollout("org-1", "template-editor")).toBe(false);
  });

  it("turns on only the rollout whose variable is set", () => {
    vi.stubEnv("WRAPS_ROLLOUT_TENANTS_ORGS", "org-1");
    withAllowlist(undefined);
    expect(orgInRollout("org-1", "tenants")).toBe(true);
    expect(orgInRollout("org-1", "template-editor")).toBe(false);

    vi.stubEnv("WRAPS_ROLLOUT_TENANTS_ORGS", undefined);
    withAllowlist("org-1");
    expect(orgInRollout("org-1", "tenants")).toBe(false);
    expect(orgInRollout("org-1", "template-editor")).toBe(true);
  });
});
