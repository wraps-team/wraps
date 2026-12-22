// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the strings are generated source.
// The codemod behind `migrateVariables`: hand-written `{{name}}` strings in a
// template rewritten as JSX over the component's props. It only
// reads the syntax tree and writes text patches; nothing is run.
//
// It runs in-process in the API (guarantee (c)): the walk is a loop over an
// explicit stack, each node is visited once, the bindings in scope are
// counted as the walk goes, and every literal is scanned once.
import type * as t from "@babel/types";
import { applyPatches, type Patch } from "./inline/plan";
import { parseEntryTree, TemplateParseError, unwrap } from "./parse";
import { URL_PROPS } from "./props";
import { BLOCKED_KEYS, LIMITS } from "./values";
import { findTypeDeclaration, propsMembers } from "./variable-schema";

/** Where a site is in the source given: 1-based line and column. */
export type MigrationSite = { line: number; column: number };

export type MigrationResult = {
  source: string;
  /**
   * The sites rewritten. `engine-only` marks one that either compiles the same
   * only in the engine's opt-in mode (elsewhere it would keep one branch), or
   * is computed by the template's own code and may differ there too.
   */
  migrated: Array<{ site: MigrationSite; kind: "bare" | "engine-only" }>;
  /** The sites left as they were; `engine-only` as a reason means asked for. */
  skipped: Array<{ site: MigrationSite; reason: string }>;
};

export type MigrateOptions = {
  /**
   * The file's path relative to the project's `wraps/` directory. Only a
   * template entry is rewritten: a library file's callers would not pass the
   * props a rewrite adds to it.
   */
  path: string;
  /**
   * `false` leaves every `engine-only` site unrewritten: those that compile the
   * same only in the engine's opt-in mode, and those the template's own code
   * computes with, which may differ there too.
   */
  engineOnly?: boolean;
};

const PATH = "template.tsx";
const LOWERCASE = /^[a-z]/;

// A top-level `templates/<name>.ts(x)` without a leading `_`: what the CLI's
// `discoverTemplates` pushes. The template store's `validateLibraryPath`
// refuses the same paths as library files; the tests here run its table.
const TEMPLATE_ENTRY = /^templates\/(?!_)[^/]+\.tsx?$/;
const isTemplateEntry = (path: string): boolean =>
  TEMPLATE_ENTRY.test(path) && !path.endsWith(".d.ts");

const OUTSIDE = "outside the template's default-export component";
const MODULE_EXPORT = "module export";
const PARAM_DEFAULT = "in a parameter default";
const NOT_DESTRUCTURED = "props are not destructured";
const RAW = "raw HTML variable";
const NOT_A_FORM = "not a form the codemod rewrites";
const SHARED = "a block tag shares a string with other content";
const UNMATCHED = "block tags aren't matching siblings";
const DOTTED_CONDITION = "a condition on a dotted name";
const RESERVED_NAME = "the name is a JavaScript reserved word";
const BLOCKED_NAME = "the name is not allowed";
const SHADOWED = "name is shadowed at this site";
const REST = "props destructure has a rest element";
const REQUIRED_FALLBACK = "a fallback on a required prop";
const UNPARSEABLE = "the rewrite would not parse";
const URL_CONDITIONAL = "a conditional can't go in a URL attribute";
const PREVIEW = "a conditional in <Preview> must hold text";
const EXPRESSIONS = "template literal with expressions";
const REFERENCES = "written with character references";
const ENGINE_ONLY = "engine-only";

// Words that can't name a binding in a module, and the globals a new prop
// would hide.
const RESERVED: ReadonlySet<string> = new Set(
  (
    "arguments await break case catch class const continue debugger default " +
    "delete do else enum eval export extends false finally for function if " +
    "implements import in instanceof interface let new null package private " +
    "protected public return static super switch this throw true try typeof " +
    "var void while with yield undefined NaN Infinity"
  ).split(" ")
);

// ---------------------------------------------------------------------------
// One literal.

type Part =
  | { type: "text"; text: string }
  | { type: "var"; name: string; fallback?: string }
  | { type: "if"; name: string; set: Part[]; unset?: Part[] };

type Literal = {
  parts: Part[];
  /** Every name the parts read, in order. */
  names: string[];
  /** The names tested by a block, or by a fallback. */
  conditions: string[];
  /** The names written with a `|fallback`. */
  fallbacks: string[];
};

const SEGMENT = "[A-Za-z_][A-Za-z0-9_]*";
const NAME = `${SEGMENT}(?:\\.${SEGMENT})*`;
// Groups: 1 raw, 2 `#if` name, 3 `else`, 4 `/if`, 5 name, 6 fallback.
const TAG = new RegExp(
  `\\{\\{(?:\\{(${NAME})\\}|#if (${NAME})|(else)|(/if)|(${NAME})(?:\\|([^{}\\\\]{0,256}))?)\\}\\}`,
  "y"
);
const MAX_NESTING = 32;

type Frame = { block: Part & { type: "if" }; outer: Part[] };

/** The literal as parts, or why it isn't one the codemod rewrites. */
function readLiteral(value: string): Literal | string {
  const parts: Part[] = [];
  const names: string[] = [];
  const conditions: string[] = [];
  const fallbacks: string[] = [];
  const open: Frame[] = [];
  let into = parts;
  let from = 0;
  const flush = (to: number) => {
    if (to > from) {
      into.push({ type: "text", text: value.slice(from, to) });
    }
  };
  for (
    let at = value.indexOf("{{");
    at !== -1;
    at = value.indexOf("{{", from)
  ) {
    TAG.lastIndex = at;
    const m = TAG.exec(value);
    if (m === null || (at > 0 && value.charAt(at - 1) === "\\")) {
      return NOT_A_FORM;
    }
    const [tag, raw, test, otherwise, close, name, fallback] = m;
    if (raw !== undefined) {
      return RAW;
    }
    if (value.charAt(at + tag.length) === "}") {
      return NOT_A_FORM;
    }
    flush(at);
    from = at + tag.length;
    const read = test ?? name;
    if (read !== undefined) {
      if (read.length > LIMITS.variableName || read === "each") {
        return NOT_A_FORM;
      }
      names.push(read);
    }
    if (test !== undefined) {
      if (open.length >= MAX_NESTING) {
        return NOT_A_FORM;
      }
      const block: Frame["block"] = { type: "if", name: test, set: [] };
      conditions.push(test);
      into.push(block);
      open.push({ block, outer: into });
      into = block.set;
    } else if (otherwise !== undefined) {
      const top = open.at(-1);
      if (top === undefined || top.block.unset) {
        return SHARED;
      }
      top.block.unset = [];
      into = top.block.unset;
    } else if (close !== undefined) {
      const top = open.pop();
      if (top === undefined) {
        return SHARED;
      }
      // The engine writes no `{{else}}` before an empty branch.
      if (top.block.unset?.length === 0) {
        return NOT_A_FORM;
      }
      into = top.outer;
    } else {
      const trimmed = fallback?.trim();
      if (trimmed === "") {
        return NOT_A_FORM;
      }
      if (trimmed !== undefined) {
        conditions.push(name as string);
        fallbacks.push(name as string);
      }
      into.push({ type: "var", name: name as string, fallback: trimmed });
    }
  }
  if (open.length > 0) {
    return SHARED;
  }
  flush(value.length);
  return { parts, names, conditions, fallbacks };
}

/** Why a name can't become a prop read, whatever the site. */
function nameProblem(name: string): string | null {
  const segments = name.split(".");
  if (RESERVED.has(segments[0] as string)) {
    return RESERVED_NAME;
  }
  // The engine refuses `.length` on a variable.
  const blocked = segments.some(
    (s, i) => BLOCKED_KEYS.has(s) || (i > 0 && s === "length")
  );
  return blocked ? BLOCKED_NAME : null;
}

function literalProblem(literal: Literal): string | null {
  for (const name of literal.names) {
    const problem = nameProblem(name);
    if (problem !== null) {
      return problem;
    }
  }
  return literal.conditions.some((n) => n.includes("."))
    ? DOTTED_CONDITION
    : null;
}

// ---------------------------------------------------------------------------
// Writing JavaScript.

function templateText(text: string): string {
  return (
    text
      .replaceAll("\\", "\\\\")
      .replaceAll("`", "\\`")
      .replaceAll("${", "\\${")
      // As escapes: a line break written raw would not match the file's.
      .replaceAll("\r", "\\r")
      .replaceAll("\n", "\\n")
  );
}

/** The parts as one expression, and whether it needs parentheses inside another. */
function expression(parts: readonly Part[]): { code: string; loose: boolean } {
  const [first] = parts;
  if (parts.length === 0) {
    return { code: '""', loose: false };
  }
  if (parts.length === 1 && first?.type === "text") {
    return { code: JSON.stringify(first.text), loose: false };
  }
  if (parts.length === 1 && first && first.type !== "text") {
    return {
      code: bare(first),
      loose: first.type === "if" || first.fallback !== undefined,
    };
  }
  const body = parts.map((p) =>
    p.type === "text" ? templateText(p.text) : `\${${bare(p)}}`
  );
  return { code: `\`${body.join("")}\``, loose: false };
}

function bare(part: Exclude<Part, { type: "text" }>): string {
  if (part.type === "var") {
    return part.fallback === undefined
      ? part.name
      : `${part.name} || ${JSON.stringify(part.fallback)}`;
  }
  return `${part.name} ? ${expression(part.set).code} : ${expression(part.unset ?? []).code}`;
}

// Parents whose child expression needs no parentheses.
const OPEN_PARENTS: ReadonlySet<string> = new Set([
  "ArrayExpression",
  "ArrowFunctionExpression",
  "CallExpression",
  "JSXAttribute",
  "JSXExpressionContainer",
  "ObjectProperty",
  "ReturnStatement",
  "VariableDeclarator",
]);

// ---------------------------------------------------------------------------
// Bindings.

const start = (n: t.Node): number => n.start ?? 0;
const end = (n: t.Node): number => n.end ?? 0;

function childNodes(node: t.Node): t.Node[] {
  const out: t.Node[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "extra" || key.endsWith("Comments")) {
      continue;
    }
    for (const v of Array.isArray(value) ? value : [value]) {
      if (v && typeof v === "object" && typeof v.type === "string") {
        out.push(v as t.Node);
      }
    }
  }
  return out;
}

/** The names a parameter or declaration pattern binds. */
function patternNames(pattern: t.Node | null | undefined): string[] {
  const names: string[] = [];
  const stack = pattern ? [pattern] : [];
  while (stack.length > 0) {
    // `x! = …` and `(x as string) = …` assign to `x`.
    const p = unwrap(stack.pop() as t.Node);
    if (p.type === "Identifier") {
      names.push(p.name);
    } else if (p.type === "AssignmentPattern") {
      stack.push(p.left);
    } else if (p.type === "RestElement") {
      stack.push(p.argument);
    } else if (p.type === "ObjectPattern") {
      for (const prop of p.properties) {
        stack.push(prop.type === "RestElement" ? prop : (prop.value as t.Node));
      }
    } else if (p.type === "ArrayPattern") {
      for (const el of p.elements) {
        if (el) {
          stack.push(el);
        }
      }
    }
  }
  return names;
}

/** The names a node assigns to after they are bound. */
function assignedNames(node: t.Node): string[] {
  if (node.type === "AssignmentExpression") {
    return patternNames(node.left);
  }
  if (node.type === "UpdateExpression") {
    return patternNames(node.argument);
  }
  const loop = node.type === "ForOfStatement" || node.type === "ForInStatement";
  return loop && node.left.type !== "VariableDeclaration"
    ? patternNames(node.left)
    : [];
}

/** The names a statement list declares for itself. */
function declaredNames(statements: readonly t.Statement[]): string[] {
  const names: string[] = [];
  for (const statement of statements) {
    const s =
      statement.type === "ExportNamedDeclaration" ||
      statement.type === "ExportDefaultDeclaration"
        ? statement.declaration
        : statement;
    if (s?.type === "VariableDeclaration") {
      for (const d of s.declarations) {
        for (const name of patternNames(d.id)) {
          names.push(name);
        }
      }
    } else if (s?.type === "ImportDeclaration") {
      for (const specifier of s.specifiers) {
        names.push(specifier.local.name);
      }
    } else if (
      (s?.type === "FunctionDeclaration" ||
        s?.type === "ClassDeclaration" ||
        s?.type === "TSEnumDeclaration") &&
      s.id
    ) {
      names.push(s.id.name);
    }
  }
  return names;
}

const isFunction = (n: t.Node): n is t.Function =>
  n.type === "FunctionDeclaration" ||
  n.type === "FunctionExpression" ||
  n.type === "ArrowFunctionExpression" ||
  n.type === "ObjectMethod" ||
  n.type === "ClassMethod" ||
  n.type === "ClassPrivateMethod";

/** `var` names in a function or module body, which belong to all of it. */
function hoisted(body: t.Node): string[] {
  const names: string[] = [];
  const stack = [body];
  while (stack.length > 0) {
    const n = stack.pop() as t.Node;
    if (n.type === "VariableDeclaration" && n.kind === "var") {
      for (const d of n.declarations) {
        for (const name of patternNames(d.id)) {
          names.push(name);
        }
      }
    }
    for (const child of childNodes(n)) {
      if (!isFunction(child)) {
        stack.push(child);
      }
    }
  }
  return names;
}

/** The names `node` brings into scope for what is inside it. */
function scopeNames(node: t.Node): string[] {
  if (isFunction(node)) {
    const names = node.params.flatMap((p) => patternNames(p));
    if (node.type === "FunctionExpression" && node.id) {
      names.push(node.id.name);
    }
    return names.concat(hoisted(node.body));
  }
  switch (node.type) {
    case "Program":
      return declaredNames(node.body).concat(hoisted(node));
    case "BlockStatement":
    case "StaticBlock":
      return declaredNames(node.body);
    case "SwitchStatement":
      return declaredNames(node.cases.flatMap((c) => c.consequent));
    case "ForStatement":
      return node.init?.type === "VariableDeclaration"
        ? declaredNames([node.init])
        : [];
    case "ForInStatement":
    case "ForOfStatement":
      return node.left.type === "VariableDeclaration"
        ? declaredNames([node.left])
        : [];
    case "CatchClause":
      return patternNames(node.param);
    case "ClassExpression":
      return node.id ? [node.id.name] : [];
    default:
      return [];
  }
}

type PropsPattern = {
  pattern: t.ObjectPattern | null;
  /** Names bound from the prop of the same name: `{ a }`, `{ a: a }`, `{ a = 1 }`. */
  bound: Set<string>;
  /** Names the parameters bind any other way. */
  others: string[];
  rest: boolean;
};

function propsPattern(component: t.Function | null): PropsPattern {
  const out: PropsPattern = {
    pattern: null,
    bound: new Set(),
    others: [],
    rest: false,
  };
  const [first, ...more] = component?.params ?? [];
  // Pushed one at a time: `concat` in a loop copies the list every time.
  const other = (pattern: t.Node | null | undefined) => {
    for (const name of patternNames(pattern)) {
      out.others.push(name);
    }
  };
  for (const p of more) {
    other(p);
  }
  const holder = first?.type === "AssignmentPattern" ? first.left : first;
  if (holder?.type !== "ObjectPattern") {
    other(holder);
    return out;
  }
  out.pattern = holder;
  for (const p of holder.properties) {
    if (p.type === "RestElement") {
      out.rest = true;
      other(p);
      continue;
    }
    const value = p.value.type === "AssignmentPattern" ? p.value.left : p.value;
    if (
      !p.computed &&
      p.key.type === "Identifier" &&
      value.type === "Identifier" &&
      value.name === p.key.name
    ) {
      out.bound.add(value.name);
    } else {
      other(value);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// The walk.

type Context = {
  parent: t.Node | null;
  component: boolean;
  inFunction: boolean;
  exported: boolean;
  parameter: boolean;
  url: boolean;
  preview: boolean;
  /** The element these nodes belong to is an HTML tag, a React Email component or a fragment. */
  native: boolean;
  /** A string here goes straight into the markup. */
  direct: boolean;
  /** Inside a native element's `style` attribute. */
  style: boolean;
};

type Candidate = {
  at: number;
  site: MigrationSite;
  /** Props the rewrite reads, dotted names included. */
  names: string[];
  engineOnly: boolean;
  patches: Patch[];
};

type Walk = {
  props: PropsPattern;
  /** How many bindings of a name are in scope, the props destructure aside. */
  scope: Map<string, number>;
  /** Names the component reads that nothing in the file binds. */
  globals: Set<string>;
  /** Names assigned anywhere in the component: a read may not be the prop. */
  assigned: Set<string>;
  isEntry: boolean;
  /** The components imported from React Email. */
  reactEmail: Set<string>;
  isRequired(name: string): boolean;
  isNumber(name: string): boolean;
  candidates: Candidate[];
  skipped: Array<{ at: number; site: MigrationSite; reason: string }>;
  /** Tag literals already handled with their siblings. */
  tags: Set<t.Node>;
};

function siteOf(node: t.Node): MigrationSite {
  const at = node.loc?.start;
  return { line: at?.line ?? 0, column: (at?.column ?? 0) + 1 };
}

function skip(walk: Walk, node: t.Node, reason: string): void {
  walk.skipped.push({ at: start(node), site: siteOf(node), reason });
}

/** Why nothing at this place can read a prop. */
function placeProblem(walk: Walk, ctx: Context): string | null {
  if (!walk.isEntry) {
    return OUTSIDE;
  }
  if (!ctx.component) {
    return !ctx.inFunction && ctx.exported ? MODULE_EXPORT : OUTSIDE;
  }
  if (ctx.parameter) {
    return PARAM_DEFAULT;
  }
  return walk.props.pattern ? null : NOT_DESTRUCTURED;
}

const isShadowed = (walk: Walk, name: string): boolean =>
  (walk.scope.get(name.split(".")[0] as string) ?? 0) > 0;

/** The text of a string or of a template literal with no expression. */
function literalValue(node: t.Node): string | null {
  if (node.type === "StringLiteral") {
    return node.value;
  }
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? null;
  }
  return null;
}

function visitLiteral(
  walk: Walk,
  node: t.Node,
  value: string,
  ctx: Context
): void {
  const literal = readLiteral(value);
  if (literal === RAW && walk.isEntry) {
    skip(walk, node, RAW);
    return;
  }
  const place = placeProblem(walk, ctx);
  if (place !== null) {
    skip(walk, node, place);
    return;
  }
  if (typeof literal === "string") {
    skip(walk, node, literal);
    return;
  }
  const conditional = literal.conditions.length > 0;
  const problem =
    literalProblem(literal) ??
    (literal.names.some((n) => isShadowed(walk, n)) ? SHADOWED : null) ??
    (conditional && ctx.url ? URL_CONDITIONAL : null) ??
    (literal.fallbacks.some((n) => walk.isRequired(n))
      ? REQUIRED_FALLBACK
      : null);
  if (problem !== null) {
    skip(walk, node, problem);
    return;
  }
  const { code, loose } = expression(literal.parts);
  const parent = ctx.parent?.type ?? "";
  let text = loose && !OPEN_PARENTS.has(parent) ? `(${code})` : code;
  if (parent === "JSXAttribute") {
    text = `{${text}}`;
  }
  walk.candidates.push({
    at: start(node),
    site: siteOf(node),
    names: literal.names,
    // A value read by code first (a constant, another component's prop) is a
    // truthy string in default mode and a variable in the other.
    engineOnly:
      !ctx.direct || conditional || literal.names.some((n) => n.includes(".")),
    patches: [{ start: start(node), end: end(node), text }],
  });
}

// A literal that is one block tag, and nothing else.
const ONE_TAG = new RegExp(`^\\{\\{(?:#if (${NAME})|(else)|(/if))\\}\\}$`);

type Group = {
  name: string;
  open: t.JSXExpressionContainer;
  otherwise?: t.JSXExpressionContainer;
  /** Stray block tags seen before it opened. */
  stray: number;
  broken: boolean;
};

/**
 * Blocks written as separate `{"{{#if x}}"}` … `{"{{/if}}"}` siblings, around
 * other children. The siblings between stay as they are, inside a fragment,
 * so the split of the children is the same.
 */
function visitChildren(
  walk: Walk,
  children: readonly t.Node[],
  ctx: Context
): void {
  const open: Group[] = [];
  const unmatched: t.Node[] = [];
  let stray = 0;
  for (const child of children) {
    if (child.type !== "JSXExpressionContainer") {
      continue;
    }
    const literal = child.expression;
    const value = literalValue(literal);
    const tag = value === null ? null : ONE_TAG.exec(value);
    if (tag === null) {
      if (value !== null && readLiteral(value) === SHARED) {
        stray += 1;
      }
      continue;
    }
    walk.tags.add(literal);
    const [, name, otherwise] = tag;
    const top = open.at(-1);
    if (name !== undefined) {
      open.push({ name, open: child, stray, broken: false });
    } else if (top === undefined) {
      unmatched.push(literal);
    } else if (otherwise !== undefined) {
      top.broken ||= top.otherwise !== undefined;
      if (top.otherwise) {
        unmatched.push(literal);
      } else {
        top.otherwise = child;
      }
    } else {
      open.pop();
      if (top.broken || top.stray !== stray) {
        unmatched.push(top.open.expression, literal);
        if (top.otherwise) {
          unmatched.push(top.otherwise.expression);
        }
      } else {
        visitGroup(walk, top, child, ctx);
      }
    }
  }
  for (const group of open) {
    unmatched.push(group.open.expression);
    if (group.otherwise) {
      unmatched.push(group.otherwise.expression);
    }
  }
  for (const literal of unmatched) {
    skip(walk, literal, placeProblem(walk, ctx) ?? UNMATCHED);
  }
}

function visitGroup(
  walk: Walk,
  group: Group,
  close: t.JSXExpressionContainer,
  ctx: Context
): void {
  const { name, open, otherwise } = group;
  const node = open.expression;
  const problem =
    placeProblem(walk, ctx) ??
    nameProblem(name) ??
    (name.includes(".") ? DOTTED_CONDITION : null) ??
    (isShadowed(walk, name) ? SHADOWED : null) ??
    (ctx.preview ? PREVIEW : null);
  if (problem !== null) {
    skip(walk, node, problem);
    return;
  }
  const patch = (at: t.Node, text: string) => ({
    start: start(at),
    end: end(at),
    text,
  });
  // `&&` is refused on a number: React shows 0 where a send shows nothing.
  const ternary = otherwise !== undefined || walk.isNumber(name);
  const patches = [patch(open, `{${name} ${ternary ? "?" : "&&"} (<>`)];
  if (otherwise) {
    patches.push(patch(otherwise, "</>) : (<>"));
  }
  patches.push(patch(close, ternary && !otherwise ? "</>) : null}" : "</>)}"));
  walk.candidates.push({
    at: start(node),
    site: siteOf(node),
    names: [name],
    engineOnly: true,
    patches,
  });
}

const TS_EXPRESSIONS: ReadonlySet<string> = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
]);

/** A node that names something rather than reading it or holding a value. */
function isKey(node: t.Node, parent: t.Node | null): boolean {
  switch (parent?.type) {
    case "MemberExpression":
    case "OptionalMemberExpression":
      return !parent.computed && parent.property === node;
    case "ObjectProperty":
    case "ObjectMethod":
    case "ClassProperty":
    case "ClassMethod":
      // A shorthand's key and value are two nodes at one place: the value
      // is the read.
      return !parent.computed && parent.key === node;
    case "ImportDeclaration":
    case "ExportNamedDeclaration":
    case "ExportAllDeclaration":
      return "source" in parent && parent.source === node;
    case "ImportSpecifier":
    case "ExportSpecifier":
    case "BreakStatement":
    case "ContinueStatement":
      return true;
    case "LabeledStatement":
      // Its body is code like any other.
      return node === parent.label;
    default:
      return false;
  }
}

/** Look at one node, and return the context its children are in. */
function visit(walk: Walk, node: t.Node, ctx: Context): Context {
  const inside: Context = { ...ctx, parent: node, direct: false };
  const value = literalValue(node);
  if (value !== null) {
    if (
      value.includes("{{") &&
      !walk.tags.has(node) &&
      ctx.parent?.type !== "TaggedTemplateExpression"
    ) {
      visitLiteral(walk, node, value, ctx);
    }
    return inside;
  }
  switch (node.type) {
    case "Identifier":
      if (ctx.component && !walk.scope.get(node.name)) {
        walk.globals.add(node.name);
      }
      break;
    case "TemplateLiteral":
      if (node.quasis.some((q) => q.value.cooked?.includes("{{"))) {
        skip(walk, node, placeProblem(walk, ctx) ?? EXPRESSIONS);
      }
      break;
    case "JSXText":
      if (node.value.includes("{{")) {
        skip(walk, node, placeProblem(walk, ctx) ?? REFERENCES);
      }
      break;
    case "JSXAttribute": {
      const name = node.name.type === "JSXIdentifier" ? node.name.name : "";
      inside.url = URL_PROPS.has(name);
      inside.direct = ctx.native;
      inside.style = ctx.native && name === "style";
      break;
    }
    case "JSXExpressionContainer":
      inside.direct =
        ctx.parent?.type === "JSXElement" || ctx.parent?.type === "JSXFragment"
          ? ctx.native
          : ctx.direct;
      break;
    case "ObjectExpression":
      inside.direct = ctx.direct && ctx.style;
      break;
    case "ObjectProperty":
      inside.direct = ctx.direct;
      // Only the style record's own values: a nested one is not a style.
      inside.style = false;
      break;
    case "JSXElement":
    case "JSXFragment":
      inside.url = false;
      inside.style = false;
      inside.native =
        node.type === "JSXFragment" || isNative(walk, node.openingElement.name);
      if (
        node.type === "JSXElement" &&
        node.openingElement.name.type === "JSXIdentifier" &&
        node.openingElement.name.name === "Preview"
      ) {
        inside.preview = true;
      }
      visitChildren(walk, node.children, inside);
      break;
    case "ExportNamedDeclaration":
    case "ExportDefaultDeclaration":
      inside.exported = true;
      break;
    default:
      break;
  }
  return inside;
}

function isNative(walk: Walk, name: t.JSXOpeningElement["name"]): boolean {
  return (
    name.type === "JSXIdentifier" &&
    (LOWERCASE.test(name.name) || walk.reactEmail.has(name.name))
  );
}

function walkProgram(
  walk: Walk,
  program: t.Program,
  component: t.Function | null
): void {
  type Step = { node: t.Node; ctx: Context } | { leave: string[] };
  const top: Context = {
    parent: null,
    component: false,
    inFunction: false,
    exported: false,
    parameter: false,
    url: false,
    preview: false,
    native: false,
    direct: false,
    style: false,
  };
  const stack: Step[] = [{ node: program, ctx: top }];
  const count = (name: string, by: number) =>
    walk.scope.set(name, (walk.scope.get(name) ?? 0) + by);
  while (stack.length > 0) {
    const step = stack.pop() as Step;
    if ("leave" in step) {
      for (const name of step.leave) {
        count(name, -1);
      }
      continue;
    }
    const { node } = step;
    let { ctx } = step;
    if (isKey(node, ctx.parent)) {
      continue;
    }
    if (node.type.startsWith("TS")) {
      if (TS_EXPRESSIONS.has(node.type)) {
        stack.push({ node: unwrap(node), ctx });
      }
      continue;
    }
    const isComponent = node === component;
    let names: string[];
    if (isComponent) {
      const fn = node as t.Function;
      names = walk.props.others.concat(hoisted(fn.body));
      if (fn.type === "FunctionExpression" && fn.id) {
        names.push(fn.id.name);
      }
      ctx = { ...ctx, component: true };
    } else {
      names = scopeNames(node);
    }
    if (names.length > 0) {
      for (const name of names) {
        count(name, 1);
      }
      stack.push({ leave: names });
    }
    if (ctx.component) {
      for (const name of assignedNames(node)) {
        walk.assigned.add(name);
      }
    }
    const inside = visit(walk, node, ctx);
    if (isFunction(node)) {
      inside.inFunction = true;
    }
    const params = new Set<t.Node>(
      isComponent ? (node as t.Function).params : []
    );
    const children = childNodes(node);
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i] as t.Node;
      stack.push({
        node: child,
        ctx: params.has(child) ? { ...inside, parameter: true } : inside,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// The destructure and the `Props` type.

/** The names' tree of members, for the type of a dotted read. */
type Shape = Map<string, Shape>;

function memberType(shape: Shape): string {
  if (shape.size === 0) {
    return "string";
  }
  const members = [...shape].map(
    ([name, inner]) => `${name}?: ${memberType(inner)}`
  );
  return `{ ${members.join("; ")} }`;
}

function shapeOf(names: readonly string[]): Shape {
  const root: Shape = new Map();
  for (const name of names) {
    let at = root;
    for (const segment of name.split(".")) {
      let next = at.get(segment);
      if (!next) {
        next = new Map();
        at.set(segment, next);
      }
      at = next;
    }
  }
  return root;
}

function patternPatch(
  pattern: t.ObjectPattern,
  names: readonly string[]
): Patch {
  const last = pattern.properties.at(-1);
  if (last) {
    return { start: end(last), end: end(last), text: `, ${names.join(", ")}` };
  }
  // After the brace, so a comment inside the braces stays.
  const at = start(pattern) + 1;
  return { start: at, end: at, text: ` ${names.join(", ")} ` };
}

/** The literal type or interface body that declares the props, if there is one. */
function propsType(
  file: t.File,
  pattern: t.ObjectPattern
): { node: t.Node; members: t.TSTypeElement[] } | null {
  const annotation = pattern.typeAnnotation;
  if (annotation?.type !== "TSTypeAnnotation") {
    return null;
  }
  let type: t.Node = annotation.typeAnnotation;
  if (
    type.type === "TSTypeReference" &&
    type.typeName.type === "Identifier" &&
    !type.typeArguments
  ) {
    const decl = findTypeDeclaration(file, type.typeName.name);
    if (decl === null || decl.typeParameters) {
      return null;
    }
    if (decl.type === "TSInterfaceDeclaration") {
      // An inherited member could clash with one added here.
      return decl.extends?.length
        ? null
        : { node: decl.body, members: decl.body.body };
    }
    type = decl.typeAnnotation;
  }
  return type.type === "TSTypeLiteral"
    ? { node: type, members: type.members }
    : null;
}

/** Add the missing `names` to the props type as optional members. */
function typePatch(
  source: string,
  file: t.File,
  pattern: t.ObjectPattern,
  names: readonly string[],
  shape: Shape
): Patch | null {
  const type = propsType(file, pattern);
  if (!type) {
    return null;
  }
  const present = new Set<string>();
  for (const m of type.members) {
    if ("key" in m) {
      const { key } = m;
      if (key.type === "Identifier") {
        present.add(key.name);
      } else if (key.type === "StringLiteral") {
        present.add(key.value);
      }
    }
  }
  const added = names
    .filter((n) => !present.has(n))
    .map((n) => `${n}?: ${memberType(shape.get(n) as Shape)}`);
  if (added.length === 0) {
    return null;
  }
  const last = type.members.at(-1);
  if (!last) {
    const at = start(type.node) + 1;
    return { start: at, end: at, text: ` ${added.join("; ")} ` };
  }
  const closed = ";,".includes(source.charAt(end(last) - 1));
  const lineStart = source.lastIndexOf("\n", start(last)) + 1;
  const indent = source.slice(lineStart, start(last));
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  let text: string;
  if (lineStart > start(type.node) && indent.trim() === "") {
    const lines = added.join(`;${eol}${indent}`);
    text = `${closed ? "" : ";"}${eol}${indent}${lines}${closed ? ";" : ""}`;
  } else {
    text = `${closed ? " " : "; "}${added.join("; ")}${closed ? ";" : ""}`;
  }
  return { start: end(last), end: end(last), text };
}

// ---------------------------------------------------------------------------

const WORD_BEFORE = /(?:[$\p{ID_Continue}]|\u200c|\u200d)$/u;
const WORD_AFTER = /^(?:[$\p{ID_Continue}]|\u200c|\u200d)/u;

/** `return"…"` must not become `returnx`: keep the words apart. */
function spaced(source: string, { start: from, end: to, text }: Patch): Patch {
  const before =
    WORD_BEFORE.test(source.slice(Math.max(0, from - 2), from)) &&
    WORD_AFTER.test(text);
  const after =
    WORD_BEFORE.test(text) && WORD_AFTER.test(source.slice(to, to + 2));
  return {
    start: from,
    end: to,
    text: `${before ? " " : ""}${text}${after ? " " : ""}`,
  };
}

function parses(source: string): boolean {
  try {
    parseEntryTree({ [PATH]: source }, PATH, source, false);
    return true;
  } catch (err) {
    if (err instanceof TemplateParseError) {
      return false;
    }
    throw err;
  }
}

/**
 * Rewrite the template's hand-written `{{name}}` strings as JSX over its
 * default export's props. Everything outside the rewritten sites is returned
 * byte for byte. Throws `TemplateParseError` for a source over the size or
 * JSX caps, or one that doesn't parse.
 *
 * A template that another template imports is not seen from here: it is
 * rewritten as an entry, and its importer would not pass the added props. A
 * caller that has the other files must refuse it.
 */
export function migrateVariables(
  source: string,
  options: MigrateOptions
): MigrationResult {
  if (source.length > LIMITS.sourceBytes) {
    throw new TemplateParseError(
      PATH,
      `the source is over ${LIMITS.sourceBytes} characters`
    );
  }
  const entry = parseEntryTree({ [PATH]: source }, PATH, source, false);
  const props = propsPattern(entry.component);
  const members = propsMembers(entry);
  const walk: Walk = {
    props,
    scope: new Map(),
    globals: new Set(),
    assigned: new Set(),
    isEntry: isTemplateEntry(options.path),
    reactEmail: new Set(
      [...entry.file.imports]
        .filter(([, from]) => from.from === "@react-email/components")
        .map(([local]) => local)
    ),
    isRequired: (name) => members?.get(name)?.optional === false,
    isNumber: (name) => members?.get(name)?.mayBeNumber === true,
    candidates: [],
    skipped: [],
    tags: new Set(),
  };
  walkProgram(walk, entry.file.ast.program, entry.component);

  const migrated: Candidate[] = [];
  const added = new Set<string>();
  const read: string[] = [];
  for (const c of walk.candidates.sort((a, b) => a.at - b.at)) {
    const missing = c.names
      .map((n) => n.split(".")[0] as string)
      .filter((n) => !props.bound.has(n));
    let reason: string | null = null;
    if (
      c.names.some((n) => walk.assigned.has(n.split(".")[0] as string)) ||
      missing.some((n) => walk.globals.has(n))
    ) {
      reason = SHADOWED;
    } else if (missing.length > 0 && props.rest) {
      reason = REST;
    } else if (c.engineOnly && options.engineOnly === false) {
      reason = ENGINE_ONLY;
    }
    if (reason !== null) {
      walk.skipped.push({ at: c.at, site: c.site, reason });
      continue;
    }
    migrated.push(c);
    for (const n of missing) {
      added.add(n);
    }
    for (const n of c.names) {
      read.push(n);
    }
  }

  const patches = migrated.flatMap((c) => c.patches);
  if (added.size > 0 && props.pattern) {
    const names = [...added];
    patches.push(patternPatch(props.pattern, names));
    const type = typePatch(
      source,
      entry.file.ast,
      props.pattern,
      names,
      shapeOf(read)
    );
    if (type) {
      patches.push(type);
    }
  }
  const out = applyPatches(
    source,
    patches.map((p) => spaced(source, p))
  );
  const broken = patches.length > 0 && !parses(out);
  if (broken) {
    for (const { at, site } of migrated) {
      walk.skipped.push({ at, site, reason: UNPARSEABLE });
    }
  }
  return {
    source: broken ? source : out,
    migrated: broken
      ? []
      : migrated.map((c) => ({
          site: c.site,
          kind: c.engineOnly ? "engine-only" : "bare",
        })),
    skipped: walk.skipped
      .sort((a, b) => a.at - b.at)
      .map(({ site, reason }) => ({ site, reason })),
  };
}
