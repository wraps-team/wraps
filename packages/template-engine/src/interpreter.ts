// biome-ignore-all lint/style/useForOf: template arrays are walked by index, so no Array.prototype iterator is looked up on them.
// A small interpreter over the Babel AST. It never hands template code to the
// JavaScript engine: no eval, no Function constructor, no require, no dynamic
// import. Values stay inside the closed domain of values.ts and methods run
// from the tables in natives.ts. Everything outside the allowlist throws
// `Unsupported`, which the renderer turns into an issue.

import type * as t from "@babel/types";
import * as ReactEmail from "@react-email/components";
import { createElement, Fragment, type ReactNode } from "react";
import { isRelative, resolveRelative } from "./module-set";
import { GLOBAL_CALLS, GLOBAL_NS, type Meter, nativeMethod } from "./natives";
import {
  cleanJSXText,
  type FileInfo,
  type IElement,
  type INode,
  unwrap,
} from "./parse";
import type { Issue, ModuleSet } from "./types";
import {
  assertKey,
  BLOCKED_KEYS,
  BudgetExceeded,
  capString,
  domainEntries,
  ELEMENTS,
  type InterpFn,
  isInterp,
  isPrimitive,
  isRecord,
  LIMITS,
  markInterp,
  nullObject,
  readMember,
  STEP_UNITS,
  toNum,
  toStr,
  Unsupported,
} from "./values";

// React Email components a template may render.
const RE_ALLOWED = new Set([
  "Body",
  "Button",
  "CodeInline",
  "Column",
  "Container",
  "Head",
  "Heading",
  "Hr",
  "Html",
  "Img",
  "Link",
  "Preview",
  "Row",
  "Section",
  "Tailwind",
  "Text",
]);
const HTML_ALLOWED = new Set([
  "a",
  "b",
  "br",
  "code",
  "div",
  "em",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "i",
  "img",
  "li",
  "ol",
  "p",
  "pre",
  "small",
  "span",
  "strong",
  "table",
  "tbody",
  "td",
  "th",
  "thead",
  "tr",
  "u",
  "ul",
  "center",
]);
// Markdown and Font are left out: both write strings into raw HTML (a
// dangerously-set inner HTML prop) without escaping them.

const URL_PROPS = new Set(["href", "src"]);
const ALLOWED_SCHEMES = new Set(["http", "https", "mailto", "tel"]);
const SCHEME = /^([a-z][a-z0-9+.-]*):/;
/** Drops ASCII control characters and spaces, which browsers ignore inside a scheme. */
function withoutNoise(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c > 0x20 && c !== 0x7f) {
      out += value.charAt(i);
    }
  }
  return out;
}

/** http, https, mailto and tel URLs, fragments and relative URLs (including `{{placeholder}}`). */
export function isAllowedUrl(value: string): boolean {
  const scheme = SCHEME.exec(withoutNoise(value).toLowerCase());
  return scheme === null || ALLOWED_SCHEMES.has(scheme[1] as string);
}

function isBlockedProp(name: string, value: unknown): boolean {
  if (
    BLOCKED_KEYS.has(name) ||
    // Any React escape hatch named dangerously* (raw HTML injection).
    name.startsWith("dangerously") ||
    name === "ref" ||
    /^on[A-Z]/i.test(name)
  ) {
    return true;
  }
  if (typeof value !== "string") {
    return false;
  }
  if (URL_PROPS.has(name)) {
    return !isAllowedUrl(value);
  }
  if (name === "className") {
    // Tailwind copies arbitrary values from class names into the <head>
    // <style> unescaped, so `<` (as in `</style>`) is refused there.
    return value.includes("<") || hasHugeArbitraryPadding(value);
  }
  return false;
}

/**
 * Button turns its padding into a loop and a repeated string, outside the
 * interpreter's budgets (`computeFontWidthAndSpaceCount` in
 * @react-email/button loops once per 10px, forever on Infinity). Paddings
 * reaching it, from `style` or from a Tailwind arbitrary value, are capped.
 */
const MAX_PADDING_PX = 1000;

/** Button's own conversion (`convertToPx`): a number, or `<n>px|em|rem|%`; anything else is 0. */
function paddingPx(v: unknown): number {
  if (typeof v === "number") {
    return v;
  }
  if (typeof v !== "string") {
    return 0;
  }
  const m = /^([\d.]{1,32})(px|em|rem|%)$/.exec(v);
  if (!m) {
    return 0;
  }
  const n = Number.parseFloat(m[1] as string);
  if (m[2] === "px") {
    return n;
  }
  return m[2] === "%" ? (n / 100) * 600 : n * 16;
}

function paddingTooLarge(v: unknown): boolean {
  if (typeof v === "string") {
    for (const part of v.trim().split(/\s+/)) {
      if (!(Math.abs(paddingPx(part)) <= MAX_PADDING_PX)) {
        return true;
      }
    }
    return false;
  }
  return !(Math.abs(paddingPx(v)) <= MAX_PADDING_PX);
}

function hasHugeArbitraryPadding(className: string): boolean {
  for (const token of className.split(/\s+/)) {
    const utility = (token.split(":").pop() as string).replace(/^[!-]+/, "");
    const m = /^p[xytrblse]?-\[([^\]]{0,64})\]$/.exec(utility);
    if (m && paddingTooLarge(m[1])) {
      return true;
    }
  }
  return false;
}

const PADDING_KEYS = [
  "padding",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
];

/** Props refused for a specific React Email component. */
function checkComponentProps(
  type: unknown,
  props: Record<string, unknown>
): void {
  if (type === ReactEmail.Tailwind && Object.hasOwn(props, "config")) {
    // The config's theme values are written into <style> unescaped.
    throw new Unsupported("Tailwind config is not allowed");
  }
  if (type === ReactEmail.Button && isRecord(props.style)) {
    for (const key of PADDING_KEYS) {
      const v = Object.hasOwn(props.style, key) ? props.style[key] : undefined;
      if (v !== undefined && paddingTooLarge(v)) {
        throw new Unsupported(`Button ${key} over ${MAX_PADDING_PX}px`);
      }
    }
  }
}

class Lazy {
  private state: "idle" | "running" | "done" = "idle";
  private value: unknown;
  private readonly fn: () => unknown;
  constructor(fn: () => unknown) {
    this.fn = fn;
  }
  get(): unknown {
    if (this.state === "running") {
      throw new Unsupported("cycle in module initialisation");
    }
    if (this.state === "idle") {
      this.state = "running";
      try {
        this.value = this.fn();
      } finally {
        this.state = "idle";
      }
      this.state = "done";
    }
    return this.value;
  }
}
class ReactEmailBinding {
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
}
class ReactBinding {
  readonly name: string;
  constructor(name: string) {
    this.name = name;
  }
}

export class Scope {
  private readonly vars = new Map<string, unknown>();
  private readonly parent: Scope | null;
  constructor(parent: Scope | null = null) {
    this.parent = parent;
  }
  has(name: string): boolean {
    for (let s: Scope | null = this; s; s = s.parent) {
      if (s.vars.has(name)) {
        return true;
      }
    }
    return false;
  }
  get(name: string): unknown {
    assertKey(name, "identifier");
    for (let s: Scope | null = this; s; s = s.parent) {
      if (s.vars.has(name)) {
        const v = s.vars.get(name);
        return v instanceof Lazy ? v.get() : v;
      }
    }
    if (name === "undefined") {
      return;
    }
    throw new Unsupported(`unknown identifier "${name}"`);
  }
  set(name: string, v: unknown): void {
    assertKey(name, "identifier");
    this.vars.set(name, v);
  }
  assign(name: string, v: unknown): void {
    for (let s: Scope | null = this; s; s = s.parent) {
      if (s.vars.has(name)) {
        s.vars.set(name, v);
        return;
      }
    }
    throw new Unsupported(`assignment to undeclared ${name}`);
  }
}

type ModuleRecord = { scope: Scope; exports: Map<string, Lazy> };

/** Runtime state for one render. Nothing is module-global, so renders can run concurrently. */
export class Runtime implements Meter {
  readonly issues: Issue[] = [];
  /** Id of the entry node being rendered, for issue locations. */
  at = "root";
  private steps = 0;
  private depth = 0;
  private output = 0;
  /** Work units not yet turned into whole steps. */
  private units = 0;
  private readonly deadline = Date.now() + LIMITS.timeMs;
  private readonly modules = new Map<string, ModuleRecord>();
  private readonly files: ModuleSet["files"];
  private readonly parsed: Map<string, FileInfo>;

  constructor(files: ModuleSet["files"], parsed: Map<string, FileInfo>) {
    this.files = files;
    this.parsed = parsed;
  }

  tick(): void {
    this.steps += 1;
    if (this.steps > LIMITS.steps) {
      throw new BudgetExceeded(`step budget of ${LIMITS.steps} exceeded`);
    }
    if (this.steps % 1024 === 0 && Date.now() > this.deadline) {
      throw new BudgetExceeded(`time budget of ${LIMITS.timeMs} ms exceeded`);
    }
  }

  /** Charge work proportional to a size (characters or elements) to the step budget. */
  charge(units: number): void {
    this.units += units;
    const extra = Math.floor(this.units / STEP_UNITS);
    if (extra > 0) {
      this.units -= extra * STEP_UNITS;
      this.steps += extra;
      if (this.steps > LIMITS.steps) {
        throw new BudgetExceeded(`step budget of ${LIMITS.steps} exceeded`);
      }
      if (Date.now() > this.deadline) {
        throw new BudgetExceeded(`time budget of ${LIMITS.timeMs} ms exceeded`);
      }
    }
  }

  /** Count bytes handed to React (text, attribute values, elements) against the output budget. */
  emit(bytes: number): void {
    this.output += bytes;
    this.charge(bytes);
    if (this.output > LIMITS.outputBytes) {
      throw new BudgetExceeded(
        `output budget of ${LIMITS.outputBytes} bytes exceeded`
      );
    }
  }

  enter(): void {
    this.depth += 1;
    if (this.depth > LIMITS.callDepth) {
      throw new Unsupported(`call depth limit of ${LIMITS.callDepth} exceeded`);
    }
  }

  leave(): void {
    this.depth -= 1;
  }

  /** The module record for a module-set path, built lazily. */
  module(path: string): ModuleRecord {
    const cached = this.modules.get(path);
    if (cached) {
      return cached;
    }
    const info = this.parsed.get(path);
    if (!info) {
      throw new Unsupported(`module ${path} is not in the import closure`);
    }
    const record = this.moduleScope(info);
    this.modules.set(path, record);
    return record;
  }

  private importBinding(
    from: string,
    imported: string,
    fromPath: string
  ): unknown {
    if (from === "@react-email/components") {
      return new ReactEmailBinding(imported);
    }
    if (from === "react") {
      return new ReactBinding(imported);
    }
    if (from === "@wraps.dev/client" && imported === "defineBrand") {
      // An identity function (wraps-js packages/client/src/config.ts).
      return markInterp((config: unknown) => config);
    }
    if (isRelative(from)) {
      return new Lazy(() => {
        const target = resolveRelative(this.files, fromPath, from);
        if (target === null) {
          throw new Unsupported(`cannot resolve ${from}`);
        }
        return this.exported(target, imported);
      });
    }
    return new Lazy(() => {
      throw new Unsupported(`import from "${from}" is not available`);
    });
  }

  /** Whether a module exports `name` (without evaluating it). */
  hasExport(path: string, name: string): boolean {
    return this.module(path).exports.has(name);
  }

  exported(path: string, name: string): unknown {
    const m = this.module(path);
    if (name === "*") {
      const ns = nullObject();
      for (const [k, v] of m.exports) {
        assertKey(k, "export");
        ns[k] = v.get();
      }
      return ns;
    }
    const lazy = m.exports.get(name);
    if (!lazy) {
      throw new Unsupported(`${path} has no export "${name}"`);
    }
    return lazy.get();
  }

  /** A lazy module scope: imports and top-level declarations, evaluated on first lookup. */
  private moduleScope(info: FileInfo): ModuleRecord {
    const scope = new Scope();
    const exports = new Map<string, Lazy>();
    for (const n of info.ast.program.body) {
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
          scope.set(
            s.local.name,
            this.importBinding(n.source.value, imported, info.path)
          );
        }
        continue;
      }
      if (n.type === "ExportNamedDeclaration" && !n.declaration) {
        if (n.exportKind === "type") {
          continue;
        }
        for (const s of n.specifiers) {
          if (s.type !== "ExportSpecifier") {
            continue;
          }
          const local =
            s.local.type === "Identifier" ? s.local.name : s.local.value;
          const name =
            s.exported.type === "Identifier"
              ? s.exported.name
              : s.exported.value;
          const from = n.source?.value;
          exports.set(
            name,
            new Lazy(() =>
              from === undefined
                ? scope.get(local)
                : this.importBinding(from, local, info.path)
            )
          );
        }
        continue;
      }
      if (n.type === "ExportDefaultDeclaration") {
        const d = n.declaration;
        if (d.type === "FunctionDeclaration") {
          const f = new Lazy(() => makeFn(this, d.params, d.body, scope));
          if (d.id) {
            scope.set(d.id.name, f);
          }
          exports.set("default", f);
        } else if (d.type !== "ClassDeclaration" && !d.type.startsWith("TS")) {
          exports.set(
            "default",
            new Lazy(() => evalExpr(this, d as t.Expression, scope))
          );
        }
        continue;
      }
      const exported = n.type === "ExportNamedDeclaration";
      const d = exported ? n.declaration : n;
      if (!d) {
        continue;
      }
      if (d.type === "FunctionDeclaration" && d.id) {
        const f = new Lazy(() => makeFn(this, d.params, d.body, scope));
        scope.set(d.id.name, f);
        if (exported) {
          exports.set(d.id.name, f);
        }
      } else if (d.type === "VariableDeclaration") {
        for (const v of d.declarations) {
          if (v.id.type !== "Identifier" || !v.init) {
            continue;
          }
          const init = v.init;
          const f = new Lazy(() => evalExpr(this, init, scope));
          scope.set(v.id.name, f);
          if (exported) {
            exports.set(v.id.name, f);
          }
        }
      }
    }
    return { scope, exports };
  }
}

function makeFn(
  rt: Runtime,
  params: t.Function["params"],
  body: t.BlockStatement | t.Expression,
  scope: Scope
): InterpFn {
  return markInterp((...args: unknown[]) => {
    rt.enter();
    try {
      const s = new Scope(scope);
      params.forEach((p, i) => {
        bindPattern(rt, p, args[i], s);
      });
      if (body.type === "BlockStatement") {
        const r = execBlock(rt, body.body, s);
        return r.returned ? r.value : undefined;
      }
      return evalExpr(rt, body, s);
    } finally {
      rt.leave();
    }
  });
}

export function bindPattern(
  rt: Runtime,
  p: t.Node,
  value: unknown,
  scope: Scope
): void {
  switch (p.type) {
    case "Identifier":
      scope.set(p.name, value);
      return;
    case "AssignmentPattern":
      bindPattern(
        rt,
        p.left,
        value === undefined ? evalExpr(rt, p.right, scope) : value,
        scope
      );
      return;
    case "ObjectPattern": {
      if (value == null) {
        throw new Unsupported("destructuring null/undefined");
      }
      const used = new Set<string>();
      for (const prop of p.properties) {
        if (prop.type === "RestElement") {
          const rest = nullObject();
          for (const [k, x] of domainEntries(value, "rest pattern")) {
            if (!used.has(k)) {
              rest[k] = x;
            }
          }
          bindPattern(rt, prop.argument, rest, scope);
          continue;
        }
        let key: unknown;
        if (prop.computed) {
          key = evalExpr(rt, prop.key, scope);
        } else if (prop.key.type === "Identifier") {
          key = prop.key.name;
        } else if (
          prop.key.type === "StringLiteral" ||
          prop.key.type === "NumericLiteral"
        ) {
          key = String(prop.key.value);
        }
        if (typeof key !== "string") {
          throw new Unsupported("destructuring key must be a string");
        }
        assertKey(key, "destructuring key");
        used.add(key);
        bindPattern(rt, prop.value, readMember(value, key), scope);
      }
      return;
    }
    case "ArrayPattern":
      if (value !== undefined && !Array.isArray(value)) {
        throw new Unsupported("array destructuring of a non-array");
      }
      p.elements.forEach((el, i) => {
        if (el) {
          bindPattern(
            rt,
            el,
            value === undefined ? undefined : readMember(value, i),
            scope
          );
        }
      });
      return;
    default:
      throw new Unsupported(`pattern ${p.type}`);
  }
}

type BlockResult = { returned: boolean; value?: unknown };

export function execBlock(
  rt: Runtime,
  stmts: readonly t.Statement[],
  scope: Scope
): BlockResult {
  for (const st of stmts) {
    rt.tick();
    switch (st.type) {
      case "VariableDeclaration":
        for (const d of st.declarations) {
          bindPattern(
            rt,
            d.id,
            d.init ? evalExpr(rt, d.init, scope) : undefined,
            scope
          );
        }
        break;
      case "ReturnStatement":
        return {
          returned: true,
          value: st.argument ? evalExpr(rt, st.argument, scope) : undefined,
        };
      case "IfStatement": {
        const branch = evalExpr(rt, st.test, scope)
          ? st.consequent
          : st.alternate;
        if (branch) {
          const r = execBlock(
            rt,
            branch.type === "BlockStatement" ? branch.body : [branch],
            new Scope(scope)
          );
          if (r.returned) {
            return r;
          }
        }
        break;
      }
      case "BlockStatement": {
        const r = execBlock(rt, st.body, new Scope(scope));
        if (r.returned) {
          return r;
        }
        break;
      }
      case "ExpressionStatement": {
        // Only `ident = expr;` (site-kit's SetupTrack: `let state = ...; if (..) state = "done"`).
        const x = st.expression;
        if (
          x.type === "AssignmentExpression" &&
          x.operator === "=" &&
          x.left.type === "Identifier"
        ) {
          scope.assign(x.left.name, evalExpr(rt, x.right, scope));
          break;
        }
        throw new Unsupported(`statement ExpressionStatement (${x.type})`);
      }
      case "FunctionDeclaration":
        if (st.id) {
          scope.set(st.id.name, makeFn(rt, st.params, st.body, scope));
        }
        break;
      case "TSTypeAliasDeclaration":
      case "TSInterfaceDeclaration":
      case "EmptyStatement":
        break;
      default:
        throw new Unsupported(`statement ${st.type}`);
    }
  }
  return { returned: false };
}

function plus(rt: Runtime, a: unknown, b: unknown): unknown {
  const numeric = (v: unknown) =>
    typeof v === "number" ||
    typeof v === "boolean" ||
    v === null ||
    v === undefined;
  if (numeric(a) && numeric(b)) {
    return toNum(a) + toNum(b);
  }
  const out = capString(toStr(a) + toStr(b));
  rt.charge(out.length);
  return out;
}

function compare(a: unknown, b: unknown): [number, number] | [string, string] {
  if (typeof a === "string" && typeof b === "string") {
    return [a, b];
  }
  return [toNum(a), toNum(b)];
}

const BIN: Record<string, (rt: Runtime, a: unknown, b: unknown) => unknown> = {
  "+": plus,
  "-": (_rt, a, b) => toNum(a) - toNum(b),
  "*": (_rt, a, b) => toNum(a) * toNum(b),
  "/": (_rt, a, b) => toNum(a) / toNum(b),
  "%": (_rt, a, b) => toNum(a) % toNum(b),
  "===": (_rt, a, b) => a === b,
  "!==": (_rt, a, b) => a !== b,
  "<": (_rt, a, b) => {
    const [x, y] = compare(a, b);
    return x < y;
  },
  ">": (_rt, a, b) => {
    const [x, y] = compare(a, b);
    return x > y;
  },
  "<=": (_rt, a, b) => {
    const [x, y] = compare(a, b);
    return x <= y;
  },
  ">=": (_rt, a, b) => {
    const [x, y] = compare(a, b);
    return x >= y;
  },
};

function propertyKey(
  rt: Runtime,
  e: t.MemberExpression | t.OptionalMemberExpression,
  scope: Scope
): unknown {
  if (e.computed) {
    return evalExpr(rt, e.property, scope);
  }
  return e.property.type === "Identifier" ? e.property.name : undefined;
}

export function evalExpr(rt: Runtime, node: t.Node, scope: Scope): unknown {
  rt.tick();
  const e = unwrap(node);
  switch (e.type) {
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral":
      return e.value;
    case "NullLiteral":
      return null;
    case "Identifier":
      return scope.get(e.name);
    case "TemplateLiteral": {
      let out = "";
      e.quasis.forEach((q, i) => {
        out += q.value.cooked ?? "";
        if (i < e.expressions.length) {
          out += toStr(evalExpr(rt, e.expressions[i] as t.Node, scope));
        }
        capString(out);
      });
      rt.charge(out.length);
      return out;
    }
    case "ObjectExpression": {
      const o = nullObject();
      for (const p of e.properties) {
        if (p.type === "SpreadElement") {
          for (const [k, x] of domainEntries(
            evalExpr(rt, p.argument, scope),
            "object spread"
          )) {
            o[k] = x;
          }
          continue;
        }
        if (p.type !== "ObjectProperty") {
          throw new Unsupported("object method");
        }
        let k: unknown;
        if (p.computed) {
          k = evalExpr(rt, p.key, scope);
        } else if (p.key.type === "Identifier") {
          k = p.key.name;
        } else if (
          p.key.type === "StringLiteral" ||
          p.key.type === "NumericLiteral"
        ) {
          k = String(p.key.value);
        }
        if (typeof k !== "string" && typeof k !== "number") {
          throw new Unsupported("object key");
        }
        assertKey(String(k), "object key");
        o[String(k)] = evalExpr(rt, p.value, scope);
      }
      return o;
    }
    case "ArrayExpression": {
      const out: unknown[] = [];
      const add = (v: unknown) => {
        if (out.length >= LIMITS.arrayLength) {
          throw new Unsupported(
            `array longer than ${LIMITS.arrayLength} elements`
          );
        }
        out[out.length] = v;
      };
      for (const x of e.elements) {
        if (x === null) {
          add(undefined);
        } else if (x.type === "SpreadElement") {
          const v = evalExpr(rt, x.argument, scope);
          if (!Array.isArray(v)) {
            throw new Unsupported("spread of a non-array");
          }
          rt.charge(v.length);
          for (let i = 0; i < v.length; i++) {
            add(v[i]);
          }
        } else {
          add(evalExpr(rt, x, scope));
        }
      }
      return out;
    }
    case "MemberExpression":
    case "OptionalMemberExpression": {
      const obj = evalExpr(rt, e.object, scope);
      if (obj == null) {
        if (e.type === "OptionalMemberExpression") {
          return;
        }
        throw new Unsupported("member of null");
      }
      const key = propertyKey(rt, e, scope);
      if (
        obj instanceof Lazy ||
        obj instanceof ReactEmailBinding ||
        obj instanceof ReactBinding
      ) {
        throw new Unsupported(`member ${String(key)} of an import binding`);
      }
      const v = readMember(obj, key);
      if (typeof v === "function" && !isInterp(v)) {
        throw new Unsupported(`member ${String(key)} is a native function`);
      }
      return v;
    }
    case "ConditionalExpression":
      return evalExpr(rt, e.test, scope)
        ? evalExpr(rt, e.consequent, scope)
        : evalExpr(rt, e.alternate, scope);
    case "LogicalExpression": {
      const l = evalExpr(rt, e.left, scope);
      if (e.operator === "&&") {
        return l ? evalExpr(rt, e.right, scope) : l;
      }
      if (e.operator === "||") {
        return l || evalExpr(rt, e.right, scope);
      }
      return l ?? evalExpr(rt, e.right, scope);
    }
    case "UnaryExpression": {
      const v = evalExpr(rt, e.argument, scope);
      switch (e.operator) {
        case "!":
          return !v;
        case "-":
          return -toNum(v);
        case "+":
          return toNum(v);
        case "typeof":
          return typeof v;
        default:
          throw new Unsupported(`unary ${e.operator}`);
      }
    }
    case "BinaryExpression": {
      const f = BIN[e.operator];
      if (!f) {
        throw new Unsupported(`binary ${e.operator}`);
      }
      return f(rt, evalExpr(rt, e.left, scope), evalExpr(rt, e.right, scope));
    }
    case "ArrowFunctionExpression":
    case "FunctionExpression":
      return makeFn(rt, e.params, e.body, scope);
    case "JSXElement":
    case "JSXFragment":
      return renderJsx(rt, e, scope);
    case "CallExpression":
    case "OptionalCallExpression":
      return evalCall(rt, e, scope);
    default:
      throw new Unsupported(`expression ${e.type}`);
  }
}

function evalArgs(
  rt: Runtime,
  e: t.CallExpression | t.OptionalCallExpression,
  scope: Scope
): unknown[] {
  return e.arguments.map((a) => {
    if (a.type === "SpreadElement" || a.type === "ArgumentPlaceholder") {
      throw new Unsupported("spread argument");
    }
    return evalExpr(rt, a, scope);
  });
}

function evalCall(
  rt: Runtime,
  e: t.CallExpression | t.OptionalCallExpression,
  scope: Scope
): unknown {
  const callee = unwrap(e.callee);
  if (callee.type === "Identifier") {
    assertKey(callee.name, "identifier");
    const global = GLOBAL_CALLS.get(callee.name);
    if (global && !scope.has(callee.name)) {
      return global(rt, evalArgs(rt, e, scope));
    }
    const f = scope.get(callee.name);
    if (isInterp(f)) {
      return f(...evalArgs(rt, e, scope));
    }
    throw new Unsupported(`call of non-template function ${callee.name}`);
  }
  if (
    callee.type === "MemberExpression" ||
    callee.type === "OptionalMemberExpression"
  ) {
    const name =
      !callee.computed && callee.property.type === "Identifier"
        ? callee.property.name
        : null;
    if (name === null) {
      throw new Unsupported("computed method call");
    }
    assertKey(name, "method");
    if (callee.object.type === "Identifier") {
      assertKey(callee.object.name, "identifier");
      const ns = GLOBAL_NS.get(callee.object.name);
      if (ns && !scope.has(callee.object.name)) {
        const f = ns.get(name);
        if (!f) {
          throw new Unsupported(`${callee.object.name}.${name}`);
        }
        return f(rt, evalArgs(rt, e, scope));
      }
    }
    const recv = evalExpr(rt, callee.object, scope);
    if (recv == null) {
      if (
        callee.type === "OptionalMemberExpression" ||
        e.type === "OptionalCallExpression"
      ) {
        return;
      }
      throw new Unsupported("call on null");
    }
    if (isRecord(recv)) {
      // A template function stored as an object's own property.
      const own = readMember(recv, name);
      if (isInterp(own)) {
        return own(...evalArgs(rt, e, scope));
      }
      throw new Unsupported(`.${name}() is not a template function`);
    }
    const method = nativeMethod(recv, name);
    if (!method) {
      throw new Unsupported(
        `method .${name}() on ${Array.isArray(recv) ? "array" : typeof recv}`
      );
    }
    return method(rt, evalArgs(rt, e, scope));
  }
  const f = evalExpr(rt, callee, scope);
  if (isInterp(f)) {
    return f(...evalArgs(rt, e, scope));
  }
  throw new Unsupported("call expression");
}

// ---------------------------------------------------------------------------
// JSX.

type Tag = { type: unknown } | { fn: InterpFn };

function resolveTag(name: string, scope: Scope): Tag {
  if (name === "") {
    return { type: Fragment };
  }
  if (/^[a-z]/.test(name)) {
    if (!HTML_ALLOWED.has(name)) {
      throw new Unsupported(`html tag <${name}> is not allowed`);
    }
    return { type: name };
  }
  if (name.includes(".") || name.includes(":")) {
    throw new Unsupported(`member tag <${name}>`);
  }
  const v = scope.get(name);
  if (v instanceof ReactEmailBinding) {
    if (!RE_ALLOWED.has(v.name)) {
      throw new Unsupported(
        `@react-email/components "${v.name}" is not allowed`
      );
    }
    return { type: (ReactEmail as Record<string, unknown>)[v.name] };
  }
  if (v instanceof ReactBinding && v.name === "Fragment") {
    return { type: Fragment };
  }
  if (isInterp(v)) {
    return { fn: v };
  }
  throw new Unsupported(
    `<${name}> is not an allowed or template-defined component`
  );
}

function jsxName(n: t.Node): string {
  if (n.type === "JSXIdentifier") {
    return n.name;
  }
  if (n.type === "JSXMemberExpression") {
    return `${jsxName(n.object)}.${jsxName(n.property)}`;
  }
  if (n.type === "JSXNamespacedName") {
    return `${n.namespace.name}:${n.name.name}`;
  }
  return "?";
}

function setProp(
  props: Record<string, unknown>,
  name: string,
  value: unknown
): void {
  if (isBlockedProp(name, value)) {
    throw new Unsupported(`blocked prop ${name}`);
  }
  props[name] = value;
}

/**
 * What React may receive: primitives, elements the interpreter built, and
 * arrays and records of those. Anything else carrying `$$typeof` is a forged
 * element and is refused. Every value visited costs a step, and its text
 * counts against the output budget.
 */
function checkForReact(
  rt: Runtime,
  v: unknown,
  child: boolean,
  depth = 0
): void {
  rt.tick();
  if (typeof v === "string") {
    rt.emit(v.length);
    return;
  }
  if (isPrimitive(v)) {
    rt.emit(8);
    return;
  }
  if (depth > 32) {
    throw new Unsupported("value nested too deeply");
  }
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      checkForReact(rt, v[i], child, depth + 1);
    }
    return;
  }
  if (typeof v === "object" && v !== null && ELEMENTS.has(v)) {
    return;
  }
  if (child || !isRecord(v) || Object.hasOwn(v, "$$typeof")) {
    throw new Unsupported(
      child
        ? "only text, numbers and elements can be rendered as children"
        : "prop value is not a plain value"
    );
  }
  for (const k of Object.keys(v)) {
    rt.emit(k.length);
    checkForReact(rt, v[k], false, depth + 1);
  }
}

function build(
  rt: Runtime,
  tag: Tag,
  props: Record<string, unknown>,
  kids: unknown[]
): unknown {
  if ("fn" in tag) {
    const p = nullObject();
    for (const k of Object.keys(props)) {
      p[k] = props[k];
    }
    if (kids.length === 1) {
      p.children = kids[0];
    } else if (kids.length > 1) {
      p.children = kids;
    } else {
      p.children = undefined;
    }
    return tag.fn(p);
  }
  checkComponentProps(tag.type, props);
  rt.emit(64);
  for (const k of Object.keys(props)) {
    rt.emit(k.length);
    checkForReact(rt, props[k], false);
  }
  for (const kid of kids) {
    checkForReact(rt, kid, true);
  }
  const el = createElement(
    tag.type as Parameters<typeof createElement>[0],
    props,
    ...(kids as ReactNode[])
  );
  ELEMENTS.add(el);
  return el;
}

/**
 * JSX met inside an expression (a library component body, a `.map` callback).
 * Like the spike, a failing element renders null and is reported, so the rest
 * of the component still renders.
 */
function renderJsx(
  rt: Runtime,
  el: t.JSXElement | t.JSXFragment,
  scope: Scope
): unknown {
  try {
    return renderJsxUnsafe(rt, el, scope);
  } catch (err) {
    const message = issueMessage(err);
    if (message === null) {
      throw err;
    }
    rt.issues.push({ at: rt.at, message });
    return null;
  }
}

function renderJsxUnsafe(
  rt: Runtime,
  el: t.JSXElement | t.JSXFragment,
  scope: Scope
): unknown {
  const isFragment = el.type === "JSXFragment";
  const tag = resolveTag(
    isFragment ? "" : jsxName(el.openingElement.name),
    scope
  );
  const props: Record<string, unknown> = {};
  if (!isFragment) {
    for (const a of el.openingElement.attributes) {
      if (a.type === "JSXSpreadAttribute") {
        const v = evalExpr(rt, a.argument, scope);
        for (const [k, x] of domainEntries(v, "prop spread")) {
          setProp(props, k, x);
        }
        continue;
      }
      const name = jsxName(a.name);
      let value: unknown = true;
      if (a.value?.type === "StringLiteral") {
        value = a.value.value;
      } else if (a.value?.type === "JSXExpressionContainer") {
        if (a.value.expression.type === "JSXEmptyExpression") {
          continue;
        }
        value = evalExpr(rt, a.value.expression, scope);
      } else if (a.value) {
        value = evalExpr(rt, a.value, scope);
      }
      setProp(props, name, value);
    }
  }
  const kids: unknown[] = [];
  for (const ch of el.children) {
    if (ch.type === "JSXText") {
      const text = cleanJSXText(ch.value);
      if (text !== "") {
        kids.push(text);
      }
    } else if (ch.type === "JSXExpressionContainer") {
      if (ch.expression.type !== "JSXEmptyExpression") {
        kids.push(evalExpr(rt, ch.expression, scope));
      }
    } else if (ch.type === "JSXSpreadChild") {
      throw new Unsupported("spread child");
    } else {
      kids.push(renderJsx(rt, ch, scope));
    }
  }
  return build(rt, tag, props, kids);
}

/** Render a node of the entry's document tree. Unsupported constructs become issues and render null. */
export function renderNode(rt: Runtime, node: INode, scope: Scope): unknown {
  const outer = rt.at;
  rt.at = node.id;
  try {
    rt.tick();
    switch (node.kind) {
      case "text":
      case "handlebars":
        return node.value;
      case "ref":
      case "code":
        return evalExpr(rt, node.ast, scope);
      default:
        return renderElement(rt, node, scope);
    }
  } catch (err) {
    const message = issueMessage(err);
    if (message === null) {
      throw err;
    }
    rt.issues.push({ at: node.id, message });
    return null;
  } finally {
    rt.at = outer;
  }
}

/** The issue text for an error the interpreter can recover from, else null. */
export function issueMessage(err: unknown): string | null {
  if (err instanceof Unsupported) {
    return err.message;
  }
  if (err instanceof RangeError) {
    return `runtime limit: ${err.message}`;
  }
  if (err instanceof TypeError) {
    return `runtime error: ${err.message}`;
  }
  return null;
}

function renderElement(rt: Runtime, node: IElement, scope: Scope): unknown {
  const tag = resolveTag(node.tag, scope);
  const props: Record<string, unknown> = {};
  for (const p of node.props) {
    if (p.kind === "literal") {
      setProp(props, p.name, p.value);
    } else if (p.kind === "style") {
      const value = nullObject();
      for (const en of p.entries) {
        if (en.key === "...") {
          for (const [k, x] of domainEntries(
            evalExpr(rt, en.ast, scope),
            "style spread"
          )) {
            value[k] = x;
          }
          continue;
        }
        assertKey(en.key, "style key");
        value[en.key] =
          en.kind === "literal" ? en.value : evalExpr(rt, en.ast, scope);
      }
      setProp(props, p.name, value);
    } else if (p.name === "...") {
      const v = evalExpr(rt, p.ast as t.Node, scope);
      for (const [k, x] of domainEntries(v, "prop spread")) {
        setProp(props, k, x);
      }
    } else {
      setProp(props, p.name, evalExpr(rt, p.ast as t.Node, scope));
    }
  }
  const kids = node.children.map((c) => renderNode(rt, c, scope));
  return build(rt, tag, props, kids);
}
