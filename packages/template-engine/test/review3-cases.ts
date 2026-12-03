// The hostile inputs of 087 review 3 (findings 1-4), as data.
// `test/output.test.ts` runs them in vitest; `test/run-review-case.ts` runs
// one in a child process under a timeout, which is how the red run on
// 48c21cac recorded the inputs that hang.
import { compile, type ModuleSet, parse, verifyHtml } from "../src/index";
import type { Case, CaseResult } from "./review2-cases";

const DOCTYPE =
  '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">';
const BOUND_MS = 5000;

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

function timed<T>(fn: () => T): { ms: number; value?: T; error?: string } {
  const t = performance.now();
  try {
    const value = fn();
    return { ms: Math.round(performance.now() - t), value };
  } catch (err) {
    return {
      ms: Math.round(performance.now() - t),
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
    name: "R3-gate {{{x|y}}} passes render and is refused by compile after the transform",
    finding: 1,
    run: async () => {
      const ms = entry(`<p>{"{{{x|y}}}"}</p>`);
      const { render } = await import("../src/index");
      const r = await render(ms);
      const c = await compile(ms);
      return {
        ok:
          r.issues.length === 0 &&
          r.html.length > 0 &&
          c.compiledHtml === "" &&
          c.issues.length > 0,
        detail: `render: ${r.html.length} chars, issues ${r.issues.map((i) => i.message).join(" | ") || "none"}; compile: ${c.compiledHtml.length} chars, issues ${c.issues.map((i) => i.message).join(" | ") || "none"}`,
      };
    },
  },
];
