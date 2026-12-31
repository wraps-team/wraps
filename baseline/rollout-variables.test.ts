import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// A rollout's variable is named in three files. A name that differs in one of
// them reads as unset, which means off, so nothing fails until someone sets the
// variable and the feature stays closed.
const read = (name: string) =>
  readFileSync(new URL(`../${name}`, import.meta.url), "utf-8");

const VARIABLE = /process\.env\.(WRAPS_ROLLOUT_\w+)/g;
const variables = [
  ...read("packages/auth/src/rollout.ts").matchAll(VARIABLE),
].map(([, name]) => name);

describe("each rollout variable", () => {
  it("is found", () => {
    expect(variables).toContain("WRAPS_ROLLOUT_TENANTS_ORGS");
  });

  it.each(variables)("%s reaches the API from the deploy workflow", (name) => {
    expect(read("infra/api.ts")).toMatch(
      new RegExp(`\\b${name}:\\s+process\\.env\\.${name} \\?\\? "",`)
    );
    expect(read(".github/workflows/deploy-api.yml")).toContain(
      `          ${name}: \${{ vars.${name} }}\n`
    );
  });
});
