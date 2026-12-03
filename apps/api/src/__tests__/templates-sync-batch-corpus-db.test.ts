/**
 * Plan 088: push the repo's template corpus (wraps/templates, 46 templates
 * when written; it grows with each monthly update email)
 * as one batch through POST /v1/templates/push/batch, with its _components
 * and brand.ts as the org's library files so the engine really compiles
 * every template. Records the compile phase and the request's wall time.
 *
 * The timing is an in-process baseline: compile is an injected dependency
 * and an isolated renderer will change it. Plan 088 stops at 10 s of compile.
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
  it("compiles every template under 10 s and writes them all in one request", async () => {
    const templates = corpus();
    expect(templates.length).toBeGreaterThanOrEqual(46);

    const t0 = performance.now();
    const prepared = await prepareCliPushes(
      templateStoreContext(
        { organizationId: ids.org, userId: ids.user, apiKeyId: null },
        "cli"
      ),
      templates
    );
    const compileMs = performance.now() - t0;
    expect(prepared.every((p) => p.outcome.ran && p.outcome.compiled)).toBe(
      true
    );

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
      `[088 batch timing] compile (in process, ${templates.length} templates): ${Math.round(compileMs)} ms; POST /push/batch wall time: ${Math.round(requestMs)} ms; templates importing a library file: ${rows.filter((r) => (r.libraryImports?.length ?? 0) > 0).length}`
    );
    expect(compileMs).toBeLessThan(10_000);
  }, 180_000);
});
