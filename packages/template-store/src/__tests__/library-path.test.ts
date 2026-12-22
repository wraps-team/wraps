/**
 * `validateLibraryPath` against the shared table (`library-paths.json`),
 * which the CLI's copy of the function is tested against too.
 */
import { describe, expect, it } from "vitest";
import { validateLibraryPath } from "../library-path";
import table from "./library-paths.json" with { type: "json" };

describe("validateLibraryPath", () => {
  it.each(table.valid)("accepts $path ($why)", ({ path }) => {
    expect(validateLibraryPath(path)).toEqual({ ok: true });
  });

  it.each(table.invalid)("refuses $path: $rule ($why)", ({ path, rule }) => {
    const result = validateLibraryPath(path);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.rule).toBe(rule);
  });

  it("covers every rule in the table", () => {
    expect(new Set(table.invalid.map((r) => r.rule))).toEqual(
      new Set([
        "segment",
        "node_modules",
        "length",
        "extension",
        "config",
        "template",
      ])
    );
  });

  it("gives a reason a person can act on", () => {
    const result = validateLibraryPath("templates/welcome.tsx");
    expect(result).toEqual({
      ok: false,
      rule: "template",
      reason:
        "templates/welcome.tsx is a template entry, not a library file (name it templates/_welcome.tsx or move it out of templates/)",
    });
  });
});
