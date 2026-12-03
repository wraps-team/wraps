// Guarantee (c): what runs in-process in the API and web (the 088 store's
// writes, 097's adapter) is bounded on its own. A closure at the size caps,
// built from the worst-case content the reviews found, must finish or fail
// fast in parse, bundleHash, sourceHash and verifyHtml.
import { describe, expect, it } from "vitest";
import {
  apply,
  bundleHash,
  LIMITS,
  type ModuleSet,
  parse,
  sourceHash,
  verifyHtml,
} from "../src/index";

// Four files at the per-file cap would pass the closure cap; a quarter each.
const PER_FILE = Math.min(LIMITS.sourceBytes, LIMITS.closureBytes / 4) - 4096;
const BOUND_MS = 5000;

function component(name: string, body: string): string {
  return `import { Section, Text } from "@react-email/components";\nexport function ${name}() {\n  return (\n    <Section>\n${body}\n    </Section>\n  );\n}\n`;
}

const fill = (unit: string, budget: number) =>
  unit.repeat(Math.floor(budget / unit.length));

// The handlebars {{else}} run (HB_IF), a long space run (leading/trailing
// run scans), many nodes, and deep nesting.
const LIBS: Record<string, string> = {
  "templates/_components/elses.tsx": component(
    "Elses",
    `<Text>{"{{/if}}{{#if a}}${fill("{{else}}", PER_FILE - 400)}"}</Text>`
  ),
  "templates/_components/spaces.tsx": component(
    "Spaces",
    `<Text>{"a${" ".repeat(PER_FILE - 400)}b"}</Text>`
  ),
  "templates/_components/nodes.tsx": component(
    "Nodes",
    fill("<Text>x</Text>\n", PER_FILE - 400)
  ),
  "templates/_components/deep.tsx": component(
    "Deep",
    `${fill("<Section>", (PER_FILE - 400) / 2)}x${fill("</Section>", (PER_FILE - 400) / 2 + 40)}`
  ),
};

const ms: ModuleSet = {
  entry: "templates/t.tsx",
  files: {
    ...LIBS,
    "templates/t.tsx": `import { Html } from "@react-email/components";\nimport { Elses } from "./_components/elses";\nimport { Spaces } from "./_components/spaces";\nimport { Nodes } from "./_components/nodes";\nimport { Deep } from "./_components/deep";\nexport default function T() { return <Html><Elses /><Spaces /><Nodes /><Deep /></Html>; }\n`,
  },
};

function timed(fn: () => unknown): number {
  const t = performance.now();
  try {
    fn();
  } catch {
    // Failing fast is bounded too; only the time matters here.
  }
  return performance.now() - t;
}

describe("in-process calls are bounded at the size caps (guarantee (c))", () => {
  it("the closure is at the caps", () => {
    const sizes = Object.values(ms.files).map((s) => s.length);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(LIMITS.sourceBytes);
    expect(sizes.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(
      LIMITS.closureBytes
    );
    expect(sizes.reduce((a, b) => a + b, 0)).toBeGreaterThan(
      LIMITS.closureBytes * 0.9
    );
  });

  it.each([
    ["parse", () => parse(ms)],
    ["bundleHash", () => bundleHash(ms)],
    ["sourceHash of every file", () => Object.values(ms.files).map(sourceHash)],
  ])(
    "%s finishes or fails fast",
    (_name, fn) => {
      expect(timed(fn)).toBeLessThan(BOUND_MS);
    },
    30_000
  );

  // parse walks only the entry's tree (library files are read for their
  // imports), so each worst-case body is also parsed as an entry of its own.
  it.each(Object.keys(LIBS))(
    "parse of %s as the entry finishes or fails fast",
    (path) => {
      const source = (LIBS[path] as string).replace(
        /export function \w+\(\)/,
        "export default function T()"
      );
      const one: ModuleSet = {
        entry: "templates/t.tsx",
        files: { "templates/t.tsx": source },
      };
      expect(source.length).toBeLessThanOrEqual(LIMITS.sourceBytes);
      let nodes = -1;
      const t = performance.now();
      try {
        nodes = parse(one).nodes.size;
      } catch (err) {
        // Only the deep file may fail, and only as a parse error (Babel's stack).
        expect(path).toContain("deep");
        expect(String(err)).toMatch(/TemplateParseError|call stack/);
      }
      expect(performance.now() - t).toBeLessThan(BOUND_MS);
      if (path.includes("nodes")) {
        expect(nodes).toBeGreaterThan(10_000);
      }
    },
    30_000
  );

  it("refuses a closure one character past the cap before parsing", () => {
    const over: ModuleSet = {
      ...ms,
      files: {
        ...ms.files,
        "templates/_components/nodes.tsx": `${ms.files["templates/_components/nodes.tsx"]}${" ".repeat(LIMITS.closureBytes)}`,
      },
    };
    const t = performance.now();
    expect(() => parse(over)).toThrow(/limit is|reaches past/);
    expect(performance.now() - t).toBeLessThan(200);
  });

  it.each([
    ["near its cap", `<p>${"<b>x</b>".repeat(LIMITS.outputBytes / 2 - 1)}</p>`],
    ["misnested", `<p>${"<div></p>".repeat(1_000_000)}</p>`],
    ["deeply nested", `${"<div>".repeat(200_000)}${"</div>".repeat(200_000)}`],
    ["all '<'", "<".repeat(LIMITS.outputBytes * 2)],
    ["over its cap", "x".repeat(LIMITS.outputBytes * 4 + 1)],
    // End tags the parser wouldn't act on (in raw text, in an attribute)
    // must not offset the nesting count (087 revision 2 gate probe).
    [
      "with </a in a head <style>, then 300k divs",
      `<!DOCTYPE html><html><head><style>${"</a".repeat(300_000)}</style></head><body>${"<div>".repeat(300_000)}</body></html>`,
    ],
    [
      "with </a in a <textarea>, then 300k divs",
      `<html><head></head><body><textarea>${"</a".repeat(300_000)}</textarea>${"<div>".repeat(300_000)}</body></html>`,
    ],
    [
      "with </a in an attribute, then 300k divs",
      `<html><head></head><body><p title="${"</a".repeat(300_000)}">${"<div>".repeat(300_000)}</p></body></html>`,
    ],
    [
      "with 200k <style> elements",
      `<html><head>${"<STYLE>a{}</style>".repeat(200_000)}</head></html>`,
    ],
  ])(
    "verifyHtml on HTML %s finishes fast",
    (_name, html) => {
      expect(timed(() => verifyHtml(html))).toBeLessThan(BOUND_MS);
    },
    30_000
  );

  describe("apply", () => {
    const base = `import { Html, Text } from "@react-email/components";\nexport default function T() { return <Html><Text>hello</Text></Html>; }\n`;
    const lines = (f: (i: number) => string) =>
      Array.from({ length: 100_000 }, (_, i) => `//${f(i)}`).join("\n");
    const big: ModuleSet = {
      entry: "templates/t.tsx",
      files: { "templates/t.tsx": `${base}${lines((i) => String(i % 2))}\n` },
    };

    it("diffs a whole-file replaceSource fast (falls back to a whole-file patch)", () => {
      const text = `${base}${lines((i) => String((i * 3) % 7))}\n`;
      const t = performance.now();
      const r = apply(big, [{ op: "replaceSource", path: big.entry, text }], {
        bundleHash: bundleHash(big),
      });
      expect(performance.now() - t).toBeLessThan(BOUND_MS);
      expect(r.moduleSet.files[big.entry]).toBe(text);
      expect(r.diffs[0]?.patch).toContain("@@ -1,");
    }, 30_000);

    it("refuses a batch that would re-parse more than LIMITS.applyParseBytes", () => {
      const text = [...parse(big).nodes.values()].find(
        (n) => n.kind === "text"
      );
      const ops = Array.from({ length: 100 }, () => ({
        op: "setText",
        id: text?.id,
        text: "x",
      }));
      const t = performance.now();
      expect(() => apply(big, ops, { bundleHash: bundleHash(big) })).toThrow(
        /re-parses more than/
      );
      expect(performance.now() - t).toBeLessThan(BOUND_MS * 2);
    }, 30_000);
  });
});
