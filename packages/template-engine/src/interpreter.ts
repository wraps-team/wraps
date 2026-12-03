// A small interpreter over the Babel AST. It never hands template code to the
// JavaScript engine: no eval, no Function constructor, no require, no dynamic
// import. Everything outside the allowlist throws `Unsupported`, which the
// renderer turns into an issue (ported from plans/template-editor/spike/src/safe.mjs).

import type * as t from "@babel/types";
import * as ReactEmail from "@react-email/components";
import { createElement, Fragment, type ReactNode } from "react";
import { isRelative, resolveRelative } from "./module-set";
import {
  cleanJSXText,
  type FileInfo,
  type IElement,
  type INode,
  unwrap,
} from "./parse";
import type { Issue, ModuleSet } from "./types";

export class Unsupported extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Unsupported";
  }
}

// React Email components a template may render.
const RE_ALLOWED = new Set([
  "Body",
  "Button",
  "CodeInline",
  "Column",
  "Container",
  "Font",
  "Head",
  "Heading",
  "Hr",
  "Html",
  "Img",
  "Link",
  "Markdown",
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
const BAD_URL = /^\s*(javascript|data:text\/html|vbscript):/i;
function isBlockedProp(name: string, value: unknown): boolean {
  if (
    // Any React escape hatch named dangerously* (raw HTML injection).
    name.startsWith("dangerously") ||
    name === "ref" ||
    /^on[A-Z]/i.test(name)
  ) {
    return true;
  }
  return (
    (name === "href" || name === "src") &&
    typeof value === "string" &&
    BAD_URL.test(value)
  );
}
const BAD_MEMBER = new Set([
  "constructor",
  "__proto__",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);
const METHODS: Record<"array" | "string" | "number", ReadonlySet<string>> = {
  array: new Set([
    "map",
    "filter",
    "join",
    "slice",
    "concat",
    "includes",
    "indexOf",
    "at",
    "flat",
    "flatMap",
    "reverse",
    "reduce",
    "some",
    "every",
    "find",
  ]),
  string: new Set([
    "startsWith",
    "endsWith",
    "includes",
    "toUpperCase",
    "toLowerCase",
    "trim",
    "slice",
    "split",
    "replace",
    "padStart",
    "padEnd",
    "charAt",
    "at",
    "indexOf",
    "toString",
  ]),
  number: new Set(["toFixed", "toString"]),
};
const GLOBAL_CALLS: Record<string, (v: unknown) => unknown> = {
  String,
  Number,
  Boolean,
};
const GLOBAL_NS: Record<string, Record<string, (...a: never[]) => unknown>> = {
  Math: {
    max: Math.max,
    min: Math.min,
    round: Math.round,
    floor: Math.floor,
    ceil: Math.ceil,
    abs: Math.abs,
  },
  Object: { keys: Object.keys, values: Object.values, entries: Object.entries },
  Array: { isArray: Array.isArray },
};

/** Budgets: the interpreter is not a hardened sandbox, but it bounds the obvious blowups. */
export const LIMITS = {
  steps: 2_000_000,
  callDepth: 200,
  stringLength: 1_000_000,
};

// Markers are classes/symbols, never duck-typed properties: the Proxy props
// return a truthy string for any key, so `v.__lazy` would misfire (spike finding).
const INTERP = Symbol("interp");
type InterpFn = ((...args: unknown[]) => unknown) & { [INTERP]: true };
const isInterp = (v: unknown): v is InterpFn =>
  typeof v === "function" && (v as Partial<InterpFn>)[INTERP] === true;

class Lazy {
  private done = false;
  private value: unknown;
  private readonly fn: () => unknown;
  constructor(fn: () => unknown) {
    this.fn = fn;
  }
  get(): unknown {
    if (!this.done) {
      this.value = this.fn();
      this.done = true;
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
export class Runtime {
  readonly issues: Issue[] = [];
  /** Id of the entry node being rendered, for issue locations. */
  at = "root";
  private steps = 0;
  private depth = 0;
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
      throw new Unsupported(`step budget of ${LIMITS.steps} exceeded`);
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
      const ns: Record<string, unknown> = {};
      for (const [k, v] of m.exports) {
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

function markInterp(fn: (...args: never[]) => unknown): InterpFn {
  const f = fn as unknown as InterpFn;
  f[INTERP] = true;
  return f;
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
      const used: string[] = [];
      for (const prop of p.properties) {
        if (prop.type === "RestElement") {
          const rest: Record<string, unknown> = {};
          for (const k of Object.keys(value)) {
            if (!used.includes(k)) {
              rest[k] = (value as Record<string, unknown>)[k];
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
        if (typeof key !== "string" || BAD_MEMBER.has(key)) {
          throw new Unsupported("blocked destructuring key");
        }
        used.push(key);
        bindPattern(
          rt,
          prop.value,
          (value as Record<string, unknown>)[key],
          scope
        );
      }
      return;
    }
    case "ArrayPattern":
      p.elements.forEach((el, i) => {
        if (el) {
          bindPattern(rt, el, (value as unknown[] | undefined)?.[i], scope);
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

function capString<T>(v: T): T {
  if (typeof v === "string" && v.length > LIMITS.stringLength) {
    throw new Unsupported(
      `string longer than ${LIMITS.stringLength} characters`
    );
  }
  return v;
}

const BIN: Record<string, (a: never, b: never) => unknown> = {
  "+": (a: number, b: number) => capString(a + b),
  "-": (a: number, b: number) => a - b,
  "*": (a: number, b: number) => a * b,
  "/": (a: number, b: number) => a / b,
  "%": (a: number, b: number) => a % b,
  "===": (a: unknown, b: unknown) => a === b,
  "!==": (a: unknown, b: unknown) => a !== b,
  "<": (a: number, b: number) => a < b,
  ">": (a: number, b: number) => a > b,
  "<=": (a: number, b: number) => a <= b,
  ">=": (a: number, b: number) => a >= b,
};

function typeKey(v: unknown): "array" | "string" | "number" | null {
  if (Array.isArray(v)) {
    return "array";
  }
  if (typeof v === "string") {
    return "string";
  }
  if (typeof v === "number") {
    return "number";
  }
  return null;
}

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
    case "TemplateLiteral":
      return capString(
        e.quasis
          .map(
            (q, i) =>
              (q.value.cooked ?? "") +
              (i < e.expressions.length
                ? String(evalExpr(rt, e.expressions[i] as t.Node, scope))
                : "")
          )
          .join("")
      );
    case "ObjectExpression": {
      const o: Record<string, unknown> = {};
      for (const p of e.properties) {
        if (p.type === "SpreadElement") {
          const v = evalExpr(rt, p.argument, scope);
          if (v && typeof v === "object") {
            for (const [k, x] of Object.entries(v)) {
              if (!BAD_MEMBER.has(k)) {
                o[k] = x;
              }
            }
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
        if (BAD_MEMBER.has(String(k))) {
          throw new Unsupported(`blocked key ${String(k)}`);
        }
        o[k] = evalExpr(rt, p.value, scope);
      }
      return o;
    }
    case "ArrayExpression":
      return e.elements.flatMap((x) => {
        if (x === null) {
          return [undefined];
        }
        if (x.type === "SpreadElement") {
          const v = evalExpr(rt, x.argument, scope);
          if (!Array.isArray(v)) {
            throw new Unsupported("spread of a non-array");
          }
          return v;
        }
        return [evalExpr(rt, x, scope)];
      });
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
      if (typeof key !== "string" && typeof key !== "number") {
        throw new Unsupported("non-string member key");
      }
      if (BAD_MEMBER.has(String(key))) {
        throw new Unsupported(`blocked member ${String(key)}`);
      }
      if (
        obj instanceof Lazy ||
        obj instanceof ReactEmailBinding ||
        obj instanceof ReactBinding
      ) {
        throw new Unsupported(`member ${String(key)} of an import binding`);
      }
      const v = (obj as Record<string, unknown>)[key];
      if (typeof v === "function" && !isInterp(v)) {
        throw new Unsupported(
          `reading native method ${String(key)} without calling it`
        );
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
          return -(v as number);
        case "+":
          return +(v as number);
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
      return f(
        evalExpr(rt, e.left, scope) as never,
        evalExpr(rt, e.right, scope) as never
      );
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

const PAD_METHODS = new Set(["padStart", "padEnd"]);

function evalCall(
  rt: Runtime,
  e: t.CallExpression | t.OptionalCallExpression,
  scope: Scope
): unknown {
  const callee = unwrap(e.callee);
  if (callee.type === "Identifier") {
    const global = GLOBAL_CALLS[callee.name];
    if (global && !scope.has(callee.name)) {
      return global(evalArgs(rt, e, scope)[0]);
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
    if (callee.object.type === "Identifier" && name !== null) {
      const ns = GLOBAL_NS[callee.object.name];
      if (ns && !scope.has(callee.object.name)) {
        const f = Object.hasOwn(ns, name) ? ns[name] : undefined;
        if (!f) {
          throw new Unsupported(`${callee.object.name}.${name}`);
        }
        return f(...(evalArgs(rt, e, scope) as never[]));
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
    if (
      name !== null &&
      recv &&
      typeof recv === "object" &&
      !Array.isArray(recv)
    ) {
      const own = Object.hasOwn(recv, name)
        ? (recv as Record<string, unknown>)[name]
        : undefined;
      if (isInterp(own)) {
        return own(...evalArgs(rt, e, scope));
      }
    }
    const tk = typeKey(recv);
    if (!(tk && name && METHODS[tk].has(name))) {
      throw new Unsupported(
        `method .${name ?? "[computed]"}() on ${tk ?? typeof recv}`
      );
    }
    const args = evalArgs(rt, e, scope);
    if (name === "replace" && typeof args[0] !== "string") {
      throw new Unsupported("replace with a non-string pattern");
    }
    if (PAD_METHODS.has(name) && Number(args[0]) > LIMITS.stringLength) {
      throw new Unsupported(`${name} longer than ${LIMITS.stringLength}`);
    }
    if (args.some((a) => typeof a === "function" && !isInterp(a))) {
      throw new Unsupported("native function passed as an argument");
    }
    const method = (recv as Record<string, unknown>)[name] as (
      ...a: unknown[]
    ) => unknown;
    return capString(Reflect.apply(method, recv, args));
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
  if (isBlockedProp(name, value) || BAD_MEMBER.has(name)) {
    throw new Unsupported(`blocked prop ${name}`);
  }
  props[name] = value;
}

function build(
  tag: Tag,
  props: Record<string, unknown>,
  kids: unknown[]
): unknown {
  if ("fn" in tag) {
    let children: unknown;
    if (kids.length === 1) {
      children = kids[0];
    } else if (kids.length > 1) {
      children = kids;
    }
    return tag.fn({ ...props, children });
  }
  return createElement(
    tag.type as Parameters<typeof createElement>[0],
    props,
    ...(kids as ReactNode[])
  );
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
        for (const [k, x] of Object.entries(v ?? {})) {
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
  return build(tag, props, kids);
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
      const value: Record<string, unknown> = {};
      for (const en of p.entries) {
        if (en.key === "...") {
          const v = evalExpr(rt, en.ast, scope);
          if (v && typeof v === "object") {
            Object.assign(value, v);
          }
          continue;
        }
        value[en.key] =
          en.kind === "literal" ? en.value : evalExpr(rt, en.ast, scope);
      }
      setProp(props, p.name, value);
    } else if (p.name === "...") {
      const v = evalExpr(rt, p.ast as t.Node, scope);
      for (const [k, x] of Object.entries(v ?? {})) {
        setProp(props, k, x);
      }
    } else {
      setProp(props, p.name, evalExpr(rt, p.ast as t.Node, scope));
    }
  }
  const kids = node.children.map((c) => renderNode(rt, c, scope));
  return build(tag, props, kids);
}
