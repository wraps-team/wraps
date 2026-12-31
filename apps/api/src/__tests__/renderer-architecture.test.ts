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

/** The engine's root specifier: the only entry that exports `compile` and `render`. */
const ENGINE = String.raw`["']@wraps\/template-engine["']`;
/** Import forms that reach the engine's `compile` or `render`; `deep` also covers its sources and unknown subpaths. */
const FORMS = {
  /** `import { compile } from`, `import { render } from` */
  named: new RegExp(
    String.raw`import\s*\{[^}]*\b(compile|render)\b[^}]*\}\s*from\s*${ENGINE}`
  ),
  /** `import * as engine from`, then `engine.compile` */
  namespace: new RegExp(String.raw`import\s*\*\s*as\s+\w+\s*from\s*${ENGINE}`),
  /** `export { compile } from`, `export { render } from`, `export * from` or `export * as ns from` */
  reexport: new RegExp(
    String.raw`export\s*(\*(?:\s*as\s+\w+)?|\{[^}]*\b(compile|render)\b[^}]*\})\s*from\s*${ENGINE}`
  ),
  /** any `import("@wraps/template-engine")`, destructured or not */
  dynamic: new RegExp(String.raw`import\(\s*${ENGINE}\s*\)`),
  /** `require("@wraps/template-engine")` */
  require: new RegExp(String.raw`require\(\s*${ENGINE}\s*\)`),
  /**
   * any import, re-export or require, of any name, of a path into the engine's
   * `src/` or `dist/` (relative or bare) or of a subpath other than `handlebars-rule`, `inline-schema`,
   * `stack` or `style-read` (none reaches the parser or the renderer, pinned by their subpath tests;
   * `stack` imports nothing at all)
   */
  deep: new RegExp(
    String.raw`(?:from|import\(|require\()\s*["'](?:[^"']*template-engine\/(?:src|dist)\/[^"']*|@wraps\/template-engine\/(?!(?:handlebars-rule|inline-schema|stack|style-read)["'])[^"']+)["']`
  ),
};

/** The option that turns symbolic mode on, or the type that carries it. */
const SYMBOLIC = /\bsymbolic\b|\bCompileOptions\b/;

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

  it("nothing under packages/template-store/src, in any form", () => {
    expect(importers("packages/template-store/src")).toEqual([]);
  });

  it("nothing turns on the engine's symbolic mode", () => {
    // Push still compiles in default mode, where a conditional on a prop
    // keeps one branch. Turning symbolic mode on for one caller changes what
    // is stored and sent, so it has to change this test on purpose.
    const uses = [
      "apps/api/src",
      "apps/web/src",
      "packages/template-store/src",
      "packages/cli/src",
    ].flatMap((dir) =>
      sources(path.join(ROOT, dir))
        .filter((file) => SYMBOLIC.test(readFileSync(file, "utf8")))
        .map((file) => path.relative(ROOT, file))
    );
    expect(uses).toEqual([]);
    expect(SYMBOLIC.test("compile(moduleSet, { symbolic: true })")).toBe(true);
    expect(SYMBOLIC.test("const options: CompileOptions = {}")).toBe(true);
    expect(SYMBOLIC.test("symbolicate the stack trace")).toBe(false);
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
      [
        "deep",
        'import { render } from "../../../packages/template-engine/src/render";',
      ],
      ["deep", 'import * as engine from "../../template-engine/src/index";'],
      ["deep", 'const e = await import("../template-engine/src/compile");'],
      ["deep", 'import { render } from "@wraps/template-engine/render";'],
      ["deep", 'import { foo } from "@wraps/template-engine/render";'],
      ["deep", 'import { x } from "@wraps/template-engine/inline-schemas";'],
      ["deep", 'import { x } from "@wraps/template-engine/style-reads";'],
      ["deep", 'import { x } from "@wraps/template-engine/stacks";'],
      [
        "deep",
        'import { x } from "../../../packages/template-engine/dist/render.js";',
      ],
      ["reexport", 'export * as e from "@wraps/template-engine";'],
      ["deep", 'import { anything } from "@wraps/template-engine/src/render";'],
      ["deep", 'export { x } from "../template-engine/src/internal";'],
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
    for (const line of [
      'import { sourceHash } from "@wraps/template-engine";',
      'import { scanHandlebars } from "@wraps/template-engine/handlebars-rule";',
      'import * as h from "@wraps/template-engine/handlebars-rule";',
      'import { inlineRunsSchema } from "@wraps/template-engine/inline-schema";',
      'import type { InlineRun } from "@wraps/template-engine/inline-schema";',
      'import { readStyle } from "@wraps/template-engine/style-read";',
      'import type { StyleRead } from "@wraps/template-engine/style-read";',
      'import { stackState } from "@wraps/template-engine/stack";',
    ]) {
      expect(
        Object.values(FORMS).some((re) => re.test(line)),
        line
      ).toBe(false);
    }
  });
});
