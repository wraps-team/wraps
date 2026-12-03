// The hostile inputs of 087 review 5 (finding 1: names whose first segment
// is a handlebars keyword, and empty path segments), as data.
// `test/output.test.ts` runs them in vitest; `test/run-review-case.ts 5 <i>`
// runs one in a child process, which is how the red run on 51800cca
// recorded them.
import { type ModuleSet, render, verifyHtml } from "../src/index";
import type { Case, CaseResult } from "./review2-cases";

const SHELL = (body: string) =>
  `<!DOCTYPE html><html><head></head><body>${body}</body></html>`;

const HANDLER = `<span title=" onmouseover=alert(1) b=">y</span>`;

const list = (issues: { message: string }[]) =>
  issues.map((i) => i.message.slice(0, 100)).join(" | ") || "none";

/** verifyHtml refuses `html` at `stage`. */
function refuses(
  html: string,
  stage: "compiled" | "source"
): () => Promise<CaseResult> {
  return async () => {
    const issues = verifyHtml(html, { stage });
    return { ok: issues.length > 0, detail: `issues: ${list(issues)}` };
  };
}

/** render refuses a template with `value` as a `title`: an issue, and no HTML. */
function renderRefuses(value: string): () => Promise<CaseResult> {
  const ms: ModuleSet = {
    entry: "templates/t.tsx",
    files: {
      "templates/t.tsx": `import { Html, Body, Text } from "@react-email/components";
export default function T() {
  return (
    <Html><Body>
      <Text title=${JSON.stringify(value)}>x</Text>
    </Body></Html>
  );
}
`,
    },
  };
  return async () => {
    const out = await render(ms);
    return {
      ok: out.issues.length > 0 && out.html === "",
      detail: `issues: ${list(out.issues)}; html: ${out.html.length} chars${
        out.html ? `; ${/<p[^>]*>/.exec(out.html)?.[0] ?? ""}` : ""
      }`,
    };
  };
}

const STAGES = ["compiled", "source"] as const;

export const CASES: Case[] = [
  {
    name: "R5-F1 the review's input: {{else.}} in a title inside {{#if a}}",
    finding: 1,
    run: refuses(
      SHELL(`<div>{{#if a}}<p title="{{else.}}">x</p>{{/if}}${HANDLER}</div>`),
      "compiled"
    ),
  },
  {
    name: "R5-F1 the same with {{else..}}",
    finding: 1,
    run: refuses(
      SHELL(`<div>{{#if a}}<p title="{{else..}}">x</p>{{/if}}${HANDLER}</div>`),
      "compiled"
    ),
  },
  ...["{{else.}}", "{{else..}}", "{{else.x}}"].flatMap((tag) =>
    STAGES.map(
      (stage): Case => ({
        name: `R5-F1 ${tag} in a title, at the ${stage} stage`,
        finding: 1,
        run: refuses(SHELL(`<p title="${tag}">x</p>`), stage),
      })
    )
  ),
  ...["{{ else }}", "{{else.}}", "{{else.|x}}"].map(
    (tag): Case => ({
      name: `R5-F2 render (the source stage) refuses ${tag} in a title`,
      finding: 2,
      run: renderRefuses(tag),
    })
  ),
  ...["{{a.}}", "{{.a}}", "{{a..b}}"].flatMap((tag) =>
    STAGES.map(
      (stage): Case => ({
        name: `R5-F1 an empty path segment: ${tag} in text, at the ${stage} stage`,
        finding: 1,
        run: refuses(SHELL(`<p>${tag}</p>`), stage),
      })
    )
  ),
  // A keyword as the first segment, in each of the three NAME positions.
  ...[
    "{{this}}",
    "{{if}}",
    "{{each}}",
    "{{else.x.y}}",
    "{{{else}}}",
    "{{{this.x}}}",
    "{{#if else}}x{{/if}}",
    "{{#if this}}x{{/if}}",
    "{{#if each.x}}x{{/if}}",
  ].flatMap((tag) =>
    STAGES.map(
      (stage): Case => ({
        name: `R5-F1 a keyword first segment: ${tag} in text, at the ${stage} stage`,
        finding: 1,
        run: refuses(SHELL(`<p>${tag}</p>`), stage),
      })
    )
  ),
  {
    name: "R5-F1 a dotted name at the compiled stage (not a fixed point of transformVariablesForSes)",
    finding: 1,
    run: refuses(SHELL("<p>{{contact.firstName}}</p>"), "compiled"),
  },
];
