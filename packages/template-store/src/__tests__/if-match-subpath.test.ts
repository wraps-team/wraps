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

/**
 * True when the code (comments removed) has any import, require or
 * export-from, in any quote style. Simpler than parsing: the file should
 * contain none of these tokens at all.
 */
function importsAnything(text: string) {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  return (
    /\bimport\b/.test(code) ||
    /\brequire\b/.test(code) ||
    /\bfrom\s*["'`]/.test(code)
  );
}

describe("@wraps/template-store/if-match", () => {
  it("is exported as a subpath", () => {
    expect(pkg.exports["./if-match"].default).toBe("./src/if-match.ts");
  });

  it("imports nothing: no import, export-from or require of any form", () => {
    expect(importsAnything(readFileSync(IF_MATCH, "utf8"))).toBe(false);
  });

  it("the guard catches every import form, and ignores comments", () => {
    const forms = [
      'import "./side-effect";',
      "import './single';",
      'import { x } from "./named";',
      'const m = await import("./dynamic");',
      'const m = require("./cjs");',
      'export { x } from "./re-export";',
      "export * from './star';",
    ];
    for (const form of forms) {
      expect(importsAnything(form), form).toBe(true);
    }
    expect(importsAnything("// import x from 'y'\n/* require('z') */")).toBe(
      false
    );
  });

  it("can't be mistaken for a sha256 hex digest", () => {
    expect(IF_MATCH_EMPTY).not.toMatch(/^[0-9a-f]{64}$/);
  });
});
