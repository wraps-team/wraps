import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// The dashboard's import dialog and `wraps contacts import` decide which
// header names are contact fields and which become custom properties, each
// from its own list. A header one of them maps and the other does not is the
// same file importing two different ways (a column that sets a status from
// one, and becomes a property from the other). Nothing but this test ties the
// two lists together.
//
// The lists are read from the source text rather than imported: importing the
// CLI's command file pulls in its whole dependency tree, which needs built
// workspace packages that this suite does not build.

const ROOT = resolve(import.meta.dirname, "..");

const DASHBOARD = "apps/web/src/lib/csv-column-mapping.ts";
const CLI = "packages/cli/src/commands/contacts/bulk.ts";

/** The `KNOWN_COLUMNS` object literal of a file, as field -> sorted aliases. */
function knownColumns(path: string): Record<string, string[]> {
  const source = readFileSync(resolve(ROOT, path), "utf-8");
  const start = source.search(/const KNOWN_COLUMNS[^=]*=\s*\{/);
  if (start === -1) {
    throw new Error(`${path} has no KNOWN_COLUMNS`);
  }
  const open = source.indexOf("{", source.indexOf("=", start));
  const end = source.indexOf("\n}", open);
  const body = source
    .slice(open, end + 2)
    .replace(/\/\/.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  // The literal holds only string arrays, so it is plain JSON after unquoting
  // the keys and dropping trailing commas.
  const json = body.replace(/(\w+):/g, '"$1":').replace(/,(\s*[\]}])/g, "$1");
  const parsed = JSON.parse(json) as Record<string, string[]>;
  return Object.fromEntries(
    Object.entries(parsed)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([field, aliases]) => [field, [...aliases].sort()])
  );
}

describe("CSV column aliases", () => {
  it("reads both lists, and they are not empty", () => {
    for (const path of [DASHBOARD, CLI]) {
      expect(Object.keys(knownColumns(path)), path).toContain("email");
    }
  });

  it("names the same fields with the same aliases in the dashboard and the CLI", () => {
    expect(knownColumns(CLI)).toEqual(knownColumns(DASHBOARD));
  });
});
