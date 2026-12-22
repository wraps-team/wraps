// biome-ignore-all lint/style/useForOf: template arrays are walked by index, so no Array.prototype iterator is looked up on them.
// A small interpreter over the Babel AST. It never hands template code to the
// JavaScript engine: no eval, no Function constructor, no require, no dynamic
// import. Values stay inside the closed domain of values.ts and methods run
// from the tables in natives.ts. Everything outside the allowlist throws
// `Unsupported`, which the renderer turns into an issue.

import type * as t from "@babel/types";
// The allowlisted components only, each from its own package at the
// version @react-email/components pins (test/security.test.ts checks the
// pins). This narrows what src/ depends on, not what loads: Tailwind imports
// @react-email/code-block statically, so Prism still loads, and 097 aliases
// that package to a stub in its own bundle (087 evidence, "Import cost").
import { Body } from "@react-email/body";
import { Button } from "@react-email/button";
import { Column } from "@react-email/column";
import { Container } from "@react-email/container";
import { Head } from "@react-email/head";
import { Heading } from "@react-email/heading";
import { Hr } from "@react-email/hr";
import { Html } from "@react-email/html";
import { Img } from "@react-email/img";
import { Link } from "@react-email/link";
import { Preview } from "@react-email/preview";
import { Row } from "@react-email/row";
import { Section } from "@react-email/section";
import { Tailwind } from "@react-email/tailwind";
import { Text } from "@react-email/text";
import { createElement, Fragment, isValidElement, type ReactNode } from "react";
import { isRelative, resolveRelative } from "./module-set";
import { GLOBAL_CALLS, GLOBAL_NS, type Meter, nativeMethod } from "./natives";
import {
  cleanJSXText,
  type FileInfo,
  type IElement,
  type INode,
  unwrap,
} from "./parse";
import { buttonPaddingProblem, isBlockedName, propProblem } from "./props";
import {
  checkDefault,
  checkTest,
  concat,
  conditional,
  lowerChildren,
  lowerProp,
  symbolicPlus,
} from "./symbolic";
import type { Issue, ModuleSet } from "./types";
import {
  assertKey,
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
  refuseSymbolic,
  STEP_UNITS,
  symbolicInfo,
  toNum,
  toStr,
  truthy,
  Unsupported,
  type VarInfo,
} from "./values";

// React Email components a template may render. CodeInline is not one: it
// renders a bare <style> in the body, which verifyHtml always refuses
// (087 review 3, finding 5).
/** The @react-email/components names a template may import, and what each renders. */
export const RE_COMPONENTS = new Map<string, unknown>([
  ["Body", Body],
  ["Button", Button],
  ["Column", Column],
  ["Container", Container],
  ["Head", Head],
  ["Heading", Heading],
  ["Hr", Hr],
  ["Html", Html],
  ["Img", Img],
  ["Link", Link],
  ["Preview", Preview],
  ["Row", Row],
  ["Section", Section],
  ["Tailwind", Tailwind],
  ["Text", Text],
]);
export const HTML_ALLOWED = new Set([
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

/** Props no element or component may receive, checked as JSX props are collected. */
function isBlockedProp(name: string): boolean {
  return isBlockedName(name);
}

/** Props refused for a specific React Email component, beyond the allowlist. */
function checkComponentProps(
  name: string,
  props: Record<string, unknown>
): void {
  if (name === "Button") {
    const problem = buttonPaddingProblem(props.style);
    if (problem !== null) {
      throw new Unsupported(problem);
    }
  }
}

const ReactEmailTailwind = Tailwind as unknown as (
  props: Record<string, unknown>
) => ReactNode;

/**
 * Tailwind, with the CSS it generates checked before React writes it into
 * <style> unescaped. css-tree decodes CSS escapes, so the class name check
 * alone can't promise the CSS has no `<`.
 */
export function CheckedTailwind(props: Record<string, unknown>): ReactNode {
  const tree = ReactEmailTailwind(props);
  const stack: unknown[] = [tree];
  while (stack.length > 0) {
    const n = stack.pop();
    if (Array.isArray(n)) {
      for (let i = 0; i < n.length; i++) {
        stack.push(n[i]);
      }
      continue;
    }
    if (!isValidElement(n)) {
      continue;
    }
    const p = n.props as Record<string, unknown>;
    // Any raw-HTML prop (an object with a string `__html`), whatever its
    // name: Tailwind uses one for the <style> it writes into the head.
    for (const v of Object.values(p)) {
      const raw =
        typeof v === "object" && v !== null
          ? (v as { __html?: unknown }).__html
          : undefined;
      if (typeof raw === "string" && raw.includes("<")) {
        throw new Error("Tailwind generated CSS containing <");
      }
    }
    stack.push(p.children);
  }
  return tree;
}

/** Types that render only their children, with no element around them. */
const WRAPPERLESS: ReadonlySet<unknown> = new Set([Fragment, CheckedTailwind]);

/** Elements already placed once; each further placement renders them again. */
const USED = new WeakSet<object>();
/** Characters an element renders: 64, its props, and its children's. */
const COSTS = new WeakMap<object, number>();

function elementCost(el: object): number {
  return COSTS.get(el) ?? 64;
}

function subtreeCost(v: unknown): number {
  if (typeof v === "string") {
    return v.length;
  }
  if (isPrimitive(v)) {
    return 8;
  }
  if (Array.isArray(v)) {
    let n = 0;
    for (let i = 0; i < v.length; i++) {
      n += subtreeCost(v[i]);
    }
    return n;
  }
  if (typeof v === "object" && v !== null && ELEMENTS.has(v)) {
    return elementCost(v);
  }
  return 0;
}

/**
 * Tailwind's work grows with the elements and class tokens under it (its
 * class list is copied per element, and its compiler is shared by the
 * process), so both are capped per <Tailwind>.
 */
function checkTailwindLoad(rt: Runtime, kids: unknown[]): void {
  let elements = 0;
  let tokens = 0;
  const distinct = new Set<string>();
  const stack: unknown[] = [kids];
  while (stack.length > 0) {
    const v = stack.pop();
    rt.tick();
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        stack.push(v[i]);
      }
      continue;
    }
    if (typeof v !== "object" || v === null || !ELEMENTS.has(v)) {
      continue;
    }
    elements += 1;
    if (elements > LIMITS.tailwindElements) {
      throw new Unsupported(
        `more than ${LIMITS.tailwindElements} elements under <Tailwind>`
      );
    }
    const props = (v as { props: Record<string, unknown> }).props;
    const cls = props.className;
    if (typeof cls === "string") {
      for (const token of cls.split(/\s+/)) {
        if (token !== "") {
          tokens += 1;
          distinct.add(token);
        }
      }
      if (tokens > LIMITS.tailwindClassTokens) {
        throw new Unsupported(
          `more than ${LIMITS.tailwindClassTokens} class names under <Tailwind>`
        );
      }
      if (distinct.size > LIMITS.tailwindDistinctClasses) {
        throw new Unsupported(
          `more than ${LIMITS.tailwindDistinctClasses} distinct class names under <Tailwind>`
        );
      }
    }
    stack.push(props.children);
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
  /** `Runtime.branches` when the scope was made. */
  private readonly branches: number;
  constructor(parent: Scope | null = null, branches = 0) {
    this.parent = parent;
    this.branches = branches;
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
  /** `branches` is `Runtime.branches` at the assignment. */
  assign(name: string, v: unknown, branches: number): void {
    for (let s: Scope | null = this; s; s = s.parent) {
      if (s.vars.has(name)) {
        if (s.branches < branches) {
          throw new Unsupported(
            `assignment to ${name} inside a conditional on a variable`
          );
        }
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
  /**
   * Put each entry node's id on the element it renders, for the editor's
   * canvas. Per call, never module state: a warm renderer serves calls in turn.
   */
  readonly nodeIds: boolean;
  /**
   * Prop reads are variables (values.ts `SymbolicInfo`), and conditionals on
   * them emit handlebars blocks. Per call, like `nodeIds`.
   */
  readonly symbolic: boolean;

  constructor(
    files: ModuleSet["files"],
    parsed: Map<string, FileInfo>,
    nodeIds = false,
    symbolic = false
  ) {
    this.files = files;
    this.parsed = parsed;
    this.nodeIds = nodeIds;
    this.symbolic = symbolic;
  }

  /**
   * How many conditionals on a variable are being evaluated, one inside the
   * other. Both branches of one are evaluated, so neither may change anything
   * the other, or the code after them, can see.
   */
  branches = 0;
  readonly wrapperless = WRAPPERLESS;

  /** Evaluate one branch of a conditional on a variable. */
  branch(evaluate: () => unknown): unknown {
    this.branches += 1;
    try {
      return evaluate();
    } finally {
      this.branches -= 1;
    }
  }

  /**
   * A module value. It belongs to the module, not to the branch that happens
   * to read it first.
   */
  private moduleValue(init: t.Expression, scope: Scope): Lazy {
    return new Lazy(() => {
      const { branches } = this;
      this.branches = 0;
      try {
        return evalExpr(this, init, scope);
      } finally {
        this.branches = branches;
      }
    });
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

  /** Bytes counted against the output budget so far. */
  outputUsed(): number {
    return this.output;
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
            new Lazy(() => {
              const v =
                from === undefined
                  ? scope.get(local)
                  : this.importBinding(from, local, info.path);
              // A re-export (`export { x } from "./y"`) imports a Lazy.
              return v instanceof Lazy ? v.get() : v;
            })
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
          exports.set("default", this.moduleValue(d as t.Expression, scope));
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
          const f = this.moduleValue(v.init, scope);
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
      const s = new Scope(scope, rt.branches);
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
      checkDefault(value);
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
        if (prop.computed || prop.key.type !== "Identifier") {
          // `readMember` can't tell these from a dotted read.
          refuseSymbolic(value, "a destructuring key that isn't a plain name");
        }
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
        const branch = truthy(evalExpr(rt, st.test, scope))
          ? st.consequent
          : st.alternate;
        if (branch) {
          const r = execBlock(
            rt,
            branch.type === "BlockStatement" ? branch.body : [branch],
            new Scope(scope, rt.branches)
          );
          if (r.returned) {
            return r;
          }
        }
        break;
      }
      case "BlockStatement": {
        const r = execBlock(rt, st.body, new Scope(scope, rt.branches));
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
          scope.assign(x.left.name, evalExpr(rt, x.right, scope), rt.branches);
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
  if (symbolicInfo(a) !== undefined || symbolicInfo(b) !== undefined) {
    return symbolicPlus(rt, a, b);
  }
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

function same(a: unknown, b: unknown, what: string): boolean {
  refuseSymbolic(a, what);
  refuseSymbolic(b, what);
  return a === b;
}

const BIN: Record<string, (rt: Runtime, a: unknown, b: unknown) => unknown> = {
  "+": plus,
  "-": (_rt, a, b) => toNum(a) - toNum(b),
  "*": (_rt, a, b) => toNum(a) * toNum(b),
  "/": (_rt, a, b) => toNum(a) / toNum(b),
  "%": (_rt, a, b) => toNum(a) % toNum(b),
  "===": (_rt, a, b) => same(a, b, "`===`"),
  "!==": (_rt, a, b) => !same(a, b, "`!==`"),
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

/**
 * Compound tests, by the operator they are the left side of (`?` for
 * a ternary's test) and their own: what to write instead. A conditional
 * value is never tested, so each has to be nested by hand.
 */
const COMPOUND_TESTS: Record<string, [form: string, rewrite: string]> = {
  "? &&": ["a && b ? X : Y", "a ? (b ? X : Y) : Y"],
  "? ||": ["a || b ? X : Y", "a ? X : (b ? X : Y)"],
  "&& &&": ["a && b && X", "a && (b && X)"],
  "&& ||": ["(a || b) && X", "a ? X : (b && X)"],
  "|| ||": ["a || b || X", "a || (b || X)"],
  "|| &&": ["(a && b) || X", "a ? (b || X) : X"],
  "?? ??": ["a ?? b ?? X", "a ?? (b ?? X)"],
};

/**
 * What a conditional tests, in symbolic mode: a variable, or any other value.
 * `!x` on a variable is read here, as `negated`, and is never a value.
 */
type Test =
  | { variable: VarInfo; value: unknown; negated: boolean }
  | { variable: null; value: unknown };

function readTest(
  rt: Runtime,
  node: t.Node,
  scope: Scope,
  operator: "?" | "&&" | "||" | "??"
): Test {
  const e = unwrap(node);
  const negated =
    operator !== "??" && e.type === "UnaryExpression" && e.operator === "!";
  const value = evalExpr(rt, negated ? e.argument : e, scope);
  const s = symbolicInfo(value);
  if (s === undefined) {
    return { variable: null, value: negated ? !value : value };
  }
  if (s.kind === "var") {
    checkTest(s);
    return { variable: s, value, negated };
  }
  const compound =
    e.type === "LogicalExpression"
      ? COMPOUND_TESTS[`${operator} ${e.operator}`]
      : undefined;
  throw new Unsupported(
    compound
      ? `a compound condition isn't supported: write \`${compound[0]}\` as \`${compound[1]}\``
      : "a conditional value can't be tested: only a variable itself can"
  );
}

/** `?:` in symbolic mode. Both branches of a condition on a variable are evaluated. */
function symbolicConditional(
  rt: Runtime,
  e: t.ConditionalExpression,
  scope: Scope
): unknown {
  const test = readTest(rt, e.test, scope, "?");
  if (test.variable === null) {
    return evalExpr(rt, test.value ? e.consequent : e.alternate, scope);
  }
  const [set, unset] = test.negated
    ? [e.alternate, e.consequent]
    : [e.consequent, e.alternate];
  return conditional(
    rt,
    test.variable,
    rt.branch(() => evalExpr(rt, set, scope)),
    rt.branch(() => evalExpr(rt, unset, scope))
  );
}

/** `&&`, `||` and `??` in symbolic mode. */
function symbolicLogical(
  rt: Runtime,
  e: t.LogicalExpression,
  scope: Scope
): unknown {
  const test = readTest(rt, e.left, scope, e.operator);
  const right = () => evalExpr(rt, e.right, scope);
  const { value } = test;
  if (test.variable === null) {
    if (e.operator === "&&") {
      return value ? right() : value;
    }
    return e.operator === "||" ? value || right() : (value ?? right());
  }
  if (e.operator === "&&") {
    if (test.variable.mayBeNumber) {
      const { name } = test.variable;
      throw new Unsupported(
        `\`&&\` on the number ${name} isn't supported: React shows 0 where a send shows nothing, so write \`${name} ? … : null\``
      );
    }
    const shown = rt.branch(right);
    return test.negated
      ? conditional(rt, test.variable, undefined, shown)
      : conditional(rt, test.variable, shown, undefined);
  }
  if (test.negated) {
    throw new Unsupported("`!x || a` on a variable isn't supported");
  }
  if (
    e.operator === "??" &&
    (test.variable.mayBeNumber || test.variable.mayBeBoolean)
  ) {
    throw new Unsupported(
      `\`??\` on ${test.variable.name} isn't supported: it keeps 0 and false, and a send takes the fallback`
    );
  }
  return conditional(rt, test.variable, value, rt.branch(right));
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
      if (rt.symbolic) {
        const parts: unknown[] = [];
        e.quasis.forEach((q, i) => {
          parts.push(q.value.cooked ?? "");
          if (i < e.expressions.length) {
            parts.push(evalExpr(rt, e.expressions[i] as t.Node, scope));
          }
        });
        return concat(rt, parts);
      }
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
      if (e.computed) {
        refuseSymbolic(obj, "a computed read");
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
      if (rt.symbolic) {
        return symbolicConditional(rt, e, scope);
      }
      return truthy(evalExpr(rt, e.test, scope))
        ? evalExpr(rt, e.consequent, scope)
        : evalExpr(rt, e.alternate, scope);
    case "LogicalExpression": {
      if (rt.symbolic) {
        return symbolicLogical(rt, e, scope);
      }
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
          if (symbolicInfo(v) !== undefined) {
            throw new Unsupported(
              "`!` on a variable works only as the whole test of `?:` or the left side of `&&`"
            );
          }
          return !v;
        case "-":
          return -toNum(v);
        case "+":
          return toNum(v);
        case "typeof":
          refuseSymbolic(v, "`typeof`");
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
    refuseSymbolic(recv, `\`.${name}()\``);
    if (isRecord(recv)) {
      // A template function stored as an object's own property.
      const own = readMember(recv, name);
      if (isInterp(own)) {
        return own(...evalArgs(rt, e, scope));
      }
      throw new Unsupported(`.${name}() is not a template function`);
    }
    if (rt.branches > 0 && name === "reverse" && Array.isArray(recv)) {
      // The only method that changes its receiver.
      throw new Unsupported(".reverse() inside a conditional on a variable");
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

type Tag = { type: unknown; name: string } | { fn: InterpFn };

function resolveTag(name: string, scope: Scope): Tag {
  if (name === "") {
    return { type: Fragment, name: "Fragment" };
  }
  if (/^[a-z]/.test(name)) {
    if (!HTML_ALLOWED.has(name)) {
      throw new Unsupported(`html tag <${name}> is not allowed`);
    }
    return { type: name, name };
  }
  if (name.includes(".") || name.includes(":")) {
    throw new Unsupported(`member tag <${name}>`);
  }
  const v = scope.get(name);
  if (v instanceof ReactEmailBinding) {
    const component = RE_COMPONENTS.get(v.name);
    if (component === undefined) {
      throw new Unsupported(
        `@react-email/components "${v.name}" is not allowed`
      );
    }
    const type = v.name === "Tailwind" ? CheckedTailwind : component;
    return { type, name: v.name };
  }
  if (v instanceof ReactBinding && v.name === "Fragment") {
    return { type: Fragment, name: "Fragment" };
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
  if (isBlockedProp(name)) {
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
    // The first use of an element was charged when it was built; every
    // further use renders it again, so it costs its whole subtree.
    if (USED.has(v)) {
      rt.emit(elementCost(v));
    } else {
      USED.add(v);
    }
    return;
  }
  refuseSymbolic(v, child ? "a child" : "a prop value");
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

/** The attribute the canvas maps clicks by. Templates can't write it (`isReservedAttribute`). */
const NODE_ID = "data-node-id";

/** Types that render no element of their own to carry an id: Fragment and the no-props components. */
const NO_NODE_ID = new Set<unknown>([...WRAPPERLESS, Preview, Head]);

/**
 * A library component's output with the entry node's id on its outermost
 * element. The element is rebuilt here, never cloned, so it is one the
 * interpreter made and costed. A string, an array, a fragment, or an element
 * that already carries an entry node's id (a library returning its
 * `children`) gets none: a wrapper span would change the HTML around it
 * (React's `<!-- -->` text separators), and the ids may only add attributes.
 */
function withNodeId(rt: Runtime, out: unknown, id: string): unknown {
  if (typeof out !== "object" || out === null || !ELEMENTS.has(out)) {
    return out;
  }
  const el = out as { type: unknown; key: string | null; props: object };
  if (NO_NODE_ID.has(el.type) || Object.hasOwn(el.props, NODE_ID)) {
    return out;
  }
  // The copy stands in for `out`, so it takes over `out`'s placement:
  // charged as `checkForReact` would charge placing `out` itself.
  if (USED.has(out)) {
    rt.emit(elementCost(out));
  } else {
    USED.add(out);
  }
  const bytes = NODE_ID.length + id.length;
  rt.emit(bytes);
  const props: Record<string, unknown> = {
    ...el.props,
    // React stringifies any key that isn't undefined: null would become "null".
    ...(el.key === null ? {} : { key: el.key }),
    [NODE_ID]: id,
  };
  const copy = createElement(
    el.type as Parameters<typeof createElement>[0],
    props
  );
  ELEMENTS.add(copy);
  COSTS.set(copy, elementCost(out) + bytes);
  return copy;
}

function build(
  rt: Runtime,
  tag: Tag,
  props: Record<string, unknown>,
  children: unknown[],
  nodeId?: string
): unknown {
  let kids = children;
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
  if (rt.symbolic) {
    // Before the allowlist and the caps below, so they see what React gets.
    const owner = { name: tag.name, html: typeof tag.type === "string" };
    for (const k of Object.keys(props)) {
      props[k] = lowerProp(rt, owner, k, props[k]);
    }
    kids = lowerChildren(rt, tag.name, kids);
  }
  for (const k of Object.keys(props)) {
    const problem = propProblem(tag.name, k, props[k]);
    if (problem !== null) {
      throw new Unsupported(problem);
    }
  }
  checkComponentProps(tag.name, props);
  if (nodeId !== undefined && !NO_NODE_ID.has(tag.type)) {
    // After the allowlist, which refuses this name from templates. Costed
    // with the other props below.
    props[NODE_ID] = nodeId;
  }
  const before = rt.outputUsed();
  rt.emit(64);
  for (const k of Object.keys(props)) {
    rt.emit(k.length);
    checkForReact(rt, props[k], false);
  }
  const kidsFrom = rt.outputUsed();
  for (const kid of kids) {
    checkForReact(rt, kid, true);
  }
  const kidsCost = subtreeCost(kids);
  if (tag.name === "Tailwind") {
    checkTailwindLoad(rt, kids);
  }
  const el = createElement(
    tag.type as Parameters<typeof createElement>[0],
    props,
    ...(kids as ReactNode[])
  );
  ELEMENTS.add(el);
  const own = kidsFrom - before;
  COSTS.set(el, own + kidsCost);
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
  if (!rt.nodeIds) {
    return build(rt, tag, props, kids);
  }
  if ("fn" in tag) {
    return withNodeId(rt, build(rt, tag, props, kids), node.id);
  }
  return build(rt, tag, props, kids, node.id);
}
