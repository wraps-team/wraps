/**
 * `@wraps/template-store/if-match` is imported by the dashboard's browser
 * code, so it must not pull in the store (and with it the database client).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import pkg from "../../package.json" with { type: "json" };
import { IF_MATCH_EMPTY } from "../if-match";

const IF_MATCH = path.resolve(import.meta.dirname, "../if-match.ts");

describe("@wraps/template-store/if-match", () => {
  it("is exported as a subpath", () => {
    expect(pkg.exports["./if-match"].default).toBe("./src/if-match.ts");
  });

  it("imports nothing", () => {
    const source = readFileSync(IF_MATCH, "utf8");
    expect(source).not.toMatch(/^\s*(?:import|export)\b[^;]*?\bfrom\s+"/m);
  });

  it("can't be mistaken for a sha256 hex digest", () => {
    expect(IF_MATCH_EMPTY).not.toMatch(/^[0-9a-f]{64}$/);
  });
});
