import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// `wraps contacts import` checks a file's email statuses before it sends
// anything, and warns when a skipped contact keeps getting mail. The published
// CLI does not import `@wraps/db`, so it has its own copy of the statuses and
// of which ones are sendable. A status missing from the copy is called invalid
// by `--dry-run` while the API accepts it, and a wrong "sendable" makes the
// warning lie. Nothing but this test ties the copies to the schema.
//
// Read from the source text for the same reason as csv-column-aliases.test.ts:
// this suite does not build workspace packages.

const ROOT = resolve(import.meta.dirname, "..");

const SCHEMA = "packages/db/src/schema/contacts.ts";
const CLI = "packages/cli/src/commands/contacts/bulk.ts";

/** The text between the brackets of `const <name> ... = [` or `= {`. */
function literalBody(path: string, name: string): string {
  const source = readFileSync(resolve(ROOT, path), "utf-8");
  const match = source.match(
    new RegExp(`const ${name}\\b[^=]*=\\s*(?:\\[([^\\]]*)\\]|\\{([^}]*)\\})`)
  );
  const body = match?.[1] ?? match?.[2];
  if (body === undefined) {
    throw new Error(`${path} has no ${name}`);
  }
  return body.replace(/\/\/.*$/gm, "");
}

const strings = (path: string, name: string) =>
  [...literalBody(path, name).matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();

const schemaSendable = () =>
  [...literalBody(SCHEMA, "EMAIL_STATUS_SENDABLE").matchAll(/(\w+):\s*true/g)]
    .map((m) => m[1])
    .sort();

describe("the CLI's email statuses", () => {
  it("reads the schema's lists, and they are not empty", () => {
    expect(strings(SCHEMA, "EMAIL_STATUSES")).toContain("unsubscribed");
    expect(schemaSendable()).toContain("active");
  });

  it("are the schema's", () => {
    expect(strings(CLI, "EMAIL_STATUSES")).toEqual(
      strings(SCHEMA, "EMAIL_STATUSES")
    );
  });

  it("count the same statuses as sendable", () => {
    expect(strings(CLI, "MAILABLE_EMAIL_STATUSES")).toEqual(schemaSendable());
  });
});
