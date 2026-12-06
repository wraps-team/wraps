/**
 * Audit IP comes from one helper: no API source file reads X-Forwarded-For
 * itself, apart from the helper, the public rate limiter and the MCP header
 * forwarder. A route that parses the header on its own goes red here; use
 * `auditIp` from `lib/audit-ip.ts` instead.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(import.meta.dirname, "..");

const ALLOWED = new Set([
  "lib/audit-ip.ts",
  "middleware/public-rate-limit.ts",
  "routes/mcp.ts",
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === "__tests__" ? [] : sourceFiles(full);
    }
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")
      ? [full]
      : [];
  });
}

describe("audit IP has a single source", () => {
  it("reads X-Forwarded-For only in lib/audit-ip.ts, the public rate limiter and the MCP forwarder", () => {
    const files = sourceFiles(SRC).map((file) =>
      path.relative(SRC, file).split(path.sep).join("/")
    );
    const readers = files.filter(
      (file) =>
        !ALLOWED.has(file) &&
        /x-forwarded-for/i.test(readFileSync(path.join(SRC, file), "utf8"))
    );

    expect(readers).toEqual([]);
    // The scan reached the helper, so it is not passing on an empty walk.
    expect(files).toContain("lib/audit-ip.ts");
  });
});
