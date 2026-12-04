/**
 * `@wraps/template-store/publish` is what the workflow worker Lambda imports
 * to record an auto-publish. It must not pull in the template engine, so its
 * module may import only @wraps/db and drizzle-orm (no relative imports,
 * which could reach ./engine or ./context).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import pkg from "../../package.json" with { type: "json" };

const PUBLISH = path.resolve(import.meta.dirname, "../publish.ts");

describe("@wraps/template-store/publish", () => {
  it("is exported as a subpath", () => {
    expect(pkg.exports["./publish"].default).toBe("./src/publish.ts");
  });

  it("imports only @wraps/db and drizzle-orm", () => {
    const specifiers = [
      ...readFileSync(PUBLISH, "utf8").matchAll(
        /^\s*(?:import|export)\b[^;]*?\bfrom\s+"([^"]+)"/gm
      ),
    ].map((m) => m[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) {
      expect(["@wraps/db", "drizzle-orm"]).toContain(specifier);
    }
  });
});
