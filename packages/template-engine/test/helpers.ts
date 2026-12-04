// Test-only helpers. The esbuild reference lives here, never in src/.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { render } from "@react-email/render";
import { build } from "esbuild";
import type { ModuleSet } from "../src/types";

export const FIXTURES = resolve(import.meta.dirname, "fixtures");
export const CORPUS = join(FIXTURES, "corpus");

/**
 * With CORPUS_TABLE set, write a test report to
 * node_modules/.cache/template-engine-reports/<name>.json (vitest hides the
 * console output of passing tests in some reporters) and return its path.
 */
export function writeReport(name: string, data: unknown): string | null {
  if (!process.env.CORPUS_TABLE) {
    return null;
  }
  const dir = resolve(
    import.meta.dirname,
    "../node_modules/.cache/template-engine-reports"
  );
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${name}.json`);
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
  return path;
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFiles(p));
    } else if (/\.(tsx|ts)$/.test(entry.name)) {
      out.push(p);
    }
  }
  return out;
}

/** Every .ts/.tsx file under `root`, keyed by path relative to it (the `wraps/` layout). */
export function loadFiles(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const p of listFiles(root)) {
    files[relative(root, p)] = readFileSync(p, "utf8");
  }
  return files;
}

export function corpusTemplates(): string[] {
  return readdirSync(join(CORPUS, "templates"))
    .filter((f) => f.endsWith(".tsx"))
    .sort()
    .map((f) => `templates/${f}`);
}

export function moduleSetFor(root: string, entry: string): ModuleSet {
  return { entry, files: loadFiles(root) };
}

const REF_DIR = resolve(
  import.meta.dirname,
  "../node_modules/.cache/template-engine-ref"
);
let counter = 0;

export type Reference = {
  html: string;
  text: string;
  accessed: Set<string>;
  exports: Record<string, unknown>;
};

/**
 * What the CLI does (packages/cli push.ts): bundle with esbuild so local
 * imports are inlined, import the bundle, render with tracking Proxy props.
 */
export async function esbuildReference(
  moduleSet: ModuleSet,
  root: string
): Promise<Reference> {
  const result = await build({
    stdin: {
      contents: moduleSet.files[moduleSet.entry] as string,
      resolveDir: join(root, moduleSet.entry, ".."),
      sourcefile: moduleSet.entry,
      loader: "tsx",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    jsx: "automatic",
    external: [
      "react",
      "react/jsx-runtime",
      "@react-email/components",
      "@react-email/render",
    ],
  });
  mkdirSync(REF_DIR, { recursive: true });
  counter += 1;
  const file = join(REF_DIR, `ref-${process.pid}-${counter}.mjs`);
  writeFileSync(file, result.outputFiles[0]?.text ?? "");
  const mod = (await import(pathToFileURL(file).href)) as Record<
    string,
    unknown
  >;
  const accessed = new Set<string>();
  const props = new Proxy(
    {},
    {
      get: (_t, p) => {
        if (typeof p === "symbol") {
          return;
        }
        accessed.add(String(p));
        return `{{${String(p)}}}`;
      },
    }
  );
  const element = (mod.default as (p: unknown) => Parameters<typeof render>[0])(
    props
  );
  const html = await render(element);
  const text = await render(element, { plainText: true });
  return { html, text, accessed, exports: mod };
}
