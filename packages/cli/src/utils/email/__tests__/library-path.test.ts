/**
 * The CLI's `validateLibraryPath` against the table the template store's copy
 * of the function is tested with, so the two can't drift.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { validateLibraryPath } from "../library-path.js";

const table = JSON.parse(
  readFileSync(
    join(
      import.meta.dirname,
      "../../../../../template-store/src/__tests__/library-paths.json"
    ),
    "utf-8"
  )
) as {
  valid: Array<{ path: string; why: string }>;
  invalid: Array<{ path: string; rule: string; why: string }>;
};

describe("validateLibraryPath", () => {
  it.each(table.valid)("accepts $path ($why)", ({ path }) => {
    expect(validateLibraryPath(path)).toEqual({ ok: true });
  });

  it.each(table.invalid)("refuses $path: $rule ($why)", ({ path, rule }) => {
    const result = validateLibraryPath(path);
    expect(result.ok === false && result.rule).toBe(rule);
  });

  it("gives a reason a person can act on", () => {
    expect(validateLibraryPath("templates/welcome.tsx")).toEqual({
      ok: false,
      rule: "template",
      reason:
        "templates/welcome.tsx is a template entry, not a library file (name it templates/_welcome.tsx or move it out of templates/)",
    });
  });
});
