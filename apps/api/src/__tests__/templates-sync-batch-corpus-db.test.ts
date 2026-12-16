/**
 * Plan 088: push the repo's template corpus (wraps/templates, 46 templates
 * when written; it grows with each monthly update email)
 * as one batch through POST /v1/templates/push/batch, with its _components
 * and brand.ts as the org's library files so the engine really compiles
 * every template. Records the compile phase and the request's wall time.
 *
 * The timing is an in-process baseline: compile is an injected dependency
 * and an isolated renderer will change it. Plan 088 stops at 10 s of compile.
 *
 * That 10 s is a smoke bound, not a product SLO (plan 088 set it as a stop
 * condition for its own work). It is not the production budget either:
 * `DEFAULT_COMPILE_CONCURRENCY` (packages/template-store/src/cli.ts) is chosen
 * so a 200-template push's compile phase stays under 10 s (plan 097), which
 * is 200 templates through the renderer on the wall clock. This test compiles
 * 46 templates in process and never measured that, so do not read its bound as
 * licence to relax the production one, or the reverse.
 *
 * The bound is checked against the process's CPU time, not the wall clock: compile awaits Neon reads and shares the machine with other suites, so
 * its wall time was 11 s at load 90 and 29 s at load 110, while its CPU time
 * stayed at 3.7-3.9 s across 12 runs at loads of 35-90. 10 s of CPU is about
 * 2.7x what the corpus costs, so it still catches a compile step that got
 * several times slower, such as a quadratic one, or a corpus that outgrew it.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  db,
  eq,
  template,
  templateLibraryFile,
  templateVersion,
} from "@wraps/db";
import { sourceHash } from "@wraps/template-engine";
import { prepareCliPushes } from "@wraps/template-store";
import { inArray } from "drizzle-orm";
import { Elysia } from "elysia";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  cleanupBaseOrg,
  seedBaseOrg,
} from "../(ee)/__tests__/fixtures/real-db";
import { templateStoreContext } from "../lib/template-compiler";
import { createErrorHarness } from "./error-handler-harness";

vi.mock("../middleware/rate-limit", () => ({
  rateLimitMiddleware: new Elysia(),
}));

const { templatesSyncRoutes } = await import("../routes/templates-sync");

const PREFIX = `tcorp-${crypto.randomUUID().slice(0, 8)}`;
const WRAPS = path.resolve(import.meta.dirname, "../../../../wraps");
const TEMPLATES = path.join(WRAPS, "templates");

let ids: Awaited<ReturnType<typeof seedBaseOrg>>["ids"];

function corpus() {
  return readdirSync(TEMPLATES)
    .filter((f) => f.endsWith(".tsx"))
    .sort()
    .map((f) => {
      const slug = f.replace(/\.tsx$/, "");
      const source = readFileSync(path.join(TEMPLATES, f), "utf8");
      return {
        slug: `${PREFIX}-${slug}`,
        source,
        compiledHtml: `<p>${slug}</p>`,
        compiledText: slug,
        subject: slug,
        emailType: "marketing" as const,
        variables: [],
        sourceHash: sourceHash(source),
        sesTemplateName: slug,
        cliProjectPath: `templates/${slug}.tsx`,
      };
    });
}

beforeAll(async () => {
  ids = (await seedBaseOrg(PREFIX)).ids;
  const library: Array<[string, string]> = [
    ...readdirSync(path.join(TEMPLATES, "_components")).map(
      (f): [string, string] => [
        `templates/_components/${f}`,
        readFileSync(path.join(TEMPLATES, "_components", f), "utf8"),
      ]
    ),
    ["brand.ts", readFileSync(path.join(WRAPS, "brand.ts"), "utf8")],
  ];
  await db.insert(templateLibraryFile).values(
    library.map(([p, source]) => ({
      organizationId: ids.org,
      path: p,
      source,
      sourceHash: sourceHash(source),
    }))
  );
});

afterAll(async () => {
  await db.delete(template).where(eq(template.organizationId, ids.org));
  await db
    .delete(templateLibraryFile)
    .where(eq(templateLibraryFile.organizationId, ids.org));
  await cleanupBaseOrg(PREFIX);
});

describe("POST /v1/templates/push/batch with the template corpus", () => {
  it("compiles every template under 10 s of CPU and writes them all in one request", async () => {
    const templates = corpus();
    expect(templates.length).toBeGreaterThanOrEqual(46);

    const storeContext = templateStoreContext(
      { organizationId: ids.org, userId: ids.user, apiKeyId: null },
      "cli"
    );
    const cpu0 = process.cpuUsage();
    // The engine's own 5 s deadline per compile (LIMITS.timeMs) is wall-clock
    // and starts when a compile does. Four compiles run at once, so on a
    // starved process the first four also pay the engine's first-use cost
    // (module loads, cold code) inside that deadline: every run that hit "time
    // budget of 5000 ms exceeded" failed four templates, and both whose slugs
    // were read were the first four. Compile one alone first, so that cost is
    // paid outside any concurrent deadline. Its CPU is counted below.
    const warmUp = await prepareCliPushes(storeContext, templates.slice(0, 1));
    const prepared = await prepareCliPushes(storeContext, templates);
    const compileCpu = process.cpuUsage(cpu0);
    const compileCpuMs = (compileCpu.user + compileCpu.system) / 1000;
    // Name what did not compile, and why: a bare `false` does not say whether a
    // template broke or the engine ran out of its own time budget. The warm-up
    // is listed too, labelled, so a first compile that failed is not hidden by
    // the second one succeeding.
    const notCompiled = (
      results: typeof prepared,
      from: typeof templates,
      label: string
    ) =>
      results
        .map((p, i) => ({
          label,
          slug: from[i]?.slug,
          ran: p.outcome.ran,
          compiled: p.outcome.ran && p.outcome.compiled,
          issues: p.outcome.ran ? p.outcome.issues : [],
        }))
        .filter((r) => !r.compiled);
    expect([
      ...notCompiled(warmUp, templates.slice(0, 1), "warm-up"),
      ...notCompiled(prepared, templates, "batch"),
    ]).toEqual([]);

    const { app } = createErrorHarness();
    const handler = app
      .derive(() => ({
        auth: {
          apiKeyId: null,
          organizationId: ids.org,
          userId: ids.user,
          planId: "pro",
        },
      }))
      .use(templatesSyncRoutes);
    const t1 = performance.now();
    const res = await handler.handle(
      new Request("http://localhost/v1/templates/push/batch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ templates }),
      })
    );
    const requestMs = performance.now() - t1;
    expect(res.status).toBe(200);
    expect((await res.json()).results).toHaveLength(templates.length);

    const rows = await db
      .select({
        id: template.id,
        bundleHash: template.bundleHash,
        libraryImports: template.libraryImports,
      })
      .from(template)
      .where(eq(template.organizationId, ids.org));
    expect(rows).toHaveLength(templates.length);
    expect(rows.every((r) => r.bundleHash !== null)).toBe(true);
    const versions = await db
      .select({ id: templateVersion.id })
      .from(templateVersion)
      .where(
        inArray(
          templateVersion.templateId,
          rows.map((r) => r.id)
        )
      );
    expect(versions).toHaveLength(templates.length);

    // Picked up by plans/088-evidence.md.
    console.log(
      `[088 batch timing] compile (in process, ${templates.length} templates): ${Math.round(compileCpuMs)} ms of CPU; POST /push/batch wall time: ${Math.round(requestMs)} ms; templates importing a library file: ${rows.filter((r) => (r.libraryImports?.length ?? 0) > 0).length}`
    );
    expect(compileCpuMs).toBeLessThan(10_000);
  }, 180_000);
});
