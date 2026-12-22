// TSX -> document tree. Every node keeps its source ranges so ops can be
// applied as text patches (ported from plans/template-editor/spike/src/parse.mjs).
import { parse as babelParse } from "@babel/parser";
import type * as t from "@babel/types";
import {
  ALLOWED_PACKAGES,
  assertModuleSet,
  isRelative,
  resolveRelative,
} from "./module-set";
import { sha256Hex } from "./sha256";
import type {
  CodeNode,
  Doc,
  DocNode,
  DocProp,
  ElementNode,
  Issue,
  ModuleSet,
  PropValue,
  SourceRange,
} from "./types";
import { BLOCKED_KEYS, LIMITS, nullObject } from "./values";

export class TemplateParseError extends Error {
  readonly path: string;
  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = "TemplateParseError";
    this.path = path;
  }
}

export function parseTsx(source: string, path = "template.tsx"): t.File {
  try {
    return babelParse(source, {
      sourceType: "module",
      plugins: ["jsx", "typescript"],
    });
  } catch (err) {
    throw new TemplateParseError(
      path,
      err instanceof Error ? err.message : String(err)
    );
  }
}

/**
 * Length of the run of `chars` at the end of `s`. A backwards loop: an
 * unanchored `/[ ]+$/` backtracks quadratically on a long run of spaces
 * followed by another character.
 */
export function trailingRun(s: string, chars: string): number {
  let i = s.length;
  while (i > 0 && chars.includes(s.charAt(i - 1))) {
    i -= 1;
  }
  return s.length - i;
}

/** Length of the run of `chars` at the start of `s`. */
export function leadingRun(s: string, chars: string): number {
  let i = 0;
  while (i < s.length && chars.includes(s.charAt(i))) {
    i += 1;
  }
  return i;
}

/** Babel's JSX whitespace algorithm (what React's JSX transform does to JSXText). */
export function cleanJSXText(str: string): string {
  const lines = str.split(/\r\n|\n|\r/);
  let lastNonEmpty = 0;
  lines.forEach((l, i) => {
    if (/[^ \t]/.test(l)) {
      lastNonEmpty = i;
    }
  });
  let result = "";
  lines.forEach((line, i) => {
    const isFirst = i === 0;
    const isLast = i === lines.length - 1;
    let text = line.replace(/\t/g, " ");
    if (!isFirst) {
      text = text.slice(leadingRun(text, " "));
    }
    if (!isLast) {
      text = text.slice(0, text.length - trailingRun(text, " "));
    }
    if (text) {
      if (i !== lastNonEmpty) {
        text += " ";
      }
      result += text;
    }
  });
  return result;
}

const TS_WRAPPERS = new Set([
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "ParenthesizedExpression",
]);

/** Strip TypeScript-only wrappers (`as`, `!`, `satisfies`) and parentheses. */
export function unwrap(node: t.Node): t.Node {
  let e = node;
  while (TS_WRAPPERS.has(e.type)) {
    e = (e as t.TSAsExpression).expression;
  }
  return e;
}

const start = (n: t.Node): number => n.start ?? 0;
const end = (n: t.Node): number => n.end ?? 0;

function isMemberChain(node: t.Node): boolean {
  const e = unwrap(node);
  if (e.type === "Identifier") {
    return true;
  }
  if (e.type === "MemberExpression" && !e.computed) {
    return isMemberChain(e.object);
  }
  return false;
}

/** Why an expression is outside the editable subset. */
export function reasonOf(node: t.Node): string {
  const e = unwrap(node);
  switch (e.type) {
    case "ConditionalExpression":
      return "conditional (?:)";
    case "LogicalExpression":
      return `logical (${e.operator})`;
    case "CallExpression": {
      const callee = unwrap(e.callee);
      if (
        callee.type === "MemberExpression" &&
        callee.property.type === "Identifier" &&
        callee.property.name === "map"
      ) {
        return ".map()";
      }
      return "function call";
    }
    case "TemplateLiteral":
      return "template literal with an expression";
    case "ObjectExpression":
      return "object expression";
    case "ArrayExpression":
      return "array expression";
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      return "function expression";
    case "BinaryExpression":
      return `binary (${e.operator})`;
    case "UnaryExpression":
      return `unary (${e.operator})`;
    case "MemberExpression":
    case "OptionalMemberExpression":
      return "computed/optional member";
    case "JSXElement":
    case "JSXFragment":
      return "jsx in expression";
    default:
      return e.type;
  }
}

class NotJson extends Error {}

function keyName(key: t.Node): string | null {
  if (key.type === "Identifier") {
    return key.name;
  }
  if (key.type === "StringLiteral") {
    return key.value;
  }
  if (key.type === "NumericLiteral") {
    return String(key.value);
  }
  return null;
}

/** Object/array expressions made only of literals: JSON-like values, editable as data. */
function pureJson(node: t.Node): unknown {
  const e = unwrap(node);
  switch (e.type) {
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral":
      return e.value;
    case "NullLiteral":
      return null;
    case "TemplateLiteral":
      if (e.expressions.length === 0) {
        return e.quasis[0]?.value.cooked ?? "";
      }
      throw new NotJson();
    case "ArrayExpression":
      return e.elements.map((x) => {
        if (!x || x.type === "SpreadElement") {
          throw new NotJson();
        }
        return pureJson(x);
      });
    case "ObjectExpression": {
      // Null-prototype, like every object in the interpreter's domain.
      const out = nullObject();
      for (const p of e.properties) {
        if (p.type !== "ObjectProperty" || p.computed) {
          throw new NotJson();
        }
        const k = keyName(p.key);
        if (k === null || BLOCKED_KEYS.has(k)) {
          throw new NotJson();
        }
        out[k] = pureJson(p.value);
      }
      return out;
    }
    default:
      throw new NotJson();
  }
}

type Classified =
  | { kind: "literal"; value: unknown }
  | { kind: "ref"; ref: string }
  | { kind: "code"; reason: string };

/** Classify a value expression as a literal, a ref to a binding, or code. */
export function classifyValue(node: t.Node, source: string): Classified {
  const e = unwrap(node);
  switch (e.type) {
    case "ObjectExpression":
    case "ArrayExpression":
      try {
        return { kind: "literal", value: pureJson(e) };
      } catch (err) {
        if (err instanceof NotJson) {
          return { kind: "code", reason: reasonOf(e) };
        }
        throw err;
      }
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral":
      return { kind: "literal", value: e.value };
    case "NullLiteral":
      return { kind: "literal", value: null };
    case "TemplateLiteral":
      if (e.expressions.length === 0) {
        return { kind: "literal", value: e.quasis[0]?.value.cooked ?? "" };
      }
      return { kind: "code", reason: reasonOf(e) };
    case "Identifier":
      if (e.name === "undefined") {
        return { kind: "literal", value: undefined };
      }
      return { kind: "ref", ref: e.name };
    case "MemberExpression":
      if (isMemberChain(e)) {
        return { kind: "ref", ref: source.slice(start(e), end(e)) };
      }
      return { kind: "code", reason: reasonOf(e) };
    default:
      return { kind: "code", reason: reasonOf(e) };
  }
}

// ---------------------------------------------------------------------------
// Internal tree. Public `DocNode`s are projections of these.

export type IStyleEntry = {
  key: string;
  /** Value range. */
  range: [number, number];
  /** Whole `key: value` range. */
  propRange: [number, number];
  ast: t.Node;
} & Classified;

export type IProp = {
  name: string;
  /** Whole attribute range (`name="value"`). */
  attrRange: [number, number];
  /** Value range: the string literal with quotes, or the expression inside `{}`. */
  range: [number, number] | null;
  form: "string" | "braced" | "shorthand" | "spread" | "other";
  ast: t.Node | null;
} & (
  | Classified
  | { kind: "style"; entries: IStyleEntry[]; objRange: [number, number] }
);

type INodeBase = {
  id: string;
  /** The JSX element or expression's own range. */
  range: [number, number];
  /** `{...}` container range for expression children, else equal to `range`. */
  outer: [number, number];
  ast: t.Node;
  children: INode[];
};

export type IElement = INodeBase & {
  kind: "element" | "libraryComponent";
  tag: string;
  origin: ElementNode["origin"];
  definedIn?: string;
  props: IProp[];
  openEnd: number;
  closeStart: number | null;
  nameEnd: number;
  selfClosing: boolean;
  isFragment: boolean;
};

export type IText = INodeBase & {
  kind: "text" | "handlebars";
  value: string;
  form: "jsx" | "braced";
  /** The literal's own range: JSX text without surrounding whitespace, or the string literal with quotes. */
  litRange: [number, number];
};

export type IRef = INodeBase & { kind: "ref"; ref: string };
export type ICode = INodeBase & { kind: "code"; reason: string };
export type INode = IElement | IText | IRef | ICode;

export type FileInfo = {
  path: string;
  source: string;
  ast: t.File;
  /** local name -> where it is imported from */
  imports: Map<string, { from: string; imported: string }>;
  localDecls: Set<string>;
};

type BuildCtx = {
  file: FileInfo;
  files: ModuleSet["files"];
};

// `{{#if name}}` at a known position. Sticky, so each try scans only the
// tag itself.
const IF_OPEN = /\{\{#if\s+([\w.]+)\s*\}\}/y;
const HB_BLOCK = /\{\{[#/]\s*(\w+)/g;

type TextClass =
  | { kind: "text" }
  | { kind: "handlebars" }
  | { kind: "code"; reason: string };

/** Design §2.4: one complete `{{#if}}` run is a chip; `{{#each}}` and blocks spanning elements are code. */
function classifyText(value: string): TextClass {
  const blocks = [...value.matchAll(HB_BLOCK)];
  if (blocks.length === 0) {
    return { kind: "text" };
  }
  const helpers = new Set(blocks.map((m) => m[1]));
  const other = [...helpers].find((h) => h !== "if");
  if (other) {
    return { kind: "code", reason: `handlebars {{#${other}}} block` };
  }
  const opens = (value.match(/\{\{#if\b/g) ?? []).length;
  const closes = (value.match(/\{\{\/if\}\}/g) ?? []).length;
  if (opens !== closes) {
    return { kind: "code", reason: "handlebars block spans elements" };
  }
  if (opens === 1 && matchIf(value) !== null) {
    return { kind: "handlebars" };
  }
  // Several complete runs in one text: editable as plain text.
  return { kind: "text" };
}

type IfRun = {
  prefix: string;
  variable: string;
  whenSet: string;
  otherwise: string;
  suffix: string;
};

/**
 * The first `{{#if name}}…{{else}}…{{/if}}` run in `value` (the `{{else}}`
 * part optional), split around its tags. A linear scan with `indexOf`: it
 * gives what the regex
 * `^([\s\S]*?)\{\{#if\s+([\w.]+)\s*\}\}([\s\S]*?)(?:\{\{else\}\}([\s\S]*?))?\{\{\/if\}\}([\s\S]*)$`
 * gives, without its O(n) cost per `{{else}}` when the match fails
 * (087 review 2, finding 8).
 */
function matchIf(value: string): IfRun | null {
  let from = 0;
  for (;;) {
    const at = value.indexOf("{{#if", from);
    if (at === -1) {
      return null;
    }
    IF_OPEN.lastIndex = at;
    const m = IF_OPEN.exec(value);
    if (m) {
      const body = at + m[0].length;
      const close = value.indexOf("{{/if}}", body);
      if (close === -1) {
        // No later `{{#if` can find a `{{/if}}` either.
        return null;
      }
      const els = value.indexOf("{{else}}", body);
      const hasElse = els !== -1 && els < close;
      return {
        prefix: value.slice(0, at),
        variable: m[1] as string,
        whenSet: value.slice(body, hasElse ? els : close),
        otherwise: hasElse ? value.slice(els + 8, close) : "",
        suffix: value.slice(close + 7),
      };
    }
    from = at + 1;
  }
}

export function parseHandlebars(value: string): IfRun | null {
  return matchIf(value);
}

function tagName(n: t.Node): string {
  if (n.type === "JSXIdentifier") {
    return n.name;
  }
  if (n.type === "JSXMemberExpression") {
    return `${tagName(n.object)}.${tagName(n.property)}`;
  }
  if (n.type === "JSXNamespacedName") {
    return `${n.namespace.name}:${n.name.name}`;
  }
  return "?";
}

function buildExpressionNode(
  expr: t.Node,
  outer: [number, number],
  ctx: BuildCtx
): INode {
  const e = unwrap(expr);
  if (e.type === "JSXElement" || e.type === "JSXFragment") {
    const el = buildElement(e, ctx);
    el.outer = outer;
    return el;
  }
  const source = ctx.file.source;
  const range: [number, number] = [start(e), end(e)];
  const c = classifyValue(e, source);
  if (c.kind === "literal") {
    const value = String(c.value ?? "");
    const tc = classifyText(value);
    if (tc.kind === "code") {
      return {
        id: "",
        kind: "code",
        reason: tc.reason,
        range,
        outer,
        ast: e,
        children: [],
      };
    }
    return {
      id: "",
      kind: tc.kind,
      form: "braced",
      value,
      range,
      outer,
      litRange: range,
      ast: e,
      children: [],
    };
  }
  if (c.kind === "ref") {
    return {
      id: "",
      kind: "ref",
      ref: c.ref,
      range,
      outer,
      ast: e,
      children: [],
    };
  }
  return {
    id: "",
    kind: "code",
    reason: c.reason,
    range,
    outer,
    ast: e,
    children: [],
  };
}

function originOf(
  tag: string,
  ctx: BuildCtx
): { origin: IElement["origin"]; definedIn?: string } {
  const root = tag.split(".")[0] ?? tag;
  if (/^[a-z]/.test(tag)) {
    return { origin: "html" };
  }
  const imp = ctx.file.imports.get(root);
  if (imp?.from === "@react-email/components") {
    return { origin: "react-email" };
  }
  if (imp && isRelative(imp.from)) {
    const definedIn =
      resolveRelative(ctx.files, ctx.file.path, imp.from) ?? undefined;
    return { origin: "library", definedIn };
  }
  if (!imp && ctx.file.localDecls.has(root)) {
    return { origin: "library", definedIn: ctx.file.path };
  }
  return { origin: "unknown" };
}

function buildProps(open: t.JSXOpeningElement, ctx: BuildCtx): IProp[] {
  const source = ctx.file.source;
  const props: IProp[] = [];
  for (const a of open.attributes) {
    const attrRange: [number, number] = [start(a), end(a)];
    if (a.type === "JSXSpreadAttribute") {
      props.push({
        name: "...",
        kind: "code",
        reason: "spread props",
        attrRange,
        range: attrRange,
        form: "spread",
        ast: a.argument,
      });
      continue;
    }
    const name =
      a.name.type === "JSXNamespacedName"
        ? `${a.name.namespace.name}:${a.name.name.name}`
        : a.name.name;
    const v = a.value;
    if (v == null) {
      props.push({
        name,
        kind: "literal",
        value: true,
        attrRange,
        range: null,
        form: "shorthand",
        ast: null,
      });
      continue;
    }
    if (v.type === "StringLiteral") {
      props.push({
        name,
        kind: "literal",
        value: v.value,
        attrRange,
        range: [start(v), end(v)],
        form: "string",
        ast: v,
      });
      continue;
    }
    if (v.type === "JSXExpressionContainer") {
      if (v.expression.type === "JSXEmptyExpression") {
        continue;
      }
      const ex = unwrap(v.expression);
      const range: [number, number] = [start(ex), end(ex)];
      if (name === "style" && ex.type === "ObjectExpression") {
        const entries: IStyleEntry[] = ex.properties.map((p) => {
          const propRange: [number, number] = [start(p), end(p)];
          if (p.type === "SpreadElement") {
            return {
              key: "...",
              kind: "code",
              reason: "spread",
              range: propRange,
              propRange,
              ast: p.argument,
            };
          }
          const key = p.computed ? null : keyName(p.key);
          if (key === null || p.type !== "ObjectProperty") {
            return {
              key: key ?? "?",
              kind: "code",
              reason: "computed/method",
              range: propRange,
              propRange,
              ast: p,
            };
          }
          const value = unwrap(p.value);
          return {
            key,
            ...classifyValue(value, source),
            range: [start(p.value), end(p.value)],
            propRange,
            ast: value,
          };
        });
        props.push({
          name,
          kind: "style",
          entries,
          objRange: range,
          attrRange,
          range,
          form: "braced",
          ast: ex,
        });
        continue;
      }
      props.push({
        name,
        ...classifyValue(ex, source),
        attrRange,
        range,
        form: "braced",
        ast: ex,
      });
      continue;
    }
    props.push({
      name,
      kind: "code",
      reason: "jsx attr value",
      attrRange,
      range: [start(v), end(v)],
      form: "other",
      ast: v,
    });
  }
  return props;
}

function buildElement(
  el: t.JSXElement | t.JSXFragment,
  ctx: BuildCtx
): IElement {
  const source = ctx.file.source;
  const isFragment = el.type === "JSXFragment";
  const open = isFragment ? null : el.openingElement;
  const tag = open ? tagName(open.name) : "";
  const { origin, definedIn } = isFragment
    ? { origin: "fragment" as const, definedIn: undefined }
    : originOf(tag, ctx);

  const children: INode[] = [];
  for (const ch of el.children) {
    if (ch.type === "JSXText") {
      const value = cleanJSXText(ch.value);
      if (value === "") {
        continue;
      }
      const raw = source.slice(start(ch), end(ch));
      // JSX drops surrounding whitespace only when it holds a line break, and
      // only spaces, tabs and line breaks (not NBSP, which trim() strips).
      const leadWs = raw.slice(0, leadingRun(raw, " \t\r\n"));
      const trailWs = raw.slice(raw.length - trailingRun(raw, " \t\r\n"));
      const lead = leadWs.includes("\n") ? leadWs.length : 0;
      const trail = trailWs.includes("\n") ? trailWs.length : 0;
      const range: [number, number] = [start(ch), end(ch)];
      const tc = classifyText(value);
      if (tc.kind === "code") {
        children.push({
          id: "",
          kind: "code",
          reason: tc.reason,
          range,
          outer: range,
          ast: ch,
          children: [],
        });
        continue;
      }
      children.push({
        id: "",
        kind: tc.kind,
        form: "jsx",
        value,
        range,
        outer: range,
        litRange: [start(ch) + lead, end(ch) - trail],
        ast: ch,
        children: [],
      });
    } else if (ch.type === "JSXExpressionContainer") {
      if (ch.expression.type === "JSXEmptyExpression") {
        continue; // {/* comment */}: kept in source, not in the tree
      }
      children.push(
        buildExpressionNode(ch.expression, [start(ch), end(ch)], ctx)
      );
    } else if (ch.type === "JSXSpreadChild") {
      const range: [number, number] = [start(ch), end(ch)];
      children.push({
        id: "",
        kind: "code",
        reason: "spread child",
        range,
        outer: range,
        ast: ch.expression,
        children: [],
      });
    } else {
      children.push(buildElement(ch, ctx));
    }
  }
  const range: [number, number] = [start(el), end(el)];
  return {
    id: "",
    kind: origin === "library" ? "libraryComponent" : "element",
    tag,
    origin,
    definedIn,
    range,
    outer: range,
    ast: el,
    props: open ? buildProps(open, ctx) : [],
    openEnd: isFragment
      ? end(el.openingFragment)
      : end(open as t.JSXOpeningElement),
    closeStart: isFragment
      ? start(el.closingFragment)
      : el.closingElement
        ? start(el.closingElement)
        : null,
    nameEnd: isFragment
      ? start(el) + 1
      : end((open as t.JSXOpeningElement).name),
    selfClosing: !isFragment && (open as t.JSXOpeningElement).selfClosing,
    isFragment,
    children,
  };
}

// ---------------------------------------------------------------------------
// Ids (design §2.1): index path from the root `return`, plus a short hash.

function literalPropsForHash(el: IElement): unknown[] {
  const out: unknown[] = [];
  for (const p of el.props) {
    if (p.kind === "literal") {
      out.push([p.name, p.value ?? null]);
    } else if (p.kind === "style") {
      out.push([
        p.name,
        p.entries
          .filter((e) => e.kind === "literal")
          .map((e) => [e.key, (e as { value: unknown }).value ?? null]),
      ]);
    }
  }
  return out.sort((a, b) =>
    String((a as unknown[])[0]).localeCompare(String((b as unknown[])[0]))
  );
}

function hashInput(n: INode, source: string): unknown {
  switch (n.kind) {
    case "element":
    case "libraryComponent":
      return [n.tag, literalPropsForHash(n)];
    case "text":
    case "handlebars":
      return [n.kind, n.value];
    case "ref":
      return [n.kind, n.ref];
    case "code":
      return [n.kind, source.slice(n.range[0], n.range[1])];
    default:
      return null;
  }
}

// Memoised node hashes. Only short inputs are kept (at most
// HASH_MEMO_SIZE x HASH_MEMO_INPUT characters), so long text or code never
// stays in memory between calls.
const HASH_MEMO_SIZE = 10_000;
const HASH_MEMO_INPUT = 256;
const hashMemo = new Map<string, string>();

export function nodeHash(n: INode, source: string): string {
  const input = JSON.stringify(hashInput(n, source));
  if (input.length > HASH_MEMO_INPUT) {
    return sha256Hex(input).slice(0, 6);
  }
  let hash = hashMemo.get(input);
  if (hash === undefined) {
    hash = sha256Hex(input).slice(0, 6);
    if (hashMemo.size >= HASH_MEMO_SIZE) {
      hashMemo.clear();
    }
    hashMemo.set(input, hash);
  }
  return hash;
}

/**
 * A node's id is as long as its depth, so the ids of a deep tree with many
 * leaves are quadratic in the source (087 review 3, finding 3). Depth and
 * node count are capped before any id is built.
 */
function checkTreeShape(root: INode, path: string): void {
  let count = 0;
  const stack: [INode, number][] = [[root, 1]];
  while (stack.length > 0) {
    const [n, depth] = stack.pop() as [INode, number];
    count += 1;
    if (count > LIMITS.jsxNodes) {
      throw new TemplateParseError(
        path,
        `the template has more than ${LIMITS.jsxNodes} nodes`
      );
    }
    if (depth > LIMITS.jsxDepth) {
      throw new TemplateParseError(
        path,
        `JSX nests deeper than ${LIMITS.jsxDepth}`
      );
    }
    for (const c of n.children) {
      stack.push([c, depth + 1]);
    }
  }
}

function assignIds(root: INode, source: string): Map<string, INode> {
  const nodes = new Map<string, INode>();
  const visit = (n: INode, path: string) => {
    n.id = `${path}#${nodeHash(n, source)}`;
    nodes.set(n.id, n);
    n.children.forEach((c, i) => {
      visit(c, `${path}.${i}`);
    });
  };
  visit(root, "0");
  return nodes;
}

/** The index path part of an id (`0.2.1` of `0.2.1#a1b2c3`). */
export function pathOf(id: string): string {
  const i = id.indexOf("#");
  return i === -1 ? id : id.slice(0, i);
}

// ---------------------------------------------------------------------------
// Files, imports, the import closure.

function findLastIndex<T>(arr: readonly T[], pred: (x: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i--) {
    if (pred(arr[i] as T)) {
      return i;
    }
  }
  return -1;
}

// Parsed module-set files, shared across calls and bounded by source size
// (a Babel AST is many times its source, so the cache holds at most about
// FILE_CACHE_BYTES of source plus their ASTs). Files over FILE_CACHE_MAX_FILE
// and the intermediate states of an apply are never cached. A FileInfo is
// never mutated after it is built, so sharing one is safe.
const FILE_CACHE_BYTES = 1_000_000;
const FILE_CACHE_MAX_FILE = 200_000;
/** Entries, so empty files can't grow the cache (087 review 3, finding 4). */
const FILE_CACHE_ENTRIES = 512;
/** Keyed by path, least recently used first (a Map keeps insertion order). */
const fileCache = new Map<string, FileInfo>();
let fileCacheBytes = 0;

/** Empties the shared cache, so a test can compare a warm run with a cold one. */
export function clearFileCache(): void {
  fileCache.clear();
  fileCacheBytes = 0;
}

/** The parsed file. `cache: false` parses without reading or filling the shared cache. */
export function fileInfo(path: string, source: string, cache = true): FileInfo {
  if (!cache || source.length > FILE_CACHE_MAX_FILE) {
    return buildFileInfo(path, source);
  }
  const hit = fileCache.get(path);
  if (hit !== undefined) {
    fileCache.delete(path);
    fileCacheBytes -= hit.source.length;
    if (hit.source === source) {
      fileCache.set(path, hit);
      fileCacheBytes += source.length;
      return hit;
    }
  }
  const info = buildFileInfo(path, source);
  fileCache.set(path, info);
  fileCacheBytes += source.length;
  while (
    (fileCacheBytes > FILE_CACHE_BYTES ||
      fileCache.size > FILE_CACHE_ENTRIES) &&
    fileCache.size > 1
  ) {
    const [oldest, old] = fileCache.entries().next().value as [
      string,
      FileInfo,
    ];
    fileCache.delete(oldest);
    fileCacheBytes -= old.source.length;
  }
  return info;
}

/** How many default exports a statement makes: `export default`, or `{ x as default }`. */
function defaultExports(n: t.Statement): number {
  if (n.type === "ExportDefaultDeclaration") {
    return 1;
  }
  if (n.type !== "ExportNamedDeclaration") {
    return 0;
  }
  return n.specifiers.filter((s) => {
    const name = s.exported;
    return (name.type === "Identifier" ? name.name : name.value) === "default";
  }).length;
}

function buildFileInfo(path: string, source: string): FileInfo {
  const ast = parseTsx(source, path);
  const imports = new Map<string, { from: string; imported: string }>();
  const localDecls = new Set<string>();
  let defaults = 0;
  for (const n of ast.program.body) {
    // A module has one default export; a second is a SyntaxError in
    // JavaScript, but Babel accepts it. Refused so parse and the
    // interpreter can't pick different ones.
    defaults += defaultExports(n);
    if (defaults > 1) {
      throw new TemplateParseError(path, "has more than one default export");
    }
    if (n.type === "ImportDeclaration") {
      if (n.importKind === "type") {
        continue;
      }
      for (const s of n.specifiers) {
        if (s.type === "ImportSpecifier" && s.importKind === "type") {
          continue;
        }
        let imported = "*";
        if (s.type === "ImportSpecifier") {
          imported =
            s.imported.type === "Identifier"
              ? s.imported.name
              : s.imported.value;
        } else if (s.type === "ImportDefaultSpecifier") {
          imported = "default";
        }
        imports.set(s.local.name, { from: n.source.value, imported });
      }
    }
    const d =
      n.type === "ExportNamedDeclaration" ||
      n.type === "ExportDefaultDeclaration"
        ? n.declaration
        : n;
    if (d?.type === "FunctionDeclaration" && d.id) {
      localDecls.add(d.id.name);
    }
    if (d?.type === "VariableDeclaration") {
      for (const v of d.declarations) {
        if (v.id.type === "Identifier") {
          localDecls.add(v.id.name);
        }
      }
    }
  }
  return { path, source, ast, imports, localDecls };
}

type ImportRef = {
  from: string;
  names: string[];
  typeOnly: boolean;
};

function runtimeImports(file: FileInfo): ImportRef[] {
  const out: ImportRef[] = [];
  for (const n of file.ast.program.body) {
    if (n.type === "ImportDeclaration") {
      const valueSpecs = n.specifiers.filter(
        (s) => !(s.type === "ImportSpecifier" && s.importKind === "type")
      );
      const typeOnly =
        n.importKind === "type" ||
        (n.specifiers.length > 0 && valueSpecs.length === 0);
      const names = valueSpecs.map((s) => {
        if (s.type === "ImportSpecifier") {
          return s.imported.type === "Identifier"
            ? s.imported.name
            : s.imported.value;
        }
        return s.type === "ImportDefaultSpecifier" ? "default" : "*";
      });
      out.push({ from: n.source.value, names, typeOnly });
    } else if (
      (n.type === "ExportNamedDeclaration" ||
        n.type === "ExportAllDeclaration") &&
      n.source
    ) {
      const typeOnly = n.exportKind === "type";
      const names =
        n.type === "ExportAllDeclaration"
          ? ["*"]
          : n.specifiers.map((s) =>
              s.type === "ExportSpecifier"
                ? s.local.type === "Identifier"
                  ? s.local.name
                  : s.local.value
                : "*"
            );
      out.push({ from: n.source.value, names, typeOnly });
    }
  }
  return out;
}

/** Characters each closure file is charged against `LIMITS.closureBytes`, at least. */
const MIN_FILE_CHARGE = 256;

export type Closure = {
  /** Every reachable file, entry first, keyed by module-set path. */
  files: Map<string, FileInfo>;
  /** Module-set paths imported at runtime, entry excluded, sorted. */
  libraryImports: string[];
  codeOnlyReasons: string[];
};

/** Walk relative imports from the entry and check every import against the allowlist. */
export function importClosure(moduleSet: ModuleSet): Closure {
  assertModuleSet(moduleSet);
  const files = new Map<string, FileInfo>();
  const reasons: string[] = [];
  const queue = [moduleSet.entry];
  let bytes = 0;
  // Iterated, not shift()ed: shift is O(queue length) on a long array. An
  // array iterator also visits the paths pushed while it runs.
  for (const path of queue) {
    if (files.has(path)) {
      continue;
    }
    // The file count is capped, and every file is charged at least
    // MIN_FILE_CHARGE, so empty files can't make the closure unbounded
    // (087 review 3, finding 4).
    if (files.size >= LIMITS.closureFiles) {
      throw new TemplateParseError(
        path,
        `the import closure reaches past ${LIMITS.closureFiles} files here`
      );
    }
    const source = moduleSet.files[path] as string;
    // Sizes are checked before anything is parsed (087 review 2, finding 8).
    if (source.length > LIMITS.sourceBytes) {
      throw new TemplateParseError(
        path,
        `is ${source.length} characters; the limit is ${LIMITS.sourceBytes}`
      );
    }
    bytes += Math.max(source.length, MIN_FILE_CHARGE);
    if (bytes > LIMITS.closureBytes) {
      throw new TemplateParseError(
        path,
        `the import closure reaches past ${LIMITS.closureBytes} characters here`
      );
    }
    const info = fileInfo(path, source);
    files.set(path, info);
    for (const imp of runtimeImports(info)) {
      if (imp.typeOnly) {
        continue;
      }
      if (isRelative(imp.from)) {
        const resolved = resolveRelative(moduleSet.files, path, imp.from);
        if (resolved === null) {
          reasons.push(
            `${path} imports "${imp.from}", which is not in the module set`
          );
        } else if (!files.has(resolved)) {
          queue.push(resolved);
        }
        continue;
      }
      const allowed = ALLOWED_PACKAGES.get(imp.from);
      if (allowed === undefined) {
        reasons.push(
          `${path} imports "${imp.from}", which is not an allowed package`
        );
        continue;
      }
      if (allowed !== "*") {
        const bad = imp.names.filter((n) => !allowed.has(n));
        if (bad.length > 0 || imp.names.length === 0) {
          reasons.push(
            `${path} imports ${bad.length > 0 ? bad.map((b) => `"${b}"`).join(", ") : "the module"} from "${imp.from}" (only ${[...allowed].join(", ")} is allowed)`
          );
        }
      }
    }
  }
  const libraryImports = [...files.keys()]
    .filter((p) => p !== moduleSet.entry)
    .sort();
  return { files, libraryImports, codeOnlyReasons: reasons };
}

// ---------------------------------------------------------------------------
// The entry template.

export type ParsedEntry = {
  file: FileInfo;
  closure: Closure;
  /** The default-exported component. */
  component: t.Function | null;
  params: t.Function["params"];
  /** Statements before the final `return`, kept verbatim and interpreted at render. */
  preamble: t.Statement[];
  root: INode | null;
  nodes: Map<string, INode>;
  issues: Issue[];
};

function defaultComponent(ast: t.File): t.Function | null {
  // Only the first `export default` counts. Babel accepts duplicates, and
  // scanning the body once per duplicate was quadratic (087 revision 3).
  const n = ast.program.body.find((x) => x.type === "ExportDefaultDeclaration");
  if (n !== undefined) {
    const d = n.declaration;
    if (
      d.type === "FunctionDeclaration" ||
      d.type === "ArrowFunctionExpression" ||
      d.type === "FunctionExpression"
    ) {
      return d;
    }
    if (d.type === "Identifier") {
      for (const m of ast.program.body) {
        const dd = m.type === "ExportNamedDeclaration" ? m.declaration : m;
        if (dd?.type === "FunctionDeclaration" && dd.id?.name === d.name) {
          return dd;
        }
        if (dd?.type === "VariableDeclaration") {
          for (const v of dd.declarations) {
            if (v.id.type === "Identifier" && v.id.name === d.name && v.init) {
              const init = unwrap(v.init);
              if (
                init.type === "ArrowFunctionExpression" ||
                init.type === "FunctionExpression"
              ) {
                return init;
              }
            }
          }
        }
      }
    }
  }
  return null;
}

export type EntryTree = Omit<ParsedEntry, "closure">;

/**
 * Build the entry's tree from its source alone (no closure walk). Used by
 * `apply`, which re-parses the entry after every op.
 */
export function parseEntryTree(
  files: ModuleSet["files"],
  entry: string,
  source: string = files[entry] as string,
  cache = true
): EntryTree {
  const file = fileInfo(entry, source, cache);
  const issues: Issue[] = [];
  const component = defaultComponent(file.ast);
  const empty: EntryTree = {
    file,
    component,
    params: component?.params ?? [],
    preamble: [],
    root: null,
    nodes: new Map<string, INode>(),
    issues,
  };
  if (!component) {
    issues.push({
      at: "module",
      message: "no default-exported component function",
    });
    return empty;
  }
  let preamble: t.Statement[] = [];
  let ret: t.Node | null | undefined;
  if (component.body.type === "BlockStatement") {
    const stmts = component.body.body;
    const ri = findLastIndex(stmts, (s) => s.type === "ReturnStatement");
    if (ri === -1) {
      issues.push({
        at: "module",
        message: "component has no return statement",
      });
      return empty;
    }
    preamble = stmts.slice(0, ri);
    ret = (stmts[ri] as t.ReturnStatement).argument;
  } else {
    ret = component.body;
  }
  if (!ret) {
    issues.push({ at: "module", message: "component returns nothing" });
    return { ...empty, preamble };
  }
  const ctx: BuildCtx = { file, files };
  const r = unwrap(ret);
  const root = buildExpressionNode(r, [start(r), end(r)], ctx);
  checkTreeShape(root, entry);
  const nodes = assignIds(root, file.source);
  return { ...empty, preamble, root, nodes };
}

export function parseEntry(moduleSet: ModuleSet): ParsedEntry {
  const closure = importClosure(moduleSet);
  const file = closure.files.get(moduleSet.entry) as FileInfo;
  const tree = parseEntryTree(moduleSet.files, moduleSet.entry, file.source);
  // Reuse the closure's FileInfo so render shares one AST per file.
  return { ...tree, file, closure };
}

// ---------------------------------------------------------------------------
// Public projection.

function publicProp(p: IProp): DocProp {
  let value: PropValue;
  if (p.kind === "style") {
    value = {
      kind: "style",
      entries: p.entries.map((e) => {
        if (e.kind === "literal") {
          return { key: e.key, kind: "literal" as const, value: e.value };
        }
        if (e.kind === "ref") {
          return { key: e.key, kind: "ref" as const, ref: e.ref };
        }
        return { key: e.key, kind: "code" as const, reason: e.reason };
      }),
    };
  } else if (p.kind === "literal") {
    value = { kind: "literal", value: p.value };
  } else if (p.kind === "ref") {
    value = { kind: "ref", ref: p.ref };
  } else {
    value = { kind: "code", reason: p.reason };
  }
  return { name: p.name, ...value };
}

export function toDocNode(n: INode, source: string): DocNode {
  const range: SourceRange = [n.outer[0], n.outer[1]];
  switch (n.kind) {
    case "element":
    case "libraryComponent":
      return {
        id: n.id,
        kind: n.kind,
        range,
        tag: n.tag,
        origin: n.origin,
        ...(n.definedIn ? { definedIn: n.definedIn } : {}),
        props: n.props.map(publicProp),
        selfClosing: n.selfClosing,
        children: n.children.map((c) => toDocNode(c, source)),
      };
    case "text":
      return { id: n.id, kind: "text", range, value: n.value, form: n.form };
    case "handlebars": {
      const hb = parseHandlebars(n.value);
      return {
        id: n.id,
        kind: "handlebars",
        range,
        value: n.value,
        form: n.form,
        prefix: hb?.prefix ?? "",
        variable: hb?.variable ?? "",
        whenSet: hb?.whenSet ?? "",
        otherwise: hb?.otherwise ?? "",
        suffix: hb?.suffix ?? "",
      };
    }
    case "ref":
      return { id: n.id, kind: "ref", range, ref: n.ref };
    default: {
      const code: CodeNode = {
        id: n.id,
        kind: "code",
        range,
        reason: n.reason,
        source: source.slice(n.range[0], n.range[1]),
      };
      return code;
    }
  }
}

/**
 * Parse a module set into a document tree over the entry's returned JSX.
 * Library components appear as closed `libraryComponent` nodes (their
 * definitions are not expanded); the children a template passes them stay in
 * the tree. Throws `TemplateParseError` on a syntax error in any file of the
 * import closure.
 */
export function parse(moduleSet: ModuleSet): Doc {
  const p = parseEntry(moduleSet);
  const root = p.root ? toDocNode(p.root, p.file.source) : null;
  const nodes = new Map<string, DocNode>();
  const codeNodes: Doc["codeNodes"] = [];
  const visit = (n: DocNode) => {
    nodes.set(n.id, n);
    if (n.kind === "code") {
      codeNodes.push({ id: n.id, reason: n.reason });
    }
    if (n.kind === "element" || n.kind === "libraryComponent") {
      for (const c of n.children) {
        visit(c);
      }
    }
  };
  if (root) {
    visit(root);
  }
  return {
    entry: moduleSet.entry,
    root,
    nodes,
    libraryImports: p.closure.libraryImports,
    codeOnly: p.closure.codeOnlyReasons.length > 0,
    codeOnlyReasons: p.closure.codeOnlyReasons,
    codeNodes,
    issues: p.issues,
  };
}
