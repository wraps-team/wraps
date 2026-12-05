import { globSync } from "node:fs";
import { resolve } from "node:path";

const appDir = resolve(__dirname, "..", "app");

/** Every real route on disk, `/foo/bar` form — same shape sitemap.test.ts uses. */
export function pageRoutes(): Set<string> {
  return new Set(
    globSync("**/page.tsx", { cwd: appDir }).map(
      (file) => `/${file.replace(/\/page\.tsx$/, "")}`
    )
  );
}
