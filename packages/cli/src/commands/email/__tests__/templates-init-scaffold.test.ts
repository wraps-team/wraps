/**
 * Regression test for the files `wraps email templates init` scaffolds.
 *
 * The welcome template and its footer component are generated as strings, so
 * nothing type-checks or renders them until a user pushes them. This writes
 * both into a temp `wraps/templates/` tree and builds and renders `welcome.tsx`
 * the way `templates push` does: esbuild bundle, then `renderTemplateWithProxy`.
 *
 * It runs against a mkdtemp directory under the CLI package's (gitignored)
 * node_modules, so esbuild can resolve react and @react-email/components the
 * way it does for a user's project. Never the tracked tree.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { findCliNodeModules } from "../../../utils/email/template-compiler.js";
import { renderTemplateWithProxy } from "../../../utils/email/template-render.js";
import {
  generateFooterComponent,
  generateWelcomeTemplate,
} from "../templates/init.js";

const SCRATCH_ROOT = resolve(__dirname, "..", "..", "..", "..", "node_modules");

let tmp: string;

beforeEach(async () => {
  tmp = await mkdtemp(join(SCRATCH_ROOT, ".wraps-templates-init-"));
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function renderScaffoldedWelcome() {
  const templatesDir = join(tmp, "wraps", "templates");
  await mkdir(join(templatesDir, "_components"), { recursive: true });
  const welcomePath = join(templatesDir, "welcome.tsx");
  await writeFile(welcomePath, generateWelcomeTemplate(), "utf-8");
  await writeFile(
    join(templatesDir, "_components", "footer.tsx"),
    generateFooterComponent(),
    "utf-8"
  );

  const { build } = await import("esbuild");
  const result = await build({
    entryPoints: [welcomePath],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node24",
    jsx: "automatic",
    nodePaths: await findCliNodeModules(),
    banner: {
      js: 'import { createRequire as __createRequire } from "node:module";\nconst require = __createRequire(import.meta.url);\n',
    },
  });

  const bundledPath = join(tmp, "welcome.mjs");
  await writeFile(bundledPath, result.outputFiles[0].text, "utf-8");
  const mod = await import(bundledPath);
  expect(typeof mod.default).toBe("function");
  return renderTemplateWithProxy(mod.default);
}

describe("templates init scaffold", () => {
  it("renders welcome.tsx with the footer's handlebars placeholders intact", async () => {
    const { html } = await renderScaffoldedWelcome();

    expect(html).toContain("{{companyName}}");
    expect(html).toContain("{{companyAddress}}");
  });
});
