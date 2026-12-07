/**
 * Plan 097: template code compiles only inside the isolated renderer. Outside
 * tests, the engine's `compile` and `render` (plan 089b) may be imported by
 * exactly two files:
 * - apps/api/src/renderer.ts (the renderer itself);
 * - apps/api/src/lib/template-compiler.ts, lazily, in the branch that runs
 *   only off Lambda and outside production (local development).
 * apps/web never imports it: its store compiles through the API.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "../../../..");

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name !== "__tests__" && name !== "node_modules") {
        out.push(...sources(full));
      }
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

const ENGINE = String.raw`["']@wraps\/template-engine["']`;
/** Every way a file could reach the engine's `compile` or `render`. */
const FORMS = {
  /** `import { compile } from`, `import { render } from` */
  named: new RegExp(
    String.raw`import\s*\{[^}]*\b(compile|render)\b[^}]*\}\s*from\s*${ENGINE}`
  ),
  /** `import * as engine from`, then `engine.compile` */
  namespace: new RegExp(String.raw`import\s*\*\s*as\s+\w+\s*from\s*${ENGINE}`),
  /** `export { compile } from`, `export { render } from` or `export * from` */
  reexport: new RegExp(
    String.raw`export\s*(\*|\{[^}]*\b(compile|render)\b[^}]*\})\s*from\s*${ENGINE}`
  ),
  /** any `import("@wraps/template-engine")`, destructured or not */
  dynamic: new RegExp(String.raw`import\(\s*${ENGINE}\s*\)`),
  /** `require("@wraps/template-engine")` */
  require: new RegExp(String.raw`require\(\s*${ENGINE}\s*\)`),
};

function importers(dir: string) {
  return sources(path.join(ROOT, dir))
    .map((file) => {
      const text = readFileSync(file, "utf8");
      return {
        file: path.relative(ROOT, file),
        forms: Object.entries(FORMS)
          .filter(([, re]) => re.test(text))
          .map(([name]) => name),
      };
    })
    .filter((f) => f.forms.length > 0);
}

describe("who may import the engine's compile or render", () => {
  it("nothing under apps/web/src, in any form", () => {
    expect(importers("apps/web/src")).toEqual([]);
  });

  it("in apps/api/src, only the renderer and the adapter's lazy dev branch", () => {
    expect(importers("apps/api/src")).toEqual([
      { file: "apps/api/src/lib/template-compiler.ts", forms: ["dynamic"] },
      { file: "apps/api/src/renderer.ts", forms: ["named"] },
    ]);
  });

  it("the patterns catch every import form", () => {
    const cases: Array<[keyof typeof FORMS, string]> = [
      ["named", 'import { parse, compile } from "@wraps/template-engine";'],
      ["named", 'import { render } from "@wraps/template-engine";'],
      ["namespace", 'import * as engine from "@wraps/template-engine";'],
      ["reexport", 'export { compile } from "@wraps/template-engine";'],
      ["reexport", 'export { render } from "@wraps/template-engine";'],
      ["reexport", 'export * from "@wraps/template-engine";'],
      [
        "dynamic",
        'const { compile } = await import("@wraps/template-engine");',
      ],
      ["dynamic", 'const e = await import("@wraps/template-engine");'],
      [
        "dynamic",
        'import("@wraps/template-engine").then((m) => m.compile(s));',
      ],
      ["require", 'const e = require("@wraps/template-engine");'],
    ];
    for (const [form, line] of cases) {
      expect(FORMS[form].test(line), line).toBe(true);
    }
    // parse alone is fine.
    expect(
      Object.values(FORMS).some((re) =>
        re.test('import { parse } from "@wraps/template-engine";')
      )
    ).toBe(false);
  });
});
