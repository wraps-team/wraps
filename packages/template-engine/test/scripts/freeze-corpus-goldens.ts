// Writes test/__snapshots__/corpus-compiled.json from today's `compile` and
// `render` (plan 099c1). Run from packages/template-engine:
//
//   ../../node_modules/.bin/tsx test/scripts/freeze-corpus-goldens.ts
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
import { buildCorpusGolden, GOLDEN_PATH } from "../corpus-golden";
import { CORPUS } from "../helpers";

const replace = process.argv.includes("--replace");

if (existsSync(GOLDEN_PATH) && !replace) {
  console.error(
    `${GOLDEN_PATH} exists. Pass --replace only for a reviewed change to today's compile output.`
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

const golden = await buildCorpusGolden();
const json = `${JSON.stringify(golden, null, 2)}\n`;
mkdirSync(dirname(GOLDEN_PATH), { recursive: true });
writeFileSync(GOLDEN_PATH, json);
console.log(
  `${GOLDEN_PATH}: ${Object.keys(golden).length} templates, sha256 ${createHash("sha256").update(json).digest("hex")}`
);
