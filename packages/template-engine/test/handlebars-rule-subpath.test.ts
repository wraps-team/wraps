// The `./handlebars-rule` subpath (plan 099b) lets the API's send workers
// re-derive a template's required variables without loading the engine's
// index, which pulls in Babel, React and parse5. That only holds while the
// module imports nothing.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { bareUnguardedNames } from "@wraps/template-engine/handlebars-rule";
import { describe, expect, it } from "vitest";

const SOURCE = readFileSync(
  resolve(import.meta.dirname, "../src/handlebars-rule.ts"),
  "utf8"
);

describe("@wraps/template-engine/handlebars-rule", () => {
  it("has no imports, so a worker can load it without the engine", () => {
    expect(SOURCE).not.toMatch(/^\s*import\b/m);
    expect(SOURCE).not.toMatch(/^\s*export\s[^;]*\sfrom\s/m);
    expect(SOURCE).not.toMatch(/\bimport\(|\brequire\(/);
  });

  it("resolves through the package's exports map", () => {
    expect([
      ...bareUnguardedNames("<p>Hi {{firstName}}{{#if a}}{{a}}{{/if}}</p>"),
    ]).toEqual(["firstName"]);
  });
});
