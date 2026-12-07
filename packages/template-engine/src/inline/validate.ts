// What a public `setInline` may write into the TSX verbatim. The planner writes some strings as source (an
// atom's `src`, a link's `hrefExpr`, a link's `href`), and the op is callable through the API and the MCP server,
// so each is checked like `setProp` checks its value (engine CLAUDE.md rule 1):
//   - a `code`, `ref` or `hb` atom, and a link's `hrefExpr`, must equal one the block already holds;
//   - a new `var` atom must be `{{NAME}}` under the source-stage NAME rule (handlebars-rule.ts);
//   - an `href` must pass `isAllowedUrl`.
// The attributes of a new mark element go through `propProblem` where the element is written (plan.ts).
import type * as t from "@babel/types";
import { scanHandlebars } from "../handlebars-rule";
import { HTML_ALLOWED, RE_COMPONENTS } from "../interpreter";
import {
  classNameProblem,
  isAllowedUrl,
  isBlockedName,
  propProblem,
  URL_PROPS,
} from "../props";
import { TAGS } from "../verify";
import { type Analysis, type InlineRun, tokenizeString } from "./analyze";
import { InlineRefused } from "./errors";
import type { VocabEntry } from "./vocab";

const LOWER = /^[a-z]/;
const VAR_NAME = /^\{\{([A-Za-z_][A-Za-z0-9_.]*)\}\}$/;

/** `{{NAME}}` under the source-stage rule: one tag, no helper, no fallback, not `else`, `if`, `this` or `each`. */
export function isPlainVariable(src: string): boolean {
  if (!VAR_NAME.test(src)) {
    return false;
  }
  const scan = scanHandlebars(src, [], 0, "source");
  return scan.problem === null && scan.tags === 1;
}

type Existing = {
  atoms: Record<"var" | "hb" | "ref" | "code", Set<string>>;
  hrefExprs: Set<string>;
};

function existingIn(a: Analysis): Existing {
  const atoms = {
    var: new Set<string>(),
    hb: new Set<string>(),
    ref: new Set<string>(),
    code: new Set<string>(),
  };
  const hrefExprs = new Set<string>();
  for (const u of a.units) {
    if (u.t === "var" || u.t === "hb" || u.t === "ref" || u.t === "code") {
      atoms[u.t].add(u.v);
    }
    for (const m of u.m) {
      if (m.hrefExpr != null) {
        hrefExprs.add(m.hrefExpr);
      }
    }
  }
  return { atoms, hrefExprs };
}

/** Throws InlineRefused naming the run when `runs` would write something the block doesn't already hold or isn't safe. */
export function validateRuns(a: Analysis, runs: readonly InlineRun[]): void {
  const ex = existingIn(a);
  const atom = (
    i: number,
    type: "var" | "hb" | "ref" | "code",
    src: string
  ) => {
    if (ex.atoms[type].has(src)) {
      return;
    }
    if (type === "var") {
      if (!isPlainVariable(src)) {
        throw new InlineRefused(
          `run ${i}: ${JSON.stringify(src)} is not a variable ({{NAME}})`
        );
      }
      return;
    }
    throw new InlineRefused(
      `run ${i}: a ${type} atom must equal one already in the block (${JSON.stringify(src)} is new)`
    );
  };
  runs.forEach((r, i) => {
    for (const m of r.marks) {
      if (m.type !== "link") {
        continue;
      }
      if (m.hrefExpr != null && !ex.hrefExprs.has(m.hrefExpr)) {
        throw new InlineRefused(
          `run ${i}: a link's hrefExpr must equal one already in the block (${JSON.stringify(m.hrefExpr)} is new)`
        );
      }
      if (m.hrefExpr == null && !isAllowedUrl(m.href ?? "")) {
        throw new InlineRefused(
          `run ${i}: link href URL scheme is not allowed`
        );
      }
    }
    if (r.type === "text") {
      // the lines runsToUnits tokenizes: a newline becomes a line break
      for (const line of r.text.split("\n")) {
        for (const tok of tokenizeString(line)) {
          if (tok.t !== "text") {
            atom(i, tok.t, tok.v);
          }
        }
      }
    } else if (r.type !== "br") {
      atom(i, r.type, r.src ?? "");
    }
  });
}

// ---- attributes of a new mark element ---------------------------------------

function literalOf(a: t.JSXAttribute): { value: unknown } | null {
  if (a.value == null) {
    return { value: true };
  }
  if (a.value.type === "StringLiteral") {
    return { value: a.value.value };
  }
  if (
    a.value.type === "JSXExpressionContainer" &&
    a.value.expression.type === "StringLiteral"
  ) {
    return { value: a.value.expression.value };
  }
  if (
    a.value.type === "JSXExpressionContainer" &&
    a.value.expression.type === "ObjectExpression"
  ) {
    // Only an all-literal `style` gets this far (vocab.ts); propProblem checks its name, not its entries.
    return { value: {} };
  }
  return null;
}

/** Library components own their props; only names and values that are unsafe anywhere are refused (as setComponentProp). */
function libraryProblem(name: string, value: unknown): string | null {
  if (isBlockedName(name)) {
    return `prop ${name} is not allowed`;
  }
  if (name === "className") {
    return classNameProblem(value);
  }
  if (
    URL_PROPS.has(name) &&
    typeof value === "string" &&
    !isAllowedUrl(value)
  ) {
    return `${name} URL scheme is not allowed`;
  }
  return null;
}

/** A new mark's own tag must be one `render` and `verifyHtml` accept, so a default can't stage a template that won't render. */
function tagProblem(v: VocabEntry, tagKey: string): string | null {
  if (v.lib) {
    return null;
  }
  if (LOWER.test(v.tag)) {
    return HTML_ALLOWED.has(v.tag) && TAGS.has(v.tag)
      ? null
      : "the renderer doesn't allow this tag";
  }
  return RE_COMPONENTS.has(tagKey)
    ? null
    : "the renderer doesn't allow this component";
}

/**
 * Every attribute a new mark element of vocabulary entry `v` gets (the ones copied from the template, and the
 * link's `href`) must pass the same allowlist `setProp` uses. `tagKey` is the name `propProblem` keys by.
 */
export function checkNewMark(
  v: VocabEntry,
  tagKey: string,
  href: string | null
): void {
  const tag = tagProblem(v, tagKey);
  if (tag) {
    throw new InlineRefused(`new <${v.tag}>: ${tag}`);
  }
  const problem = (name: string, value: unknown) =>
    v.lib ? libraryProblem(name, value) : propProblem(tagKey, name, value);
  for (const a of v.attrNodes) {
    const lit = literalOf(a);
    if (!lit) {
      continue;
    }
    const name =
      a.name.type === "JSXIdentifier"
        ? a.name.name
        : `${a.name.namespace.name}:${a.name.name.name}`;
    const p = problem(name, lit.value);
    if (p) {
      throw new InlineRefused(`new <${v.tag}>: ${p}`);
    }
  }
  if (href !== null) {
    const p = problem("href", href);
    if (p) {
      throw new InlineRefused(`new <${v.tag}>: ${p}`);
    }
  }
}
