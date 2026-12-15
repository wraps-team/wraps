// The hostile inputs of 087 review 3 (findings 1-4), as data.
// `test/output.test.ts` runs them in vitest; `test/run-review-case.ts` runs
// one in a child process under a timeout, which is how the red run on
// 48c21cac recorded the inputs that hang.
import {
  apply,
  bundleHash,
  compile,
  LIMITS,
  type ModuleSet,
  parse,
  verifyHtml,
} from "../src/index";
import type { Case, CaseResult } from "./review2-cases";

// A doctype, so verifyHtml's parse gets past missing-doctype to parse5's
// tree builder.
const DOCTYPE = "<!DOCTYPE html>";
// Generous for CI (087 review 4, finding 5); the regressions ran 50 s and past 120 s.
// CPU time (user + system), not the wall clock: a machine running other suites
// gives the process a fraction of a core, so a 15 MB verifyHtml that costs
// ~5 s of CPU took 16-32 s of wall at load 85 and failed a wall bound of 20 s.
// CPU time stays about the same at any load; see the note in in-process.test.ts.
const BOUND_MS = 20_000;

/** CPU time (user + system) this process has used, in ms. */
function cpuNow(): number {
  const used = process.cpuUsage();
  return (used.user + used.system) / 1000;
}

function entry(body: string): ModuleSet {
  return {
    entry: "templates/t.tsx",
    files: {
      "templates/t.tsx": `import { Html, Body } from "@react-email/components";
export default function T() {
  return (
    <Html><Body>
      ${body}
    </Body></Html>
  );
}
`,
    },
  };
}

/** compile refuses: an issue, and no HTML. */
async function compileRefuses(ms: ModuleSet): Promise<CaseResult> {
  const out = await compile(ms);
  return {
    ok: out.issues.length > 0 && out.compiledHtml === "",
    detail: `issues: ${out.issues.map((i) => i.message.slice(0, 90)).join(" | ") || "none"}; compiledHtml: ${out.compiledHtml.length} chars${
      out.compiledHtml
        ? `, verifyHtml(compiledHtml): ${verifyHtml(out.compiledHtml).length} issues; ${/<p title="[^>]{0,60}/.exec(out.compiledHtml)?.[0] ?? ""}`
        : ""
    }`,
  };
}

/** Runs `fn` and reports the CPU time it took, in ms (`fn` is synchronous). */
function timed<T>(fn: () => T): { ms: number; value?: T; error?: string } {
  const t = cpuNow();
  try {
    const value = fn();
    return { ms: Math.round(cpuNow() - t), value };
  } catch (err) {
    return {
      ms: Math.round(cpuNow() - t),
      error: `${(err as Error).name}: ${String((err as Error).message).slice(0, 100)}`,
    };
  }
}

export const CASES: Case[] = [
  // Finding 1: handlebars that cross an attribute value.
  {
    name: 'R3-F1 title="{{firstName|" … }} … title=" onmouseover=…" through compile',
    finding: 1,
    run: () =>
      compileRefuses(
        entry(
          `<p title="{{firstName|">x</p>
      <p>{"}}"}</p>
      <span title=" onmouseover=alert(document.domain) b=">y</span>`
        )
      ),
  },
  {
    name: 'R3-F1 title="{{!--" … --}} … through compile',
    finding: 1,
    run: () =>
      compileRefuses(
        entry(
          `<p title="{{!--">x</p>
      <p>{"--}}"}</p>
      <span title=" onmouseover=alert(1) b=">y</span>`
        )
      ),
  },
  {
    name: 'R3-F1 title="{{#if nope}}" … {{/if}} … through compile',
    finding: 1,
    run: () =>
      compileRefuses(
        entry(
          `<p title="{{#if nope}}">x</p>
      <p>{"{{/if}}"}</p>
      <span title=" onmouseover=alert(1) b=">y</span>`
        )
      ),
  },
  {
    name: "R3-F1 verifyHtml on input 1's compiledHtml (post-transform)",
    finding: 1,
    run: async () => {
      const html = `${DOCTYPE}<html dir="ltr" lang="en"><head></head><body><p title="{{#if firstName}}{{firstName}}{{else}}">x</p><p>{{/if}}</p><span title=" onmouseover=alert(document.domain) b=">y</span></body></html>`;
      const issues = verifyHtml(html);
      return {
        ok: issues.length > 0,
        detail: `issues: ${issues.map((i) => i.message).join(" | ") || "none"}`,
      };
    },
  },
  // Finding 2: an end tag inside a quoted attribute offsets the pre-scan.
  {
    name: "R3-F2 doctype + '<div title=\"</div>\">' x 795k (just under the size cap) in verifyHtml",
    finding: 2,
    run: async () => {
      const html = `<!DOCTYPE html><html><head></head><body>${'<div title="</div>">'.repeat(795_000)}`;
      const r = timed(() => verifyHtml(html));
      return {
        ok: r.ms < BOUND_MS && (r.value?.length ?? 0) > 0,
        detail: `${html.length} chars; ${r.ms} ms; ${r.error ?? `issues: ${r.value?.map((i) => i.message).join(" | ") || "none"}`}`,
      };
    },
  },
  // Finding 3: ids as long as the node's depth.
  {
    name: "R3-F3 1000 nested <b> over 120k <b/> siblings in parse",
    finding: 3,
    run: async () => {
      const source = `import { Html } from "@react-email/components";
export default function T() {
  return <Html>${"<b>".repeat(1000)}${"<b/>".repeat(120_000)}${"</b>".repeat(1000)}</Html>;
}
`;
      const r = timed(() => {
        const doc = parse({
          entry: "templates/t.tsx",
          files: { "templates/t.tsx": source },
        });
        let chars = 0;
        for (const n of doc.nodes.values()) {
          chars += n.id.length;
        }
        return { nodes: doc.nodes.size, chars };
      });
      const v = r.value;
      return {
        ok:
          r.ms < BOUND_MS &&
          (v === undefined
            ? /TemplateParseError/.test(r.error ?? "")
            : v.chars < 5_000_000),
        detail: `${source.length} chars of source; ${r.ms} ms; ${r.error ?? `${v?.nodes} nodes, ${v?.chars} characters of ids`}`,
      };
    },
  },
  // Finding 4: the closure caps don't bound the file count.
  {
    name: "R3-F4 four ~495k files importing ~124k empty files in parse",
    finding: 4,
    run: async () => {
      const files: Record<string, string> = {};
      let n = 0;
      const importer = (budget: number, extra = "") => {
        let s = extra;
        while (s.length < budget) {
          const name = (n++).toString(36);
          files[`templates/_/${name}.tsx`] = "";
          s += `import "./_/${name}";\n`;
        }
        return s;
      };
      const libs = ["templates/l1.tsx", "templates/l2.tsx", "templates/l3.tsx"];
      for (const l of libs) {
        files[l] = importer(495_000);
      }
      files["templates/t.tsx"] = importer(
        495_000,
        `${libs.map((_l, i) => `import "./l${i + 1}";\n`).join("")}export default function T() { return null; }\n`
      );
      const r = timed(() => parse({ entry: "templates/t.tsx", files }));
      return {
        ok: r.ms < BOUND_MS && r.error !== undefined,
        detail: `${n} empty files; ${r.ms} ms; ${r.error ?? `parsed, ${r.value?.libraryImports.length} library imports`}`,
      };
    },
  },
  // Found at the revision 3 gate check: the stray `--}}` search in
  // scanHandlebars restarted from every tag, so one long text run or
  // attribute value of tags was quadratic.
  ...(["text", "attribute"] as const).map(
    (where): Case => ({
      name: `R3-gate 3M {{a}} in one ${where} in verifyHtml`,
      finding: 1,
      run: async () => {
        const tags = "{{a}}".repeat(3_000_000);
        const body =
          where === "text" ? `<p>${tags}</p>` : `<p title="${tags}">x</p>`;
        const html = `${DOCTYPE}<html dir="ltr" lang="en"><head></head><body>${body}</body></html>`;
        const r = timed(() => verifyHtml(html));
        return {
          ok: r.ms < BOUND_MS && r.value?.length === 0,
          detail: `${html.length} chars; ${r.ms} ms; ${r.error ?? `issues: ${r.value?.map((i) => i.message).join(" | ") || "none"}`}`,
        };
      },
    })
  ),
  {
    // Until review 4 this passed render and only compile's post-transform
    // check refused it. Since the allowlist, render's source-stage check
    // refuses it too.
    name: "R3-gate {{{x|y}}} is refused by render and by compile",
    finding: 1,
    run: async () => {
      const ms = entry(`<p>{"{{{x|y}}}"}</p>`);
      const { render } = await import("../src/index");
      const r = await render(ms);
      const c = await compile(ms);
      return {
        ok:
          r.issues.length > 0 &&
          r.html === "" &&
          c.compiledHtml === "" &&
          c.issues.length > 0,
        detail: `render: ${r.html.length} chars, issues ${r.issues.map((i) => i.message).join(" | ") || "none"}; compile: ${c.compiledHtml.length} chars, issues ${c.issues.map((i) => i.message).join(" | ") || "none"}`,
      };
    },
  },
  // Found writing the bounds table: defaultComponent scanned the whole
  // body once per `export default <name>` that names nothing, and Babel
  // accepts duplicates. apply re-parses the entry once per op.
  {
    name: "R3-gate2 apply on an entry with 21k `export default Missing;` before the component",
    finding: 3,
    run: async () => {
      const dupes = "export default Missing;\n".repeat(21_000);
      const ms: ModuleSet = {
        entry: "templates/t.tsx",
        files: {
          "templates/t.tsx": `import { Html, Text } from "@react-email/components";\n${dupes}export default function T() {\n  return <Html><Text>hi</Text></Html>;\n}\n`,
        },
      };
      const size = (ms.files["templates/t.tsx"] as string).length;
      const count = Math.floor(LIMITS.applyParseBytes / size);
      // The whole store write: parse for an id, then apply up to
      // LIMITS.applyParseBytes of re-parses.
      const r = timed(() => {
        const doc = parse(ms);
        const text = [...doc.nodes.values()].find((n) => n.kind === "text");
        const ops = Array.from({ length: count }, (_, k) => ({
          op: "setText",
          id: text?.id,
          text: `t${k}`,
        }));
        return apply(ms, ops, { bundleHash: bundleHash(ms) });
      });
      return {
        ok: r.ms < BOUND_MS,
        detail: `${size} chars; ${count} setText ops; ${r.ms} ms; ${r.error ?? "applied"}`,
      };
    },
  },
  // Found writing the bounds table: a batch of moves at the jsxNodes cap,
  // up to LIMITS.applyParseBytes of re-parses.
  {
    name: "R3-gate2 apply: moves among 19.9k siblings, up to LIMITS.applyParseBytes",
    finding: 3,
    run: async () => {
      const src = `import { Html, Body } from "@react-email/components";\nexport default function T() {\n  return <Html><Body>${"<b/>".repeat(19_900)}</Body></Html>;\n}\n`;
      const ms: ModuleSet = {
        entry: "templates/t.tsx",
        files: { "templates/t.tsx": src },
      };
      const doc = parse(ms);
      const body = [...doc.nodes.values()].find(
        (n) => "children" in n && n.children.length > 1000
      );
      if (body === undefined || !("children" in body)) {
        return { ok: false, detail: "no parent of the leaves" };
      }
      const kids = body.children.map((c) => c.id);
      const count = Math.min(
        LIMITS.opsPerApply,
        Math.floor(LIMITS.applyParseBytes / src.length)
      );
      const ops = Array.from({ length: count }, (_, k) => ({
        op: "move",
        id: kids[k],
        parentId: body.id,
        index: kids.length - 1,
      }));
      const r = timed(() => apply(ms, ops, { bundleHash: bundleHash(ms) }));
      return {
        ok: r.ms < BOUND_MS,
        detail: `${src.length} chars, ${doc.nodes.size} nodes; ${count} moves; ${r.ms} ms; ${r.error ?? "applied"}`,
      };
    },
  },
];
