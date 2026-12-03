/**
 * Plan 097: template code compiles only inside the isolated renderer. Outside
 * tests, the engine's `compile` may be imported by exactly two files:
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

const STATIC =
  /import\s*\{[^}]*\bcompile\b[^}]*\}\s*from\s*["']@wraps\/template-engine["']/;
const DYNAMIC =
  /\{[^}]*\bcompile\b[^}]*\}\s*=\s*await\s+import\(\s*["']@wraps\/template-engine["']\s*\)/;

function importers(dir: string) {
  return sources(path.join(ROOT, dir))
    .map((file) => {
      const text = readFileSync(file, "utf8");
      return {
        file: path.relative(ROOT, file),
        static: STATIC.test(text),
        dynamic: DYNAMIC.test(text),
      };
    })
    .filter((f) => f.static || f.dynamic);
}

describe("who may import the engine's compile", () => {
  it("nothing under apps/web/src", () => {
    expect(importers("apps/web/src")).toEqual([]);
  });

  it("in apps/api/src, only the renderer and the adapter's lazy dev branch", () => {
    expect(importers("apps/api/src")).toEqual([
      {
        file: "apps/api/src/lib/template-compiler.ts",
        static: false,
        dynamic: true,
      },
      { file: "apps/api/src/renderer.ts", static: true, dynamic: false },
    ]);
  });

  it("the patterns catch both import forms", () => {
    expect(
      STATIC.test('import { parse, compile } from "@wraps/template-engine";')
    ).toBe(true);
    expect(
      DYNAMIC.test(
        'const { compile } = await import("@wraps/template-engine");'
      )
    ).toBe(true);
  });
});
