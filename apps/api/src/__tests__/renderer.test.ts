/**
 * Plan 097: the TemplateRenderer handler, run from its built bundle (the
 * artifact SST ships) in fresh child processes. Each process stands in for one
 * Lambda execution environment.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { compile, parse, verifyHtml } from "@wraps/template-engine";
import { beforeAll, describe, expect, it } from "vitest";
import {
  buildRendererBundle,
  type RendererBundle,
  runRenderer,
} from "./fixtures/renderer-bundle";

const CORPUS = path.resolve(
  import.meta.dirname,
  "../../../../packages/template-engine/test/fixtures/corpus"
);
const ORG = "org_renderer_test";

function readTree(dir: string, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      Object.assign(out, readTree(full, `${prefix}${name}/`));
    } else {
      out[`${prefix}${name}`] = readFileSync(full, "utf8");
    }
  }
  return out;
}

const corpus = readTree(CORPUS);
/** A corpus template that imports a library file, with only the files it needs. */
const WITH_FOOTER = {
  entry: "templates/activation-first-workflow.tsx",
  files: Object.fromEntries(
    Object.entries(corpus).filter(
      ([p]) =>
        p === "templates/activation-first-workflow.tsx" ||
        p.startsWith("templates/_components/") ||
        p === "brand.ts"
    )
  ),
};

/** 087 review 1, finding 1: the reviewer's chain to Function (sandbox.test.ts). */
const HOSTILE = {
  entry: "templates/t.tsx",
  files: {
    "templates/t.tsx": `import { Html, Text } from "@react-email/components";
export default function T() {
  const AP = constructor.getPrototypeOf([]);
  const FP = constructor.getPrototypeOf(() => 1);
  const F = Object.values(constructor.getOwnPropertyDescriptor(FP, "constructor")).at(0);
  const a = constructor.assign(AP, { flat: F });
  const g = [].flat("return 'PWNED_' + typeof process");
  const b = constructor.assign(AP, { some: g });
  const env = [].some();
  return (
    <Html>
      <Text>safe-before</Text>
      <Text>{env}</Text>
    </Html>
  );
}
`,
  },
};

const event = (moduleSet: unknown, organizationId = ORG) => ({
  organizationId,
  moduleSet,
  timeoutMs: 5000,
});

/** Plan 089b: the render mode's input. */
const renderEvent = (
  moduleSet: unknown,
  props: Record<string, unknown>,
  organizationId = ORG
) => ({ mode: "render", ...event(moduleSet, organizationId), props });

/** A template that prints one prop. */
const GREETING = {
  entry: "templates/g.tsx",
  files: {
    "templates/g.tsx": `import { Html, Text } from "@react-email/components";
export default function G({ name }) {
  return (
    <Html>
      <Text>Hello {name}</Text>
    </Html>
  );
}
`,
  },
};

let bundle: RendererBundle;

beforeAll(async () => {
  bundle = await buildRendererBundle();
}, 60_000);

/** Prism, loaded by the real @react-email/code-block. */
const PRISM = /prismjs|@react-email\/code-block\//;
/** Modules that hold or reach secrets, the DB or AWS. */
const SECRET_BEARING =
  /packages\/(db|auth|core|email|email-send|template-store)\/|drizzle-orm|\/pg\/|@aws-sdk|@sentry|pino/;

describe("the renderer bundle", () => {
  it("leaves Prism out: @react-email/code-block resolves to the stub", () => {
    expect(bundle.inputs.filter((p) => PRISM.test(p))).toEqual([]);
    expect(bundle.inputs).toContain("src/lib/code-block-stub.ts");
    // Picked up by plans/097-evidence.md.
    console.log(`[097 renderer bundle] ${bundle.bytes} bytes`);
  });

  it("carries no DB, AWS SDK, logger or other secret-bearing module", () => {
    expect(bundle.inputs.filter((p) => SECRET_BEARING.test(p))).toEqual([]);
    // From apps/api: only the handler, the protocol file and the stub.
    expect(bundle.inputs.filter((p) => p.startsWith("src/")).sort()).toEqual([
      "src/lib/code-block-stub.ts",
      "src/lib/renderer-protocol.ts",
      "src/renderer.ts",
    ]);
  });
});

describe("TemplateRenderer handler", () => {
  it("compiles a valid set, with output the API's verifier accepts", async () => {
    const run = await runRenderer(bundle, [
      { event: event(WITH_FOOTER), tenantId: ORG },
    ]);
    expect(run.code).toBe(0);
    const result = run.results[0]?.result as {
      compiledHtml: string;
      issues: unknown[];
      codeOnly: boolean;
    };
    expect(result.issues).toEqual([]);
    expect(result.codeOnly).toBe(false);
    expect(result.compiledHtml).toContain("<html");
    expect(verifyHtml(result.compiledHtml)).toEqual([]);
    // The code-block stub changes nothing a template can produce.
    expect(result).toEqual(
      JSON.parse(JSON.stringify(await compile(WITH_FOOTER)))
    );
  }, 60_000);

  it("starts with no SST_* variables and deletes the AWS credential variables at init", async () => {
    const run = await runRenderer(
      bundle,
      [{ event: event(WITH_FOOTER), tenantId: ORG }],
      {
        AWS_ACCESS_KEY_ID: "AKIAEXAMPLE",
        AWS_SECRET_ACCESS_KEY: "secret",
        AWS_SESSION_TOKEN: "token",
      }
    );
    expect(run.loaded?.credentials).toEqual([]);
    expect(run.loaded?.sst).toEqual([]);
    expect(run.code).toBe(0);
  }, 60_000);

  it("refuses an oversize set without compiling it", async () => {
    const files: Record<string, string> = { "templates/t.tsx": "x" };
    for (let i = 0; i < 50; i++) {
      files[`lib/f${i}.ts`] = "export const x = 1;";
    }
    const big = {
      entry: "templates/t.tsx",
      files: { "templates/t.tsx": "a".repeat(1_000_001) },
    };
    const run = await runRenderer(bundle, [
      { event: event({ entry: "templates/t.tsx", files }), tenantId: ORG },
      { event: event(big), tenantId: ORG },
      { event: { ...event(WITH_FOOTER), timeoutMs: 20_000 }, tenantId: ORG },
    ]);
    expect(run.code).toBe(0);
    for (const r of run.results) {
      expect(r.result).toEqual({
        error: expect.stringMatching(/^invalid input/),
      });
    }
  }, 60_000);

  it("returns issues for a hostile template, not a crash", async () => {
    const run = await runRenderer(bundle, [
      { event: event(HOSTILE), tenantId: ORG },
    ]);
    expect(run.code).toBe(0);
    const result = run.results[0]?.result as {
      compiledHtml: string;
      issues: unknown[];
    };
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.compiledHtml).not.toContain("PWNED");
  }, 60_000);

  it("refuses a payload whose organizationId isn't the invocation's tenant", async () => {
    const run = await runRenderer(bundle, [
      { event: event(WITH_FOOTER, "org_other"), tenantId: ORG },
      { event: event(WITH_FOOTER) },
    ]);
    expect(run.code).toBe(0);
    for (const r of run.results) {
      expect(r.result).toEqual({
        error: "organizationId does not match the invocation's tenant",
      });
    }
  }, 60_000);

  it("compiles without a tenant id on a single-tenant (self-host) renderer", async () => {
    const run = await runRenderer(bundle, [{ event: event(WITH_FOOTER) }], {
      TEMPLATE_RENDERER_ISOLATION: "none",
    });
    expect(run.code).toBe(0);
    expect(run.results[0]?.result).toMatchObject({
      issues: [],
      codeOnly: false,
    });
  }, 60_000);

  it("exits, returning nothing, when a built-in changed during a call", async () => {
    const run = await runRenderer(bundle, [
      { event: event(WITH_FOOTER), tenantId: ORG },
      { event: event(WITH_FOOTER), tenantId: ORG, pollute: true },
      { event: event(WITH_FOOTER), tenantId: ORG },
    ]);
    expect(run.results).toHaveLength(1);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("Array.prototype changed during a compile");
  }, 60_000);

  it("recycles the environment before doing any work once RSS passes the cap", async () => {
    const run = await runRenderer(
      bundle,
      [{ event: event(WITH_FOOTER), tenantId: ORG }],
      { RENDERER_RSS_LIMIT_MB: "1" }
    );
    expect(run.results).toHaveLength(0);
    expect(run.code).toBe(75);
    expect(run.stderr).toContain("recycling the environment");
  }, 60_000);

  describe("render mode (plan 089b)", () => {
    it("renders with the props and returns html, text and issues only", async () => {
      const run = await runRenderer(bundle, [
        { event: renderEvent(GREETING, { name: "Ada" }), tenantId: ORG },
        // The same environment still compiles an input with no mode key.
        { event: event(GREETING), tenantId: ORG },
      ]);
      expect(run.code).toBe(0);
      const rendered = run.results[0]?.result as Record<string, unknown>;
      expect(Object.keys(rendered).sort()).toEqual(["html", "issues", "text"]);
      expect(rendered.issues).toEqual([]);
      expect(rendered.html).toContain("Hello <!-- -->Ada");
      expect(rendered.text).toContain("Hello Ada");
      expect(verifyHtml(rendered.html as string, { stage: "source" })).toEqual(
        []
      );
      expect(run.results[1]?.result).toMatchObject({
        codeOnly: false,
        compiledHtml: expect.stringContaining("{{name}}"),
      });
    }, 60_000);

    it("returns issues and no html for a hostile template, not a crash", async () => {
      const run = await runRenderer(bundle, [
        { event: renderEvent(HOSTILE, {}), tenantId: ORG },
      ]);
      expect(run.code).toBe(0);
      const result = run.results[0]?.result as {
        html: string;
        issues: unknown[];
      };
      expect(result.issues.length).toBeGreaterThan(0);
      expect(result.html).not.toContain("PWNED");
    }, 60_000);

    it("refuses a render without props, and one for another tenant", async () => {
      const { props: _props, ...noProps } = renderEvent(GREETING, {});
      const run = await runRenderer(bundle, [
        { event: noProps, tenantId: ORG },
        { event: renderEvent(GREETING, {}, "org_other"), tenantId: ORG },
      ]);
      expect(run.code).toBe(0);
      expect(run.results.map((r) => r.result)).toEqual([
        { error: "invalid input: props invalid_type" },
        { error: "organizationId does not match the invocation's tenant" },
      ]);
    }, 60_000);

    it("exits, returning nothing, when a built-in changed during a render", async () => {
      const run = await runRenderer(bundle, [
        { event: renderEvent(GREETING, {}), tenantId: ORG, pollute: true },
        { event: renderEvent(GREETING, {}), tenantId: ORG },
      ]);
      expect(run.results).toHaveLength(0);
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("Array.prototype changed during a render");
    }, 60_000);
  });

  describe("render mode with node ids (plan 091a)", () => {
    const ID_ATTR = /data-node-id="([^"]*)"/g;

    it("puts the entry's parse ids on its elements only when nodeIds is true", async () => {
      const run = await runRenderer(bundle, [
        {
          event: { ...renderEvent(WITH_FOOTER, {}), nodeIds: true },
          tenantId: ORG,
        },
        // The same environment, next call: nothing carries over.
        { event: renderEvent(WITH_FOOTER, {}), tenantId: ORG },
        {
          event: { ...renderEvent(WITH_FOOTER, {}), nodeIds: false },
          tenantId: ORG,
        },
      ]);
      expect(run.code).toBe(0);
      const [withIds, plain, off] = run.results.map(
        (r) => r.result as { html: string; text: string; issues: unknown[] }
      );
      expect(withIds?.issues).toEqual([]);
      const known = new Set(parse(WITH_FOOTER).nodes.keys());
      const ids = [...(withIds?.html ?? "").matchAll(ID_ATTR)].map((m) => m[1]);
      expect(ids.length).toBeGreaterThan(5);
      expect(ids.filter((id) => !known.has(id as string))).toEqual([]);
      expect(
        verifyHtml(withIds?.html ?? "", { stage: "source", nodeIds: known })
      ).toEqual([]);
      // Ids are the only difference.
      expect(withIds?.html.replace(/ data-node-id="[^"]*"/g, "")).toBe(
        plain?.html
      );
      expect(plain?.html).not.toContain("data-node-id");
      expect(off).toEqual(plain);
    }, 60_000);

    it("refuses a nodeIds that isn't a boolean", async () => {
      const run = await runRenderer(bundle, [
        {
          event: { ...renderEvent(GREETING, {}), nodeIds: "yes" },
          tenantId: ORG,
        },
      ]);
      expect(run.results.map((r) => r.result)).toEqual([
        { error: "invalid input: nodeIds invalid_type" },
      ]);
    }, 60_000);

    it("refuses nodeIds on a compile input (the compile schema stays strict)", async () => {
      const run = await runRenderer(bundle, [
        { event: { ...event(WITH_FOOTER), nodeIds: true }, tenantId: ORG },
      ]);
      expect(run.results.map((r) => r.result)).toEqual([
        { error: "invalid input: (root) unrecognized_keys" },
      ]);
    }, 60_000);
  });
});
