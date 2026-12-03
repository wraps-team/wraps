import { importClosure } from "./parse";
import { sha256Hex } from "./sha256";
import type { ModuleSet } from "./types";

/** SHA-256 hex of the text's UTF-8 bytes. `template.sourceHash` is this over the entry file. */
export function sourceHash(text: string): string {
  return sha256Hex(text);
}

/**
 * Design §1.4: changes when the entry or any library file it imports changes.
 *
 * Format (a persisted contract, pinned by a test vector in test/hash.test.ts):
 * sha256 hex over the UTF-8 string
 *
 *   `${sourceHash(entry)}\n${path1}:${sourceHash(file1)}\n${path2}:${sourceHash(file2)}...`
 *
 * where `path1, path2, ...` are the import closure's module-set paths
 * (entry excluded) sorted by code unit (`Array.prototype.sort`). With no
 * imports it is sha256 of the entry hash alone.
 */
export function bundleHash(moduleSet: ModuleSet): string {
  const closure = importClosure(moduleSet);
  return bundleHashOf(moduleSet, closure.libraryImports);
}

export function bundleHashOf(
  moduleSet: ModuleSet,
  libraryImports: readonly string[]
): string {
  const lines = [sourceHash(moduleSet.files[moduleSet.entry] as string)];
  for (const path of [...libraryImports].sort()) {
    lines.push(`${path}:${sourceHash(moduleSet.files[path] as string)}`);
  }
  return sha256Hex(lines.join("\n"));
}
