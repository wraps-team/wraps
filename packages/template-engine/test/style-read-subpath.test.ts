// The `./style-read` subpath is bundled into the dashboard's browser code. The exports map points `default` at
// the source (`./src/*.ts`), so bundlers walk the source graph: this walks the same graph and pins it, so a new
// import that reaches the parser fails here.
import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import pkg from "../package.json" with { type: "json" };
import { readStyle as fromSubpath } from "../src/style-read";

const SRC = resolve(import.meta.dirname, "../src");

/** Every specifier a module names, in any form: import, export-from, dynamic import, require. Comments removed. */
function specifiers(source: string): string[] {
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
  const out: string[] = [];
  const forms = [
    /\bimport\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
    /\bexport\s+(?:type\s+)?(?:\*|\{[\s\S]*?\})\s*(?:as\s+\w+\s+)?from\s+["']([^"']+)["']/g,
    /\bimport\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of forms) {
    for (const m of code.matchAll(re)) {
      out.push(m[1] as string);
    }
  }
  return out;
}

/** The relative modules reachable from `entry` (paths under src/, no extension) and the packages they import. */
function graph(entry: string) {
  const files = new Set<string>();
  const packages = new Set<string>();
  const visit = (file: string) => {
    const rel = relative(SRC, file).replace(/\.ts$/, "");
    if (files.has(rel)) {
      return;
    }
    files.add(rel);
    for (const spec of specifiers(readFileSync(file, "utf8"))) {
      if (spec.startsWith(".")) {
        visit(resolve(dirname(file), `${spec}.ts`));
      } else {
        packages.add(spec);
      }
    }
  };
  visit(resolve(SRC, entry));
  return { files, packages };
}

describe("@wraps/template-engine/style-read", () => {
  it("is exported as a subpath pointing at the source", () => {
    expect(pkg.exports["./style-read"].default).toBe("./src/style-read.ts");
  });

  it("reaches only the Tailwind table, and no package", () => {
    const { files, packages } = graph("style-read.ts");
    expect([...files].sort()).toEqual(["style-read", "tailwind-style"]);
    expect([...packages]).toEqual([]);
  });

  it("the walker sees every import form, so the pin above can't pass by missing one", () => {
    const forms = [
      'import "./side-effect";',
      "import type { X } from './typed';",
      'import { x } from "./named";',
      'import * as t from "@babel/types";',
      'const m = await import("./dynamic");',
      'const m = require("./cjs");',
      'export { x } from "./re-export";',
      "export * from './star';",
      'export type { Y } from "./type-re-export";',
    ];
    for (const form of forms) {
      expect(specifiers(form), form).toHaveLength(1);
    }
    expect(specifiers("// import x from 'y'\n/* require('z') */")).toEqual([]);
  });

  it("reads a tree node's props through the subpath", () => {
    const props = [{ name: "className", kind: "literal", value: "p-[8px]" }];
    expect(fromSubpath(props, "padding")).toEqual({
      kind: "value",
      value: "8px",
      from: "class",
    });
  });
});
