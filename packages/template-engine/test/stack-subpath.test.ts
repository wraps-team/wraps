// The `./stack` subpath is bundled into the dashboard's browser code. The
// exports map points `default` at the source, so bundlers walk the source graph:
// it stays one file while the module imports nothing.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };

const SOURCE = readFileSync(
  resolve(import.meta.dirname, "../src/stack.ts"),
  "utf8"
);

describe("@wraps/template-engine/stack", () => {
  it("is exported as a subpath pointing at the source", () => {
    expect(pkg.exports["./stack"]?.default).toBe("./src/stack.ts");
  });

  it("has no imports, so the browser gets no parser", () => {
    expect(SOURCE).not.toMatch(/^\s*import\b/m);
    expect(SOURCE).not.toMatch(/^\s*export\s[^;]*\sfrom\s/m);
    expect(SOURCE).not.toMatch(/\bimport\(|\brequire\(/);
  });
});
