// Where the harness reads and writes. Everything it writes goes under .out/, which git ignores: it holds a login.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const CANVAS = dirname(dirname(fileURLToPath(import.meta.url)));
/** The checkout under test: the one this file is in. */
export const ROOT = join(CANVAS, "..", "..", "..");
export const WEB = join(ROOT, "apps", "web");
export const API = join(ROOT, "apps", "api");
export const OUT = join(CANVAS, ".out");
export const SCENARIO_DIR = join(CANVAS, "scenarios");
export const FIXTURES = join(CANVAS, "fixtures");

export const outFile = (name) => join(OUT, name);

export function ensureOut() {
  mkdirSync(OUT, { recursive: true });
}

/** The fixture's source. Kept as .tsx.txt so no formatter changes what the checks load. */
export const fixture = (name) =>
  readFileSync(join(FIXTURES, `${name}.tsx.txt`), "utf8");

export function readJson(name) {
  try {
    return JSON.parse(readFileSync(outFile(name), "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

export function writeJson(name, value) {
  ensureOut();
  writeFileSync(outFile(name), `${JSON.stringify(value, null, 2)}\n`);
}
