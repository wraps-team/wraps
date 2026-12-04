import type { ModuleSet } from "./types";

/** Imports a template may use (design §1.1). Anything else makes it code-only. */
export const ALLOWED_PACKAGES: ReadonlyMap<string, ReadonlySet<string> | "*"> =
  new Map<string, ReadonlySet<string> | "*">([
    ["react", "*"],
    ["@react-email/components", "*"],
    ["@wraps.dev/client", new Set(["defineBrand"])],
  ]);

function normalize(path: string): string | null {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      if (out.length === 0) {
        return null;
      }
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join("/");
}

function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

/**
 * Resolve a relative import specifier from `fromPath` to a module-set key,
 * trying the same candidates as Node/esbuild: exact, `.tsx`, `.ts`, then
 * `index.tsx` / `index.ts` inside a directory. Null when nothing matches or
 * the path climbs out of the `wraps/` root.
 */
export function resolveRelative(
  files: ModuleSet["files"],
  fromPath: string,
  specifier: string
): string | null {
  const base = normalize(`${dirname(fromPath)}/${specifier}`);
  if (base === null) {
    return null;
  }
  const candidates = [
    base,
    `${base}.tsx`,
    `${base}.ts`,
    `${base}/index.tsx`,
    `${base}/index.ts`,
  ];
  return candidates.find((c) => Object.hasOwn(files, c)) ?? null;
}

export function isRelative(specifier: string): boolean {
  return specifier.startsWith("./") || specifier.startsWith("../");
}

export function assertModuleSet(moduleSet: ModuleSet): void {
  if (!Object.hasOwn(moduleSet.files, moduleSet.entry)) {
    throw new Error(`module set has no entry file "${moduleSet.entry}"`);
  }
}
