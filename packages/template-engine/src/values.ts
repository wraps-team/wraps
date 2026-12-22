// biome-ignore-all lint/style/useForOf: template arrays are walked by index, so no Array.prototype iterator is looked up on them.
// The interpreter's closed value domain. A template only ever holds:
//   - primitives (string, number, boolean, null, undefined);
//   - arrays the interpreter built;
//   - null-prototype objects the interpreter built (object literals, module
//     namespaces, component props, provided props converted by `toDomain`);
//   - the props Proxy of the entry component (`PROPS`);
//   - interpreter functions (`isInterp`);
//   - React elements the interpreter built (`ELEMENTS`), which are opaque;
//   - in symbolic mode only, the values of `SymbolicInfo`, opaque too.
// Property reads take own data properties only, and methods run from the
// tables in natives.ts, never through a lookup on a native receiver. So no
// template can reach a native object, a prototype or a native function.

export class Unsupported extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Unsupported";
  }
}

/**
 * A whole-render budget (steps, time, output) ran out. Unlike `Unsupported`,
 * the per-element recovery doesn't catch it: the render stops and reports one
 * issue, since nothing more can be rendered within the budget.
 */
export class BudgetExceeded extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetExceeded";
  }
}

/**
 * Budgets for one render. Mutable so a test can tighten one; production code
 * never writes them.
 */
export const LIMITS = {
  /** Interpreter steps; work proportional to a value's size costs extra steps (`STEP_UNITS`). */
  steps: 2_000_000,
  callDepth: 200,
  stringLength: 1_000_000,
  arrayLength: 10_000,
  /** Characters of text and attribute values, plus a fixed cost per element, passed to React. */
  outputBytes: 4_000_000,
  /** Wall-clock budget for interpreting one template, checked in the step loop. */
  timeMs: 5000,
  /** Characters in any one file of the import closure; checked before parsing. */
  sourceBytes: 512_000,
  /** Characters in the whole import closure (entry included); checked before parsing. */
  closureBytes: 2_000_000,
  /** Files in the import closure (entry included); checked before parsing. */
  closureFiles: 256,
  /** JSX nesting and nodes in the entry's tree (corpus maxima: 11 and 262). */
  jsxDepth: 128,
  jsxNodes: 20_000,
  /** Ops in one `apply` call (each re-parses the entry). */
  opsPerApply: 1000,
  /** Entry source one `apply` call may re-parse in total (its size, once per op). */
  applyParseBytes: 2_000_000,
  /** Elements, class names and distinct class names under one <Tailwind> (corpus maxima: 118, 497, 61). */
  tailwindElements: 2000,
  tailwindClassTokens: 8000,
  tailwindDistinctClasses: 800,
  /** Variables `compile` reports, and the length of each name. */
  variables: 500,
  variableName: 64,
  /** Characters of the `testData` export once serialised. */
  testDataBytes: 256_000,
  /** `setInline` runs in one op, marks on one run, and the length of a run's text, an atom's `src` and a link's `href`. */
  inlineRuns: 2000,
  inlineMarks: 8,
  inlineTextChars: 50_000,
  inlineSrcChars: 2000,
  inlineHrefChars: 2048,
  /** Characters of text, `src`, `href` and `hrefExpr` in all the runs of one `setInline`. */
  inlineTotalChars: 200_000,
};

/** Characters or array elements of work per extra step. */
export const STEP_UNITS = 16;

/** Never usable as identifiers, object keys, destructuring keys or member names. */
export const BLOCKED_KEYS: ReadonlySet<string> = new Set([
  "constructor",
  "prototype",
  "__proto__",
  "$$typeof",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

export function assertKey(key: string, what: string): void {
  if (BLOCKED_KEYS.has(key)) {
    throw new Unsupported(`${what} "${key}" is not allowed`);
  }
}

// Markers are a symbol and WeakSets, never duck-typed properties: the props
// Proxy answers every key with a string.
const INTERP = Symbol("interp");
export type InterpFn = ((...args: unknown[]) => unknown) & { [INTERP]: true };

export function isInterp(v: unknown): v is InterpFn {
  return typeof v === "function" && Object.hasOwn(v, INTERP);
}

export function markInterp(fn: (...args: never[]) => unknown): InterpFn {
  Object.defineProperty(fn, INTERP, { value: true });
  return fn as unknown as InterpFn;
}

/** React elements the interpreter built. Any other object carrying `$$typeof` is refused. */
export const ELEMENTS = new WeakSet<object>();

/** The entry component's props Proxy (render.ts): reads go through its `get` trap. */
export const PROPS = new WeakSet<object>();

// Symbolic mode's values (compile's `symbolic` option). The value a template
// holds is an empty frozen object, and what it stands for lives here, so a
// site that doesn't know about these values finds nothing to read. symbolic.ts
// builds the conditionals and writes all three out for React.

/** A template variable: a prop read. */
export type VarInfo = {
  readonly kind: "var";
  /** `firstName`, or a dotted read of one (`contact.firstName`). */
  readonly name: string;
  /** The entry's `Props` type allows a number, or a boolean (never set on a dotted name). */
  readonly mayBeNumber: boolean;
  readonly mayBeBoolean: boolean;
  /** The entry's `Props` type is `string`, so `+` joins it (also never set on a dotted name). */
  readonly isString: boolean;
  /**
   * The output names it: `{{name}}` or `{{#if name}}`. A variable read only
   * for a member (`contact` in `contact.firstName`) isn't one a send supplies.
   */
  shown: boolean;
  readForMember: boolean;
};

/** A conditional whose branches are all text, already written as handlebars. */
export type TextBlockInfo = {
  readonly kind: "text";
  readonly text: string;
  /** Blocks nested in it, itself included. */
  readonly depth: number;
  /**
   * A branch is a number, or true or false. Written as text it no longer
   * behaves like one: `+` adds numbers, a style gives a number its `px`, and
   * an attribute may write true and false where a child shows nothing.
   */
  readonly hasNumber: boolean;
  readonly hasBoolean: boolean;
  /**
   * Every branch is a string, so `+` joins it. A branch that shows nothing
   * doesn't count: `null + 100` is a sum.
   */
  readonly isString: boolean;
  /** Undefined when a branch is: a default would apply then. */
  readonly mayBeUndefined: boolean;
};

/** A conditional with elements in a branch; only `lowerChildren` opens it. */
export type ElementBlockInfo = {
  readonly kind: "elements";
  /** The variable tested. */
  readonly test: string;
  readonly whenSet: unknown;
  readonly otherwise: unknown;
  readonly depth: number;
  /** As in `TextBlockInfo`. */
  readonly mayBeUndefined: boolean;
};

export type SymbolicInfo = VarInfo | TextBlockInfo | ElementBlockInfo;

const SYMBOLIC = new WeakMap<object, SymbolicInfo>();

/** The opaque value a template holds for `info`. */
export function symbolicValue(info: SymbolicInfo): object {
  const v = Object.freeze(nullObject());
  SYMBOLIC.set(v, info);
  return v;
}

/** What a symbolic value stands for; undefined for every other value. */
export function symbolicInfo(v: unknown): SymbolicInfo | undefined {
  return typeof v === "object" && v !== null ? SYMBOLIC.get(v) : undefined;
}

/**
 * Refuse a symbolic value at a site that reads, compares, converts or tests
 * what it is given. `what` names the site.
 */
export function refuseSymbolic(v: unknown, what: string): void {
  const s = symbolicInfo(v);
  if (s !== undefined) {
    throw new Unsupported(
      `${what} on a ${s.kind === "var" ? "variable" : "conditional value"} isn't supported`
    );
  }
}

/**
 * A value as a condition, wherever JavaScript tests one: a symbolic value is
 * an object, so it would always be true. Conditionals on a variable are
 * `conditional`'s (symbolic.ts).
 */
export function truthy(v: unknown): boolean {
  refuseSymbolic(v, "a condition outside `?:`, `&&`, `||` and `??`");
  return Boolean(v);
}

/** The variable's placeholder, as default mode's props Proxy writes it. */
export function varText(v: VarInfo): string {
  v.shown = true;
  return `{{${v.name}}}`;
}

export function nullObject(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>;
}

/**
 * A null-prototype object the interpreter built (not an array, element, the
 * props Proxy, a symbolic value, or an engine object such as a module binding).
 */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return (
    typeof v === "object" &&
    v !== null &&
    !Array.isArray(v) &&
    !ELEMENTS.has(v) &&
    !PROPS.has(v) &&
    !SYMBOLIC.has(v) &&
    Object.getPrototypeOf(v) === null
  );
}

export function isPrimitive(
  v: unknown
): v is string | number | boolean | null | undefined {
  return (
    v === null ||
    v === undefined ||
    typeof v === "string" ||
    typeof v === "number" ||
    typeof v === "boolean"
  );
}

function ownValue(o: object, key: string): unknown {
  const d = Object.getOwnPropertyDescriptor(o, key);
  return d && "value" in d ? d.value : undefined;
}

function isIndex(key: string, length: number): boolean {
  if (!/^(0|[1-9]\d{0,8})$/.test(key)) {
    return false;
  }
  return Number(key) < length;
}

/** `obj[key]` in the closed domain. */
export function readMember(obj: unknown, rawKey: unknown): unknown {
  if (typeof rawKey !== "string" && typeof rawKey !== "number") {
    throw new Unsupported("member key must be a string or a number");
  }
  const key = String(rawKey);
  assertKey(key, "member");
  if (typeof obj === "string") {
    if (key === "length") {
      return obj.length;
    }
    if (isIndex(key, obj.length)) {
      return obj.charAt(Number(key));
    }
    throw new Unsupported(`property .${key} of a string`);
  }
  if (Array.isArray(obj)) {
    if (key === "length") {
      return obj.length;
    }
    if (/^\d+$/.test(key)) {
      return isIndex(key, obj.length) ? ownValue(obj, key) : undefined;
    }
    throw new Unsupported(`property .${key} of an array`);
  }
  if (typeof obj === "object" && obj !== null) {
    const symbolic = symbolicInfo(obj);
    if (symbolic !== undefined) {
      if (symbolic.kind !== "var" || key === "length") {
        refuseSymbolic(obj, `\`.${key}\``);
        return;
      }
      if (symbolic.name.length + 1 + key.length > LIMITS.variableName) {
        throw new Unsupported(
          `a variable's name is longer than ${LIMITS.variableName} characters`
        );
      }
      symbolic.readForMember = true;
      return symbolicValue({
        kind: "var",
        name: `${symbolic.name}.${key}`,
        mayBeNumber: false,
        mayBeBoolean: false,
        isString: false,
        shown: false,
        readForMember: false,
      });
    }
    if (ELEMENTS.has(obj)) {
      throw new Unsupported(
        `property .${key} of a React element (elements are opaque)`
      );
    }
    if (PROPS.has(obj)) {
      return (obj as Record<string, unknown>)[key];
    }
    return ownValue(obj, key);
  }
  throw new Unsupported(`property .${key} of a ${typeof obj}`);
}

/** Own enumerable entries of a value the interpreter may spread or list. */
export function domainEntries(v: unknown, what: string): [string, unknown][] {
  if (v === null || v === undefined) {
    return [];
  }
  refuseSymbolic(v, what);
  if (typeof v !== "object") {
    throw new Unsupported(`${what} of a ${typeof v}`);
  }
  if (ELEMENTS.has(v)) {
    throw new Unsupported(`${what} of a React element (elements are opaque)`);
  }
  if (PROPS.has(v)) {
    // The Proxy has no own keys (like the esbuild reference's Proxy).
    return [];
  }
  const out: [string, unknown][] = [];
  for (const k of Object.keys(v)) {
    assertKey(k, "key");
    out.push([k, ownValue(v, k)]);
  }
  return out;
}

/** String conversion without looking anything up on a native object (`String(x)`, `${x}`, `+`, `join`). */
export function toStr(v: unknown, depth = 0): string {
  if (typeof v === "string") {
    return v;
  }
  if (isPrimitive(v)) {
    return String(v);
  }
  const symbolic = symbolicInfo(v);
  if (symbolic !== undefined) {
    if (symbolic.kind === "var") {
      return varText(symbolic);
    }
    refuseSymbolic(v, "a string conversion");
  }
  if (Array.isArray(v)) {
    if (depth > 32) {
      throw new Unsupported("array nested too deeply to convert to a string");
    }
    let s = "";
    for (let i = 0; i < v.length; i++) {
      const x = ownValue(v, String(i));
      if (i > 0) {
        s += ",";
      }
      s += x === null || x === undefined ? "" : toStr(x, depth + 1);
      capString(s);
    }
    return s;
  }
  if (typeof v === "object") {
    return "[object Object]";
  }
  throw new Unsupported(`a ${typeof v} can't be converted to a string`);
}

/** Numeric conversion of a primitive; objects are refused (no valueOf lookups). */
export function toNum(v: unknown): number {
  if (typeof v === "number") {
    return v;
  }
  if (isPrimitive(v)) {
    return Number(v);
  }
  refuseSymbolic(v, "arithmetic");
  throw new Unsupported("arithmetic on an object or function");
}

export function capString<T>(v: T): T {
  if (typeof v === "string" && v.length > LIMITS.stringLength) {
    throw new Unsupported(
      `string longer than ${LIMITS.stringLength} characters`
    );
  }
  return v;
}

/**
 * Caller-provided props (test data) converted into the domain: primitives,
 * arrays and null-prototype objects only, blocked keys dropped.
 */
export function toDomain(v: unknown, depth = 0): unknown {
  if (isPrimitive(v)) {
    return typeof v === "string" ? capString(v) : v;
  }
  if (depth > 32) {
    return;
  }
  if (Array.isArray(v)) {
    if (v.length > LIMITS.arrayLength) {
      throw new Unsupported(`props array longer than ${LIMITS.arrayLength}`);
    }
    return v.map((x) => toDomain(x, depth + 1));
  }
  if (typeof v === "object" && v !== null) {
    const o = nullObject();
    for (const k of Object.keys(v)) {
      if (!BLOCKED_KEYS.has(k)) {
        o[k] = toDomain(ownValue(v, k), depth + 1);
      }
    }
    return o;
  }
  return;
}

/**
 * A template value (the `testData` export) out of the domain as plain JSON
 * data: the inverse of `toDomain`. Primitives, arrays and records only;
 * functions, elements and the props Proxy are refused, `toJSON` is never
 * called, and the serialised size is charged and capped.
 */
export function toJson(
  v: unknown,
  meter: { charge(units: number): void }
): unknown {
  const budget = { left: LIMITS.testDataBytes };
  return toJsonAt(v, meter, budget, 0);
}

function spend(
  budget: { left: number },
  meter: { charge(units: number): void },
  n: number
): void {
  budget.left -= n;
  meter.charge(n);
  if (budget.left < 0) {
    throw new Unsupported(
      `testData larger than ${LIMITS.testDataBytes} characters`
    );
  }
}

function toJsonAt(
  v: unknown,
  meter: { charge(units: number): void },
  budget: { left: number },
  depth: number
): unknown {
  if (v === undefined) {
    return;
  }
  if (v === null || typeof v === "boolean") {
    spend(budget, meter, 5);
    return v;
  }
  if (typeof v === "number") {
    spend(budget, meter, 24);
    return Number.isFinite(v) ? v : null;
  }
  if (typeof v === "string") {
    spend(budget, meter, v.length + 2);
    return v;
  }
  if (depth > 32) {
    throw new Unsupported("testData nested too deeply");
  }
  if (typeof v !== "object") {
    throw new Unsupported(`testData holds a ${typeof v}`);
  }
  refuseSymbolic(v, "testData");
  if (ELEMENTS.has(v)) {
    throw new Unsupported("testData holds a React element");
  }
  if (PROPS.has(v)) {
    throw new Unsupported("testData holds the component's props");
  }
  if (Array.isArray(v)) {
    const out: unknown[] = [];
    for (let i = 0; i < v.length; i++) {
      spend(budget, meter, 1);
      const x = toJsonAt(ownValue(v, String(i)), meter, budget, depth + 1);
      out.push(x === undefined ? null : x);
    }
    return out;
  }
  if (!isRecord(v)) {
    throw new Unsupported("testData holds a value that is not plain data");
  }
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v)) {
    assertKey(k, "testData key");
    spend(budget, meter, k.length + 4);
    const x = toJsonAt(ownValue(v, k), meter, budget, depth + 1);
    if (x !== undefined) {
      out[k] = x;
    }
  }
  return out;
}
