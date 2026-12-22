// Guarantee (c): what runs in-process in the API and web (the 088 store's
// writes, 097's adapter) is bounded on its own. A closure at the size caps,
// built from the worst-case content the reviews found, must finish or fail
// fast in parse, bundleHash, sourceHash and verifyHtml.
import { parse as parseBabel } from "@babel/parser";
import { describe, expect, it } from "vitest";
import { bareUnguardedNames } from "../src/handlebars-rule";
import {
  apply,
  bundleHash,
  LIMITS,
  type ModuleSet,
  migrateVariables,
  parse,
  parseInline,
  readStyles,
  sourceHash,
  verifyHtml,
} from "../src/index";
import { applyPatches } from "../src/inline/plan";
import { VERIFY_CAPS } from "../src/verify";

// Four files at the per-file cap would pass the closure cap; a quarter each.
const PER_FILE = Math.min(LIMITS.sourceBytes, LIMITS.closureBytes / 4) - 4096;
// Timing (087 review 4, finding 5; 139b): every bound here is CPU time (user +
// system, from `process.cpuUsage`), never the wall clock. A machine running
// other suites gives this process a fraction of a core, which stretches wall
// time several times over (a 15 MB verifyHtml measured 4.6 s of CPU and
// 16-32 s of wall at load 85) and leaves CPU time about the same. So the
// bound reads "this work costs under 20 s of CPU", which is what a regression
// to the 50 s+ of 087's reds would break, and holds at any load. The cases that
// do real work at a cap also assert how their CPU time grows (`scales`), which
// catches a quadratic step on any machine.
const BOUND_MS = 20_000;
// Vitest's test timeout cannot interrupt synchronous work: it only reports
// after the call returns. Here it is not a bound on anything; it just has to
// outlast the wall time a loaded machine needs for the CPU the case costs
// (up to ~30 s of CPU for the 3M cases, at a tenth of a core).
const WALL_ALLOWANCE_MS = 600_000;

/** CPU time (user + system) this process has used, in ms. */
function cpuNow(): number {
  const used = process.cpuUsage();
  return (used.user + used.system) / 1000;
}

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

const SAMPLES = 9;

/**
 * Times `run` on the input at full size and at an eighth, interleaved
 * (eighth, full, eighth, ...), with a collection before each sample, and
 * keeps the fastest of each: load only adds time, so the minimum is the best
 * estimate on a busy CI runner, and interleaving keeps a burst of load from
 * landing on one size only. Both checks are on CPU time (user + system: it
 * counts GC and helper threads but not the time a busy machine spends on other
 * processes): the full run's under `bound` ms, and under `ratio` x the
 * eighth's, plus 100 ms of noise. On 8x the input, linear work grows about
 * 8x and a quadratic step about 64x; the limit of 24 sits between them with
 * room for the cache bump of big inputs. Returns the last full run's result.
 */
function scales<I, R>(
  prepare: (scale: number) => I,
  run: (input: I) => R,
  ratio = 24,
  bound = BOUND_MS
): R {
  const small = prepare(0.125);
  const big = prepare(1);
  let eighth = Number.POSITIVE_INFINITY;
  let full = Number.POSITIVE_INFINITY;
  let result: R | undefined;
  for (let k = 0; k < SAMPLES; k++) {
    const isFull = k % 2 === 1;
    // A collection between samples keeps the previous sample's garbage (the
    // full-size runs leave tens of MB) from being collected inside the next.
    globalThis.gc?.();
    const cpu = process.cpuUsage();
    const r = run(isFull ? big : small);
    const used = process.cpuUsage(cpu);
    const cpuMs = (used.user + used.system) / 1000;
    if (isFull) {
      full = Math.min(full, cpuMs);
      result = r;
    } else {
      eighth = Math.min(eighth, cpuMs);
    }
  }
  // biome-ignore lint/suspicious/noMisplacedAssertion: only called inside tests
  expect(full, "scales: cpu bound").toBeLessThan(bound);
  // biome-ignore lint/suspicious/noMisplacedAssertion: only called inside tests
  expect(full, "scales: cpu ratio").toBeLessThan(ratio * eighth + 100);
  return result as R;
}

/** The CPU time `fn` takes, in ms. */
function timed(fn: () => unknown): number {
  const t = cpuNow();
  try {
    fn();
  } catch {
    // Failing fast is bounded too; only the time matters here.
  }
  return cpuNow() - t;
}

// Without --expose-gc (vitest.config.ts) `scales` skips its collections and
// the fix quietly loses half its effect, so a lost flag fails here.
it("runs with --expose-gc, which scales() needs", () => {
  expect(typeof globalThis.gc).toBe("function");
});

// The ratio failure only: the CPU-bound failure has a different message.
const CPU_RATIO_FAILURE = /scales: cpu ratio/;

// `scales` is the guarantee's detector, so it is tested: a quadratic step must
// fail it and linear work must pass, whatever the machine is doing.
describe("scales tells quadratic work from linear", () => {
  const linear = (len: number) => {
    let acc = 0;
    for (let i = 0; i < len; i++) {
      acc += i % 2;
    }
    return acc;
  };
  const quadratic = (len: number) => {
    let acc = 0;
    for (let i = 0; i < len; i++) {
      for (let j = 0; j < len; j++) {
        acc += j % 2;
      }
    }
    return acc;
  };

  it(
    "fails a nested loop over the input length",
    () => {
      expect(() => scales((f) => Math.round(45_000 * f), quadratic)).toThrow(
        CPU_RATIO_FAILURE
      );
    },
    WALL_ALLOWANCE_MS
  );

  it(
    "passes a single loop over the input length",
    () => {
      expect(scales((f) => Math.round(800_000_000 * f), linear)).toBe(
        400_000_000
      );
    },
    WALL_ALLOWANCE_MS
  );

  // The absolute bound is CPU time: linear work that costs more CPU than the
  // bound fails it ...
  it(
    "fails linear work whose CPU time passes the bound",
    () => {
      expect(() =>
        scales((f) => Math.round(200_000_000 * f), linear, 24, 5)
      ).toThrow(/scales: cpu bound/);
    },
    WALL_ALLOWANCE_MS
  );

  // ... and time spent waiting for a core is not CPU time, so a machine that
  // gives the process a sliver of a core (simulated here by blocking, with
  // the CPU idle, for 150 ms a call) does not fail it.
  it(
    "passes work that is slow on the wall clock but cheap in CPU",
    () => {
      const stall = new Int32Array(new SharedArrayBuffer(4));
      const t = performance.now();
      scales(
        (f) => f,
        (f) => {
          Atomics.wait(stall, 0, 0, 150);
          return f;
        },
        24,
        50
      );
      expect(performance.now() - t).toBeGreaterThan(9 * 150 - 1);
    },
    WALL_ALLOWANCE_MS
  );
});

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
    WALL_ALLOWANCE_MS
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
      const t = cpuNow();
      try {
        nodes = parse(one).nodes.size;
      } catch (err) {
        // The deep file fails Babel's stack, and the nodes file passes
        // LIMITS.jsxNodes; both as a TemplateParseError.
        expect(path).toMatch(/deep|nodes/);
        expect(String(err)).toMatch(/TemplateParseError|call stack/);
      }
      expect(cpuNow() - t).toBeLessThan(BOUND_MS);
      if (path.includes("nodes")) {
        // 33k nodes: past LIMITS.jsxNodes, refused before any id is built.
        expect(nodes).toBe(-1);
      }
    },
    WALL_ALLOWANCE_MS
  );

  // ids are as long as a node's depth (087 review 3, finding 3).
  const tree = (depth: number, leaves: number) =>
    `import { Html } from "@react-email/components";\nexport default function T() {\n  return <Html>${"<b>".repeat(depth)}${"<b/>".repeat(leaves)}${"</b>".repeat(depth)}</Html>;\n}\n`;

  it(
    "parses at the JSX caps (126 nested <b> over 19.8k leaves) fast, and linearly",
    () => {
      // `scales` returns the full-size run's result.
      const { count, chars } = scales(
        (f): ModuleSet => ({
          entry: "templates/t.tsx",
          files: { "templates/t.tsx": tree(126, Math.round(19_800 * f)) },
        }),
        (one) => {
          const doc = parse(one);
          let ids = 0;
          for (const n of doc.nodes.values()) {
            ids += n.id.length;
          }
          return { count: doc.nodes.size, chars: ids };
        }
      );
      expect(count).toBeGreaterThan(19_000);
      // About 19.8k ids of about 2 x 127 characters.
      expect(chars).toBeLessThan(LIMITS.jsxNodes * (2 * LIMITS.jsxDepth + 8));
    },
    WALL_ALLOWANCE_MS
  );

  it.each([
    [
      "deeper than LIMITS.jsxDepth",
      tree(LIMITS.jsxDepth + 1, 1),
      /JSX nests deeper than 128/,
    ],
    [
      "more than LIMITS.jsxNodes",
      tree(1, LIMITS.jsxNodes + 1),
      /more than 20000 nodes/,
    ],
    [
      "1000 nested <b> over 120k leaves (finding 3)",
      tree(1000, 120_000),
      /JSX nests deeper than 128/,
    ],
  ])(
    "refuses a tree %s, fast",
    (_name, source, message) => {
      const one: ModuleSet = {
        entry: "templates/t.tsx",
        files: { "templates/t.tsx": source },
      };
      const t = cpuNow();
      expect(() => parse(one)).toThrow(message);
      expect(cpuNow() - t).toBeLessThan(BOUND_MS);
    },
    WALL_ALLOWANCE_MS
  );

  // The file count (087 review 3, finding 4).
  const manyFiles = (count: number): ModuleSet => {
    const files: Record<string, string> = {};
    let entry = "";
    for (let i = 1; i < count; i++) {
      files[`templates/_/f${i}.tsx`] = "";
      entry += `import "./_/f${i}";\n`;
    }
    files["templates/t.tsx"] =
      `${entry}export default function T() { return null; }\n`;
    return { entry: "templates/t.tsx", files };
  };

  it("parses a closure of LIMITS.closureFiles files fast", () => {
    let imports = 0;
    const ms = timed(() => {
      imports = parse(manyFiles(LIMITS.closureFiles)).libraryImports.length;
    });
    expect(ms).toBeLessThan(BOUND_MS);
    expect(imports).toBe(LIMITS.closureFiles - 1);
  });

  it("refuses one file past LIMITS.closureFiles before parsing it", () => {
    expect(() => parse(manyFiles(LIMITS.closureFiles + 1))).toThrow(
      /past 256 files/
    );
  });

  it(
    "refuses 20k empty files fast",
    () => {
      const t = cpuNow();
      expect(() => parse(manyFiles(20_000))).toThrow(/past 256 files/);
      expect(cpuNow() - t).toBeLessThan(BOUND_MS);
    },
    WALL_ALLOWANCE_MS
  );

  it("refuses a closure one character past the cap before parsing", () => {
    const over: ModuleSet = {
      ...ms,
      files: {
        ...ms.files,
        "templates/_components/nodes.tsx": `${ms.files["templates/_components/nodes.tsx"]}${" ".repeat(LIMITS.closureBytes)}`,
      },
    };
    const t = cpuNow();
    expect(() => parse(over)).toThrow(/limit is|reaches past/);
    expect(cpuNow() - t).toBeLessThan(BOUND_MS);
  });

  // Every input passes verifyHtml's early exits (a doctype, allowed tags
  // only) unless the case is about that exit, so parse5 really builds the
  // tree; each asserts the refusal it expects, so a case can't pass by
  // stopping early for another reason (087 review 3, findings 2 and 9).
  const DOCTYPE =
    '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">';
  const doc = (body: string, head = "") =>
    `${DOCTYPE}<html dir="ltr" lang="en"><head>${head}</head><body>${body}</body></html>`;
  const repeatTo = (unit: string, budget = 15_500_000) =>
    unit.repeat(Math.floor(budget / unit.length));
  const n = (count: number, scale: number) => Math.round(count * scale);
  it.each([
    // At the caps, accepted: the most work verifyHtml does on input it passes.
    // Each is a builder of the input at a scale, and is timed at 1 and 0.125.
    [
      "at the size and node caps (24.9k <p> of 620 characters)",
      (f: number) => doc(`<p>${"x".repeat(620)}</p>`.repeat(n(24_900, f))),
      null,
    ],
    [
      "at the depth and tag caps (99k stray end tags at depth 62)",
      (f: number) =>
        doc(`${"<span>".repeat(62)}${"</b>".repeat(n(99_000, f))}`),
      null,
    ],
    [
      "with 64 data-* attributes on each of 19k tags (the attribute cap)",
      (f: number) =>
        doc(
          `<p${Array.from({ length: 64 }, (_, i) => ` data-a${i}=""`).join("")}>x</p>`.repeat(
            n(19_000, f)
          )
        ),
      null,
    ],
    [
      "of 24k rows, then 24k foster-parented text runs (insertTextBefore's indexOf)",
      (f: number) =>
        doc(
          `<table>${"<tr></tr>".repeat(n(24_000, f))}${"x</td>".repeat(n(24_000, f))}</table>`
        ),
      null,
    ],
    [
      // parse5 moves the children one splice(0, 1) at a time, so this one is
      // quadratic, bounded by the node cap: its ratio allows that (64x on 8x
      // the input).
      "with a furthest block of 24k children (the adoption agency moves them)",
      (f: number) => doc(`<b><div>${"<p></p>".repeat(n(24_000, f))}</b></div>`),
      null,
      128,
    ],
    [
      "of 3M {{a}} in one text run (the allowlist scan)",
      (f: number) => doc(`<p>${"{{a}}".repeat(n(3_000_000, f))}</p>`),
      null,
    ],
    [
      "of 3M {{a}} in one attribute value",
      (f: number) => doc(`<p title="${"{{a}}".repeat(n(3_000_000, f))}">x</p>`),
      null,
    ],
    [
      "of 1.7M {{#if a}} (the open-block cap; review 4 finding 4)",
      (f: number) => doc(`<p>${"{{#if a}}".repeat(n(1_700_000, f))}</p>`),
      /more than 32 open handlebars blocks/,
    ],
    // Past a cap.
    [
      "with 2000 <body> tags of 64 new attributes (adoptAttributes)",
      doc(
        Array.from(
          { length: 2000 },
          (_, r) =>
            `<body${Array.from({ length: 64 }, (_, i) => ` data-${r.toString(36)}-${i}`).join("")}>`
        ).join("")
      ),
      /^HTML a second <html> or <body> start tag$/,
    ],
    [
      "with 80k attributes on one tag (parse5's duplicate check)",
      doc(
        `<p${Array.from({ length: 80_000 }, (_, i) => ` data-${i.toString(36)}`).join("")}>x</p>`
      ),
      /^HTML tag with more than 64 attributes$/,
    ],
    ["past the node cap", doc(repeatTo("<p>x</p>")), /more than 50000 nodes/],
    [
      "past the tag cap (3.9M stray end tags at depth 62)",
      doc(`${"<span>".repeat(62)}${repeatTo("</b>")}`),
      /more than 100000 tags/,
    ],
    [
      "nested past the depth cap",
      doc(repeatTo("<div>")),
      /nested deeper than 64/,
    ],
    // parse5's own algorithms, with misnested formatting tags.
    [
      "misnested formatting (the adoption agency)",
      doc(repeatTo("<b><i>x</b>y</i>")),
      /more than 50000 nodes/,
    ],
    [
      "formatting reopened after </p> (active formatting reconstruction)",
      doc(repeatTo("<p><b><i><u><em>x</p>y")),
      /nested deeper than 64/,
    ],
    [
      "60 distinct open formatting elements reopened per text run",
      doc(
        `${Array.from({ length: 60 }, (_, i) => `<b class="c${i}">`).join("")}${repeatTo("</p>x")}`
      ),
      /more than 50000 nodes/,
    ],
    [
      "text in tables (foster parenting)",
      doc(repeatTo("<table>x</table>")),
      /more than 50000 nodes/,
    ],
    // End tags the tokenizer doesn't act on can't offset the count: the
    // count is parse5's own stack (087 review 3, finding 2).
    [
      'with "</div>" in each div\'s title (finding 2)',
      doc(repeatTo('<div title="</div>">')),
      /nested deeper than 64/,
    ],
    [
      "with </a in a head <style>, then 300k divs",
      doc("<div>".repeat(300_000), `<style>${"</a".repeat(300_000)}</style>`),
      /nested deeper than 64/,
    ],
    [
      "with </a in a <textarea>, then 300k divs",
      doc(
        `<textarea>${"</a".repeat(300_000)}</textarea>${"<div>".repeat(300_000)}`
      ),
      /<textarea> is not allowed/,
    ],
    [
      "with </a in an attribute, then 300k divs",
      doc(`<p title="${"</a".repeat(300_000)}">${"<div>".repeat(300_000)}</p>`),
      /nested deeper than 64/,
    ],
    [
      "with 200k <style> elements",
      doc("", repeatTo("<STYLE>a{}</style>", 3_600_000)),
      /more than 50000 nodes/,
    ],
    ["of 15.5M comments", doc(repeatTo("<!-- -->")), /more than 50000 nodes/],
    [
      "of 15.5M handlebars sibling blocks",
      doc(repeatTo("{{#if a}}<p>x</p>{{/if}}")),
      /more than 50000 nodes/,
    ],
    [
      "all '<'",
      doc(repeatTo("<")),
      /parse error invalid-first-character-of-tag-name/,
    ],
    ["over its size cap", "x".repeat(LIMITS.outputBytes * 4 + 1), /HTML over/],
  ] as [
    string,
    string | ((scale: number) => string),
    RegExp | null,
    number?,
  ][])(
    "verifyHtml on HTML %s finishes fast",
    (_name, html, refusal, ratio) => {
      let issues: { message: string }[] = [];
      if (typeof html === "string") {
        const ms = timed(() => {
          issues = verifyHtml(html);
        });
        expect(ms).toBeLessThan(BOUND_MS);
      } else {
        issues = scales(html, (h) => verifyHtml(h), ratio);
      }
      if (refusal === null) {
        expect(issues).toEqual([]);
      } else {
        expect(issues[0]?.message).toMatch(refusal);
      }
    },
    WALL_ALLOWANCE_MS
  );

  it("stops past VERIFY_CAPS.formattingEntries active formatting elements (review 4 finding 3)", () => {
    const before = VERIFY_CAPS.formattingEntries;
    VERIFY_CAPS.formattingEntries = 4;
    try {
      expect(
        verifyHtml(doc("<b><i><u><em><strong>x</strong></em></u></i></b>"))[0]
          ?.message
      ).toBe("HTML more than 4 active formatting elements");
      expect(verifyHtml(doc("<b><i><u><em>x</em></u></i></b>"))).toEqual([]);
    } finally {
      VERIFY_CAPS.formattingEntries = before;
    }
  });

  it.each([
    "export default A;\nexport default B;",
    "export default A;\nexport { B as default };",
    "export { A as default };\nexport { B as default };",
  ])("refuses a second default export: %j", (exports) => {
    const ms: ModuleSet = {
      entry: "templates/t.tsx",
      files: {
        "templates/t.tsx": `import { Html } from "@react-email/components";\nfunction A() { return <Html>a</Html>; }\nfunction B() { return <Html>b</Html>; }\n${exports}\n`,
      },
    };
    expect(() => parse(ms)).toThrow(/more than one default export/);
  });

  describe("apply", () => {
    const base = `import { Html, Text } from "@react-email/components";\nexport default function T() { return <Html><Text>hello</Text></Html>; }\n`;
    const lines = (f: (i: number) => string) =>
      Array.from({ length: 100_000 }, (_, i) => `//${f(i)}`).join("\n");
    const big: ModuleSet = {
      entry: "templates/t.tsx",
      files: { "templates/t.tsx": `${base}${lines((i) => String(i % 2))}\n` },
    };

    it(
      "diffs a whole-file replaceSource fast (falls back to a whole-file patch)",
      () => {
        const text = `${base}${lines((i) => String((i * 3) % 7))}\n`;
        const t = cpuNow();
        const r = apply(big, [{ op: "replaceSource", path: big.entry, text }], {
          bundleHash: bundleHash(big),
        });
        expect(cpuNow() - t).toBeLessThan(BOUND_MS);
        expect(r.moduleSet.files[big.entry]).toBe(text);
        expect(r.diffs[0]?.patch).toContain("@@ -1,");
      },
      WALL_ALLOWANCE_MS
    );

    // At LIMITS.applyParseBytes on the densest tree at the jsxNodes cap
    // (`{0}`, 3 characters a node): each batch runs until the budget refuses
    // it, so it does all the parsing one call can.
    const dense = `import { Html, Body, Text } from "@react-email/components";\nexport default function T() {\n  return <Html><Body><Text>hi</Text>${"{0}".repeat(19_890)}</Body></Html>;\n}\n`;
    const denseSet: ModuleSet = {
      entry: "templates/t.tsx",
      files: { "templates/t.tsx": dense },
    };
    const denseNodes = [...parse(denseSet).nodes.values()];
    const denseBody = denseNodes.find(
      (n) => "children" in n && n.children.length > 1000
    );
    const kids =
      denseBody !== undefined && "children" in denseBody
        ? denseBody.children.map((c) => c.id)
        : [];
    const hi = denseNodes.find((n) => n.kind === "text" && n.value === "hi");
    it.each<[string, (k: number) => unknown]>([
      ["setText", (k) => ({ op: "setText", id: hi?.id, text: `t${k}` })],
      [
        "insert at 0",
        () => ({
          op: "insert",
          parentId: denseBody?.id,
          index: 0,
          node: { palette: "Divider" },
        }),
      ],
      [
        "move (two parses each)",
        (k) => ({
          op: "move",
          id: kids[k + 1],
          parentId: denseBody?.id,
          index: kids.length - 1,
        }),
      ],
    ])(
      "spends LIMITS.applyParseBytes on %s at the jsxNodes cap fast, and linearly",
      (_, op) => {
        const ops = Array.from({ length: LIMITS.opsPerApply }, (_, k) => op(k));
        const hash = bundleHash(denseSet);
        const budget = LIMITS.applyParseBytes;
        try {
          const error = scales(
            (f) => f,
            (f) => {
              // The budget at this scale: an eighth does an eighth of the parses.
              LIMITS.applyParseBytes = budget * f;
              try {
                apply(denseSet, ops, { bundleHash: hash });
                return "applied";
              } catch (err) {
                return String(err);
              }
            }
          );
          expect(error).toMatch(/re-parses more than/);
        } finally {
          LIMITS.applyParseBytes = budget;
        }
      },
      WALL_ALLOWANCE_MS
    );

    it(
      "refuses an edit that grows the entry past LIMITS.sourceBytes before parsing it",
      () => {
        const ops = [
          { op: "setText", id: hi?.id, text: "x".repeat(LIMITS.sourceBytes) },
        ];
        const t = cpuNow();
        expect(() =>
          apply(denseSet, ops, { bundleHash: bundleHash(denseSet) })
        ).toThrow(/over 512000 characters/);
        expect(cpuNow() - t).toBeLessThan(BOUND_MS);
      },
      WALL_ALLOWANCE_MS
    );

    it(
      "refuses a batch that would re-parse more than LIMITS.applyParseBytes",
      () => {
        const text = [...parse(big).nodes.values()].find(
          (n) => n.kind === "text"
        );
        const ops = Array.from({ length: 100 }, (_, k) => ({
          op: "setText",
          id: text?.id,
          text: `x${k}`, // a no-op edit parses nothing, so it costs nothing
        }));
        const t = cpuNow();
        expect(() => apply(big, ops, { bundleHash: bundleHash(big) })).toThrow(
          /re-parses more than/
        );
        expect(cpuNow() - t).toBeLessThan(BOUND_MS * 2);
      },
      WALL_ALLOWANCE_MS
    );
  });
});

describe("setStyle's Tailwind rewrite is linear in the className (plan 091c)", () => {
  // A template-controlled className: a long unclosed arbitrary value. Past
  // MAX_CLASS_LENGTH the token path is skipped, so no row regex reads these
  // classes: this proves the cap. The describe below runs the rows themselves.
  const withClass = (cls: string): ModuleSet => ({
    entry: "templates/t.tsx",
    files: {
      "templates/t.tsx": `import { Html, Text } from "@react-email/components";\nexport default function T() { return <Html><Text className="${cls}">hi</Text></Html>; }\n`,
    },
  });
  const key = (ms: ModuleSet) =>
    [...parse(ms).nodes.values()].find(
      (n) => n.kind === "element" && n.tag === "Text"
    )?.id as string;

  it.each([
    ["text-[", "fontSize", "18px"],
    ["border-[", "borderWidth", "2px"],
    ["w-", "width", "10px"],
    ["p-[", "padding", "4px"],
    ["bg-", "backgroundColor", "#112233"],
  ])(
    "%s... at the file cap: %s",
    (prefix, k, value) => {
      const run = (n: number) => {
        const ms = withClass(`${prefix}${"1".repeat(n)}`);
        return apply(ms, [{ op: "setStyle", id: key(ms), key: k, value }], {
          bundleHash: bundleHash(ms),
        });
      };
      expect(scales((f) => Math.round(400_000 * f), run).diffs).toHaveLength(1);
    },
    WALL_ALLOWANCE_MS
  );
});

describe("setStyle's Tailwind rows run on a className at MAX_CLASS_LENGTH (plan 091c)", () => {
  // Under the cap the row regex reads the whole class: a long unclosed token,
  // then the row's own token at the end. The rewrite of that last token (and
  // no inline style) shows the row ran over the unclosed run.
  it.each([
    ["text-[", "text-lg", "fontSize", "20px", "text-[20px]"],
    ["border-[", "border-2", "borderWidth", "3px", "border-[3px]"],
    ["w-[", "w-1/2", "width", "10px", "w-[10px]"],
    ["p-[", "p-4", "padding", "4px", "p-[4px]"],
    ["bg-[", "bg-white", "backgroundColor", "#112233", "bg-[#112233]"],
  ])(
    "%s... then %s: %s",
    (prefix, last, k, value, token) => {
      // The longest class, before or after the rewrite, that the cap allows.
      const run =
        2048 - prefix.length - 1 - Math.max(last.length, token.length);
      const prepare = (f: number) => {
        const cls = `${prefix}${"1".repeat(Math.round(run * f))} ${last}`;
        const ms: ModuleSet = {
          entry: "templates/t.tsx",
          files: {
            "templates/t.tsx": `import { Html, Text } from "@react-email/components";\nexport default function T() { return <Html><Text className="${cls}">hi</Text></Html>; }\n`,
          },
        };
        const id = [...parse(ms).nodes.values()].find(
          (n) => n.kind === "element" && n.tag === "Text"
        )?.id as string;
        return { cls, ms, id, hash: bundleHash(ms) };
      };
      const full = prepare(1);
      expect(full.cls.length).toBeGreaterThan(2040);
      const r = scales(prepare, (p) =>
        apply(p.ms, [{ op: "setStyle", id: p.id, key: k, value }], {
          bundleHash: p.hash,
        })
      );
      const out = r.moduleSet.files["templates/t.tsx"] as string;
      expect(out).toContain(`${full.cls.slice(0, -last.length)}${token}"`);
      expect(out).not.toContain("style=");
    },
    WALL_ALLOWANCE_MS
  );
});

describe("setColumns' Column emptiness check is linear (plan 091c)", () => {
  // A Column of `x`, a run of spaces, `y`: trimming it must not backtrack.
  const prepare = (f: number) => {
    const ms: ModuleSet = {
      entry: "templates/t.tsx",
      files: {
        "templates/t.tsx": `import { Html, Row, Column, Text } from "@react-email/components";\nexport default function T() { return <Html><Row><Column><Text>a</Text></Column><Column>x${" ".repeat(Math.round(400_000 * f))}y</Column></Row></Html>; }\n`,
      },
    };
    const id = [...parse(ms).nodes.values()].find(
      (n) => n.kind === "element" && n.tag === "Row"
    )?.id as string;
    return { ms, id, hash: bundleHash(ms) };
  };

  it(
    "refuses to shrink over a Column of 400,000 spaces between text, fast and linearly",
    () => {
      const error = scales(prepare, (p) => {
        try {
          apply(p.ms, [{ op: "setColumns", id: p.id, widths: [100] }], {
            bundleHash: p.hash,
          });
          return "applied";
        } catch (err) {
          return String(err);
        }
      });
      expect(error).toMatch(/move or remove its blocks first/);
    },
    WALL_ALLOWANCE_MS
  );
});

// The variable schema's guard scan (plan 099a) also reads the transformed
// subject, which isn't verified, so it must stay linear on any text.
describe("bareUnguardedNames is linear", () => {
  const near = `{{${"a".repeat(63)}`; // a name at the cap, never closed
  const worst = (f: number) => {
    const n = Math.round(20_000 * f);
    // Every guard check walks MAX_OPEN_BLOCKS frames, none of which match.
    return `${"{{#if g}}".repeat(32)}${"{{b}}{{{c}}}".repeat(n / 4)}${near.repeat(n / 4)}${"{{/if}}{{else}}".repeat(n / 4)}`;
  };

  it(
    "scans 20,000 {{ at the open-block cap fast, and linearly",
    () => {
      expect(worst(1).split("{{").length - 1).toBeGreaterThanOrEqual(20_000);
      const names = scales(worst, bareUnguardedNames);
      expect([...names].sort()).toEqual(["b", "c"]);
    },
    WALL_ALLOWANCE_MS
  );
});

// setInline and parseInline run in-process too (inline rich text). Each case below is a worst case a review found for
// a regex or scan in src/inline/: it must stay linear in the template's text and in the op's text.
describe("parseInline and setInline are linear (guarantee (c))", () => {
  const N = 400_000;
  const ENTRY = "templates/t.tsx";
  const wrapIn = (block: string): ModuleSet => ({
    entry: ENTRY,
    files: {
      [ENTRY]: `import { Html, Text, Link } from "@react-email/components";\nexport default function T() {\n  return (\n    <Html>\n${block}\n    </Html>\n  );\n}\n`,
    },
  });
  const blockIdOf = (m: ModuleSet) => {
    const root = parse(m).root;
    const html = root && "children" in root ? root.children : [];
    return (html[0] as { id: string }).id;
  };
  // an apply that re-parses a 400k entry several times needs more than one call's budget
  const withBudget = <R>(fn: () => R): R => {
    const budget = LIMITS.applyParseBytes;
    LIMITS.applyParseBytes = budget * 1000;
    try {
      return fn();
    } finally {
      LIMITS.applyParseBytes = budget;
    }
  };
  const typeAtEnd = (m: ModuleSet, id: string, text: string) => {
    const r = parseInline(m, id);
    if (!r.ok) {
      throw new Error(r.reason);
    }
    return apply(
      m,
      [
        {
          op: "setInline",
          id,
          runs: [...r.runs, { type: "text", text, marks: [] }],
        },
      ],
      { bundleHash: bundleHash(m) }
    );
  };

  // a new link on the first character: it needs the template's vocabulary, which reads every mark's attributes
  const linkFirstChar = (m: ModuleSet, id: string) => {
    const r = parseInline(m, id);
    if (!r.ok) {
      throw new Error(r.reason);
    }
    const i = r.runs.findIndex((x) => x.type === "text" && !x.marks.length);
    const t = r.runs[i] as { text: string };
    return apply(
      m,
      [
        {
          op: "setInline",
          id,
          runs: [
            ...r.runs.slice(0, i),
            {
              type: "text",
              text: t.text.slice(0, 1),
              marks: [{ type: "link", href: "https://b.dev" }],
            },
            { type: "text", text: t.text.slice(1), marks: [] },
            ...r.runs.slice(i + 1),
          ],
        },
      ],
      { bundleHash: bundleHash(m) }
    );
  };

  type Case = { m: ModuleSet; id: string };
  const prepare = (build: (scale: number) => string) => (f: number) => {
    const m = wrapIn(build(f));
    return { m, id: blockIdOf(m) } as Case;
  };

  const refusedOrApplied = (fn: () => unknown) => {
    try {
      fn();
    } catch {
      // refusing is fine; only the time matters
    }
  };

  it(
    "an unclosed {{#if a}} repeated through 400k characters of a string literal (parseInline)",
    () => {
      const build = (f: number) =>
        `      <Text>{"${"{{#if a}}".repeat(Math.round((N * f) / 9))}"}</Text>`;
      const parsed = scales(prepare(build), ({ m, id }) => parseInline(m, id));
      expect(parsed.ok).toBe(true);
    },
    WALL_ALLOWANCE_MS
  );

  it(
    "the same, in the text of an op (50k characters of {{#if a}} in one run)",
    () => {
      const build = () =>
        "      <Text>a paragraph\n        of two lines</Text>";
      const out = scales(
        (f) => ({
          ...prepare(build)(f),
          text: "{{#if a}}".repeat(
            Math.floor((LIMITS.inlineTextChars * f) / 9)
          ),
        }),
        ({ m, id, text }) => {
          let message = "applied";
          refusedOrApplied(() => {
            try {
              typeAtEnd(m, id, text);
            } catch (err) {
              message = String(err);
              throw err;
            }
          });
          return message;
        }
      );
      expect(out).toMatch(/hb atom must equal one already in the block/);
    },
    WALL_ALLOWANCE_MS
  );

  it(
    "a 400k whitespace attribute on a mark, and on the block",
    () => {
      const onMark = (f: number) =>
        `      <Text className="p">a <Link className="${" ".repeat(Math.round(400_000 * f))}" href="https://a.dev">docs</Link> b\n        and more words on a second line</Text>`;
      const onBlock = (f: number) =>
        `      <Text className="${" ".repeat(Math.round(400_000 * f))}">a <Link href="https://a.dev">docs</Link> b\n        and more words on a second line</Text>`;
      for (const build of [onMark, onBlock]) {
        const parsed = scales(prepare(build), ({ m, id }) =>
          parseInline(m, id)
        );
        expect(parsed.ok).toBe(true);
        // a mark's 400k className is refused when copied (propProblem); the block's is never copied
        scales(prepare(build), ({ m, id }) =>
          withBudget(() => refusedOrApplied(() => linkFirstChar(m, id)))
        );
      }
    },
    WALL_ALLOWANCE_MS
  );

  it(
    "50k spaces then x in op text, at the end of a multi-line paragraph",
    () => {
      const build = () =>
        "      <Text>\n        the first line of a paragraph\n        and the second line of it\n      </Text>";
      const out = scales(
        (f) => ({
          ...prepare(build)(f),
          n: Math.floor(LIMITS.inlineTextChars * f) - 1,
        }),
        ({ m, id, n }) => typeAtEnd(m, id, `${" ".repeat(n)}x`)
      );
      expect(out.inverse.length).toBeGreaterThan(0);
    },
    WALL_ALLOWANCE_MS
  );

  it(
    'one long source line of {" "} runs that an edit touches',
    () => {
      const build = (f: number) =>
        `      <Text>${'a{" "}'.repeat(Math.round(9000 * f))}</Text>`;
      const out = scales(prepare(build), ({ m, id }) =>
        withBudget(() => typeAtEnd(m, id, "X"))
      );
      expect(out.inverse.length).toBeGreaterThan(0);
    },
    WALL_ALLOWANCE_MS
  );

  // wrapTouched adds a patch per ~80 columns of a long touched line, so a 500k-character line takes thousands
  it(
    "applyPatches on one 500k-character line with thousands of patches",
    () => {
      const out = scales(
        (f) => {
          const len = Math.round(500_000 * f);
          const count = Math.round(6000 * f);
          const step = Math.floor(len / count);
          return {
            source: "a".repeat(len),
            patches: Array.from({ length: count }, (_, k) => ({
              start: k * step,
              end: k * step + 1,
              text: "\n  ",
            })),
          };
        },
        ({ source, patches }) => applyPatches(source, patches)
      );
      expect(out.length).toBeGreaterThan(500_000);
      expect(out.split("\n").length).toBe(6001);
    },
    WALL_ALLOWANCE_MS
  );
});

// The codemod runs in-process in the API. Its worst cases: a literal per few
// characters, each with its own name to add, under nested callbacks; a
// destructure that renames everything; and as many parameters as fit.
describe("migrateVariables is linear (guarantee (c))", () => {
  const shell = (params: string, body: string) =>
    `export default function T(${params}: P) {\n${body}\nreturn <Html />;\n}\ntype P = { z?: string };\n`;
  const many = (n: number, unit: (i: number) => string) =>
    Array.from({ length: n }, (_, i) => unit(i)).join("");

  const sites = (scale: number) => {
    const n = Math.round(12_000 * scale);
    const nested = `${"(() => {".repeat(20)}${many(n, (i) => `f("{{a${i}}}");`)}${"})();".repeat(20)}`;
    return shell("{ z }", nested);
  };
  const renamed = (scale: number) =>
    shell(
      `{ ${many(Math.round(60_000 * scale), (i) => `_:v_${i.toString(36)},`)} }`,
      `f("{{x}}");`
    );
  const parameters = (scale: number) =>
    shell(
      `{ z }, ${many(Math.round(65_000 * scale), (i) => `v${i},`)} last`,
      `f("{{x}}");`
    );

  const migrate = (s: string) =>
    migrateVariables(s, { path: "templates/t.tsx" });

  /** The least CPU time of a few runs of `run`, in ms. */
  const least = (run: () => unknown): number => {
    let ms = Number.POSITIVE_INFINITY;
    for (let k = 0; k < 5; k++) {
      globalThis.gc?.();
      const cpu = process.cpuUsage();
      run();
      const used = process.cpuUsage(cpu);
      ms = Math.min(ms, (used.user + used.system) / 1000);
    }
    return ms;
  };

  it(
    "many sites in nested callbacks",
    () => {
      expect(sites(1).length).toBeLessThanOrEqual(LIMITS.sourceBytes);
      expect(scales(sites, migrate).migrated.length).toBeGreaterThan(0);
    },
    WALL_ALLOWANCE_MS
  );

  // These two do little work per prop, so a copy or a search per prop hides
  // inside `scales`. Against a parse of the same source, on the same machine,
  // that cost about 50 and 64 parses; the walk costs under 7.
  it.each([
    ["a destructure that renames every prop", renamed],
    ["many parameters", parameters],
  ])(
    "%s costs a few parses of it",
    (_name, shape) => {
      const source = shape(1);
      expect(source.length).toBeLessThanOrEqual(LIMITS.sourceBytes);
      expect(migrate(source).migrated.length).toBeGreaterThan(0);
      const parsing = least(() =>
        parseBabel(source, {
          sourceType: "module",
          plugins: ["typescript", "jsx"],
        })
      );
      expect(least(() => migrate(source))).toBeLessThan(15 * parsing + 100);
    },
    WALL_ALLOWANCE_MS
  );
});

describe("readStyles on a className at MAX_CLASS_LENGTH", () => {
  // Every row regex reads the whole class, in the browser: unclosed and
  // over-long arbitrary values and near-miss prefixes, then tokens that match.
  const nearMisses = [
    `p-[${"1".repeat(65)}`,
    `text-[${"1".repeat(65)}]`,
    `w-[${"1".repeat(65)}`,
    "border-[#",
    "border-",
    "max-w-[",
    "rounded-",
    "text-red-",
    "font-[",
    "leading-[",
    "bg-[#fffffffff]",
    "md:p-4",
    "-mt-4",
  ].join(" ");
  const tail = "p-[8px] text-[#112233] text-center w-1/2";

  it(
    "reads every key within the bound",
    () => {
      const prepare = (f: number) => {
        const length = Math.round(2048 * f) - tail.length - 1;
        const filler = `${nearMisses} `.repeat(8).slice(0, length);
        const cls = `${filler} ${tail}`;
        return {
          cls,
          props: [{ name: "className", kind: "literal", value: cls }],
        };
      };
      const full = prepare(1);
      expect(full.cls.length).toBe(2048);
      const reads = scales(prepare, (p) => readStyles(p.props));
      expect(reads.padding).toMatchObject({ kind: "value", value: "8px" });
      expect(reads.color).toMatchObject({ kind: "value", value: "#112233" });
      expect(reads.textAlign).toMatchObject({ kind: "value", value: "center" });
      expect(reads.width).toEqual({ kind: "token", token: "w-1/2" });
    },
    WALL_ALLOWANCE_MS
  );
});
