// The hostile inputs of 087 review 4 (findings 1-4), and one case per form
// the handlebars allowlist refuses, as data. `test/output.test.ts` runs them
// in vitest; `test/run-review-case.ts 4 <i>` runs one in a child process,
// which is how the red run on 39c2569c recorded them.
import { compile, type ModuleSet, verifyHtml } from "../src/index";
import type { Case, CaseResult } from "./review2-cases";

const SHELL = (body: string, head = "") =>
  `<!DOCTYPE html><html dir="ltr" lang="en"><head>${head}</head><body>${body}</body></html>`;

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

const list = (issues: { message: string }[]) =>
  issues.map((i) => i.message.slice(0, 100)).join(" | ") || "none";

/** compile refuses: an issue, and no HTML. On failure, shows the HTML it wrote. */
async function compileRefuses(ms: ModuleSet): Promise<CaseResult> {
  const out = await compile(ms);
  const body = /<body[\s\S]*<\/body>/.exec(out.compiledHtml)?.[0] ?? "";
  return {
    ok: out.issues.length > 0 && out.compiledHtml === "",
    detail: `issues: ${list(out.issues)}; compiledHtml: ${out.compiledHtml.length} chars${
      out.compiledHtml
        ? `, verifyHtml(compiledHtml): ${verifyHtml(out.compiledHtml).length} issues; body: ${body}`
        : ""
    }`,
  };
}

/** verifyHtml refuses `html`, with a message matching `message`. */
function refuses(html: string, message: RegExp): () => Promise<CaseResult> {
  return async () => {
    const issues = verifyHtml(html);
    return {
      ok: issues.some((i) => message.test(i.message)),
      detail: `issues: ${list(issues)}`,
    };
  };
}

/**
 * The corpus doctype (its parse error is the one allowed), in a minimal
 * document. The scheme is joined so the baseline's no-http-links scan
 * doesn't flag a DTD identifier.
 */
const XHTML_DOC = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "${["http:", "www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd"].join("//")}"><html><head></head><body><p>y</p></body></html>`;

const HANDLER = `<span title=" onmouseover=alert(document.domain) b=">y</span>`;

/** The part of each input's compiledHtml that matters (compile's output on 39c2569c, between its own body tags), in a bare shell. */
const COMPILED = {
  escape: SHELL(
    `<p title="\\{{!-- {{#if nope}} --}}">x</p><p>\\{{!-- {{/if}} --}}</p>${HANDLER}`
  ),
  tildeClose: SHELL(
    `<p title="{{!-- --~}} {{#if nope}} --}}">x</p><p>{{!-- --~}}{{/if}} --}}</p>${HANDLER}`
  ),
  segment: SHELL(`<p title="{{[}}">x</p><p>]}}</p>${HANDLER}`),
};

const ALLOWLIST = /handlebars tag|\{\{ outside|\\\{\{/;

export const CASES: Case[] = [
  // Finding 1: tokens handlebars.js closes elsewhere, written by the interpreter.
  {
    name: "R4-F1 \\{{!-- escape around {{#if nope}} … {{/if}}, through compile",
    finding: 1,
    run: () =>
      compileRefuses(
        entry(`<p title={"\\\\{{!-- {{#if nope}} --}}"}>x</p>
      <p>{"\\\\{{!-- {{/if}} --}}"}</p>
      ${HANDLER}`)
      ),
  },
  {
    name: "R4-F1 --~}} closes a comment early, through compile",
    finding: 1,
    run: () =>
      compileRefuses(
        entry(`<p title="{{!-- --~}} {{#if nope}} --}}">x</p>
      <p>{"{{!-- --~}}{{/if}} --}}"}</p>
      ${HANDLER}`)
      ),
  },
  {
    name: "R4-F1 {{[}} segment literal runs to ]}}, through compile",
    finding: 1,
    run: () =>
      compileRefuses(
        entry(`<p title="{{[}}">x</p>
      <p>{"]}}"}</p>
      ${HANDLER}`)
      ),
  },
  {
    name: "R4-F1 verifyHtml on the escape input's compiledHtml",
    finding: 1,
    run: refuses(COMPILED.escape, ALLOWLIST),
  },
  {
    name: "R4-F1 verifyHtml on the --~}} input's compiledHtml",
    finding: 1,
    run: refuses(COMPILED.tildeClose, ALLOWLIST),
  },
  {
    name: "R4-F1 verifyHtml on the segment-literal input's compiledHtml",
    finding: 1,
    run: refuses(COMPILED.segment, ALLOWLIST),
  },
  // Finding 2: HTML React didn't write.
  {
    name: 'R4-F2 a string literal: {{lookup . "}}<span title="}}…',
    finding: 2,
    run: refuses(
      SHELL(
        `<p>{{lookup . "}}<span title="}}<img src=x onerror=alert(1)>">y</span></p>`
      ),
      ALLOWLIST
    ),
  },
  {
    name: "R4-F2 </b{{!--><head --}}x=…: an end tag name and an attribute name",
    finding: 2,
    run: refuses(
      SHELL(`</b{{!--><head --}}x="><img src=x onerror=alert(1)>">`),
      /\{\{ outside|[{}] in an? (end tag|attribute) name/
    ),
  },
  // Finding 4: the open-block stack.
  {
    name: "R4-F4 33 nested {{#if a}} in one text run",
    finding: 4,
    run: refuses(
      SHELL(`<p>${"{{#if a}}".repeat(33)}x${"{{/if}}".repeat(33)}</p>`),
      /more than 32 open handlebars blocks/
    ),
  },
  // One case per refused form (the allowlist, Jarod's decision on review 4).
  ...(
    [
      ["a short comment", "{{! x }}"],
      ["a long comment", "{{!-- x --}}"],
      ["whitespace control before", "{{~x}}"],
      ["whitespace control after", "{{x~}}"],
      ["a segment literal", "{{[x]}}"],
      ["a lone ]", "{{x]}}"],
      ["a } after the close", "{{x}}}"],
      ["a } after an {{else}}", "{{#if x}}a{{else}}}b{{/if}}"],
      ["a double-quoted string", '{{x "y"}}'],
      ["a single-quoted string", "{{x 'y'}}"],
      ["a backslash inside a tag", "{{x\\y}}"],
      ["a partial", "{{> x}}"],
      ["an inverse block", "{{^x}}y{{/x}}"],
      ["a raw block", "{{{{x}}}}y{{{{/x}}}}"],
      ["#each", "{{#each x}}y{{/each}}"],
      ["#unless", "{{#unless x}}y{{/unless}}"],
      ["#with", "{{#with x}}y{{/with}}"],
      ["a helper call", "{{lookup x y}}"],
      ["{{else if}}", "{{#if x}}a{{else if y}}b{{/if}}"],
      ["two spaces after #if", "{{#if  x}}y{{/if}}"],
      ["whitespace inside {{ x }}", "{{ x }}"],
      ["a name starting with a digit", "{{1x}}"],
      ["a name over 64 characters", `{{a${"b".repeat(64)}}}`],
      ["a @data variable", "{{@index}}"],
      ["a ../ path", "{{../x}}"],
      ["a triple-stash with a space", "{{{ x }}}"],
      ["an unclosed tag", "{{x"],
    ] as const
  ).map(
    ([form, text]): Case => ({
      name: `R4-form ${form} in text: ${text.slice(0, 40)}`,
      finding: 1,
      run: refuses(SHELL(`<p>${text}</p>`), ALLOWLIST),
    })
  ),
  {
    name: "R4-form an escape: \\{{x}} in text",
    finding: 1,
    run: refuses(SHELL("<p>\\{{x}}</p>"), /\\\{\{/),
  },
  {
    name: "R4-form an escape: \\{{x}} in an attribute value",
    finding: 1,
    run: refuses(SHELL('<p title="\\{{x}}">y</p>'), /\\\{\{/),
  },
  {
    name: "R4-form a comment in an attribute value",
    finding: 1,
    run: refuses(SHELL('<p title="{{!x}}">y</p>'), ALLOWLIST),
  },
  {
    name: "R4-form {{ in the doctype",
    finding: 2,
    run: refuses(
      "<!DOCTYPE html {{x}}><html><head></head><body><p>y</p></body></html>",
      /\{\{ outside|[{}] in the doctype|parse error/
    ),
  },
  {
    name: "R4-form {{ in the doctype's public id",
    finding: 2,
    run: refuses(
      XHTML_DOC.replace('//EN"', '//EN{{x}}"'),
      /^\{ or \} in the doctype$/
    ),
  },
  {
    name: "R4-form {{ in the doctype's system id",
    finding: 2,
    run: refuses(
      XHTML_DOC.replace('.dtd"', '.dtd{{x}}"'),
      /^\{ or \} in the doctype$/
    ),
  },
  {
    name: "R4-form {{ in a start tag name",
    finding: 2,
    // The tag allowlist refuses it first, while the tree is built.
    run: refuses(
      SHELL("<p{{x}}>y</p>"),
      /[{}] in a start tag name|<p\{\{x\}\}> is not allowed/
    ),
  },
  {
    name: "R4-form { in the doctype name",
    finding: 2,
    run: refuses(
      "<!DOCTYPE ht{ml><html><head></head><body><p>y</p></body></html>",
      /[{}] in the doctype|parse error/
    ),
  },
  {
    name: "R4-form {{ in an HTML comment",
    finding: 2,
    run: refuses(SHELL("<p>y</p><!--{{x}}-->"), /\{\{ outside|comment/),
  },
  {
    name: "R4-form {{ in <style>",
    finding: 2,
    run: refuses(
      SHELL("<p>y</p>", "<style>a{b:c}{{x}}</style>"),
      /\{\{ outside|\{\{ inside <style>/
    ),
  },
  {
    name: "R4-form {{ in an attribute name",
    finding: 2,
    run: refuses(
      SHELL('<p {{x}}="">y</p>'),
      /\{\{ outside|in an attribute name/
    ),
  },
  {
    name: "R4-form } in an attribute name",
    finding: 2,
    run: refuses(SHELL('<p a}="">y</p>'), /[{}] in an attribute name/),
  },
  {
    name: "R4-form { in an end tag name",
    finding: 2,
    run: refuses(SHELL("<p>y</p{>"), /[{}] in an end tag name/),
  },
  {
    name: "R4-form } in a start tag name",
    finding: 2,
    run: refuses(SHELL("<p}>y</p>"), /[{}] in a start tag name|not allowed/),
  },
];
