// Writes test/__snapshots__/corpus-compiled.json from today's `compile` and
// `render` (plan 099c1). Run from packages/template-engine:
//
//   ../../node_modules/.bin/tsx test/scripts/freeze-corpus-goldens.ts
//
// With `--symbolic` it writes test/__snapshots__/corpus-variable-schema-symbolic.json
// instead (the variable schemas `compile` derives in symbolic mode), and
// leaves the golden alone.
//
// The golden is a reference for later work, so it is written only from
// unmigrated fixtures: the script refuses when anything under
// test/fixtures/corpus differs from HEAD, and refuses to replace an existing
// golden unless `--replace` is passed. `vitest -u` never touches it: the test
// reads it with `toEqual`, not `toMatchFileSnapshot`.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  buildCorpusGolden,
  corpusSymbolicSchemas,
  GOLDEN_PATH,
  SYMBOLIC_SCHEMA_PATH,
} from "../corpus-golden";
import { CORPUS } from "../helpers";

const replace = process.argv.includes("--replace");
const symbolic = process.argv.includes("--symbolic");
const path = symbolic ? SYMBOLIC_SCHEMA_PATH : GOLDEN_PATH;

if (existsSync(path) && !replace) {
  console.error(
    `${path} exists. Pass --replace only for a reviewed change to today's compile output.`
  );
  process.exit(1);
}

const dirty = execFileSync("git", ["status", "--porcelain", "--", CORPUS], {
  encoding: "utf8",
}).trim();
if (dirty) {
  console.error(
    `The corpus fixtures differ from HEAD; freeze only from committed, unmigrated fixtures:\n${dirty}`
  );
  process.exit(1);
}

const golden = symbolic
  ? await corpusSymbolicSchemas()
  : await buildCorpusGolden();
const json = `${JSON.stringify(golden, null, 2)}\n`;
mkdirSync(dirname(path), { recursive: true });
writeFileSync(path, json);
console.log(
  `${path}: ${Object.keys(golden).length} templates, sha256 ${createHash("sha256").update(json).digest("hex")}`
);
