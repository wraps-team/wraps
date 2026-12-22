// biome-ignore-all lint/style/useForOf: template arrays are walked by index, so no Array.prototype iterator is looked up on them.
// The only methods and global functions a template can call. Each one is our
// own code over the closed domain (values.ts): arguments must be primitives
// (or an interpreter function where a callback is expected), results are
// capped, work is charged to the step budget, and nothing is looked up on a
// native receiver at call time. The few String/Number intrinsics used are
// captured when this module loads, so later prototype changes anywhere in the
// process can't redirect them.

import {
  capString,
  domainEntries,
  type InterpFn,
  isInterp,
  isPrimitive,
  LIMITS,
  refuseSymbolic,
  toNum,
  toStr,
  truthy,
  Unsupported,
} from "./values";

/** What a native needs from the runtime: work accounting. */
export type Meter = { charge(units: number): void };

type Native = (m: Meter, recv: never, args: unknown[]) => unknown;
type Static = (m: Meter, args: unknown[]) => unknown;

const reflectApply = Reflect.apply;
const S = {
  at: String.prototype.at,
  charAt: String.prototype.charAt,
  endsWith: String.prototype.endsWith,
  includes: String.prototype.includes,
  indexOf: String.prototype.indexOf,
  padEnd: String.prototype.padEnd,
  padStart: String.prototype.padStart,
  slice: String.prototype.slice,
  startsWith: String.prototype.startsWith,
  toLowerCase: String.prototype.toLowerCase,
  toUpperCase: String.prototype.toUpperCase,
  trim: String.prototype.trim,
};
const N = {
  toFixed: Number.prototype.toFixed,
  toString: Number.prototype.toString,
};
const M = {
  abs: Math.abs,
  ceil: Math.ceil,
  floor: Math.floor,
  max: Math.max,
  min: Math.min,
  round: Math.round,
};

function prims(args: unknown[], method: string): void {
  for (let i = 0; i < args.length; i++) {
    if (!isPrimitive(args[i])) {
      throw new Unsupported(
        `.${method}() accepts only strings, numbers and booleans`
      );
    }
  }
}

function callback(fn: unknown, method: string): InterpFn {
  if (!isInterp(fn)) {
    throw new Unsupported(`.${method}() needs a template function`);
  }
  return fn;
}

/** Collects an array result, refusing it past `LIMITS.arrayLength`. */
class Out {
  readonly items: unknown[] = [];
  private readonly m: Meter;
  constructor(m: Meter) {
    this.m = m;
  }
  /** Charge a value looked at without being kept (nested arrays in flat). */
  visit(): void {
    this.m.charge(1);
  }
  push(v: unknown): void {
    if (this.items.length >= LIMITS.arrayLength) {
      throw new Unsupported(`array longer than ${LIMITS.arrayLength} elements`);
    }
    this.items[this.items.length] = v;
    this.m.charge(1);
  }
}

function str(m: Meter, s: string): string {
  capString(s);
  m.charge(s.length);
  return s;
}

/** JS relative index (slice, at): negative counts from the end. */
function relIndex(v: unknown, length: number, fallback: number): number {
  if (v === undefined) {
    return fallback;
  }
  const n = Math.trunc(toNum(v)) || 0;
  if (n < 0) {
    return Math.max(length + n, 0);
  }
  return Math.min(n, length);
}

function scan(m: Meter, s: string, method: string, args: unknown[]): unknown {
  prims(args, method);
  m.charge(s.length);
  return reflectApply(S[method as keyof typeof S], s, args);
}

function pad(
  m: Meter,
  s: string,
  method: "padStart" | "padEnd",
  args: unknown[]
): string {
  prims(args, method);
  const length = toNum(args[0]);
  if (length > LIMITS.stringLength) {
    throw new Unsupported(`${method} longer than ${LIMITS.stringLength}`);
  }
  return str(m, reflectApply(S[method], s, args) as string);
}

function split(m: Meter, s: string, args: unknown[]): unknown[] {
  prims(args, "split");
  const [sep, limitArg] = args;
  const limit =
    limitArg === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(0, Math.trunc(toNum(limitArg)) || 0);
  const out = new Out(m);
  m.charge(s.length);
  if (limit === 0) {
    return out.items;
  }
  if (sep === undefined) {
    out.push(s);
    return out.items;
  }
  const sp = toStr(sep);
  if (sp === "") {
    for (let i = 0; i < s.length && out.items.length < limit; i++) {
      out.push(s.charAt(i));
    }
    return out.items;
  }
  let from = 0;
  while (out.items.length < limit) {
    const at = reflectApply(S.indexOf, s, [sp, from]) as number;
    if (at === -1) {
      out.push(reflectApply(S.slice, s, [from]));
      break;
    }
    out.push(reflectApply(S.slice, s, [from, at]));
    from = at + sp.length;
  }
  return out.items;
}

function replace(m: Meter, s: string, args: unknown[]): string {
  const [pattern, replacement] = args;
  if (typeof pattern !== "string" || typeof replacement !== "string") {
    throw new Unsupported(
      ".replace() needs a string pattern and a string replacement"
    );
  }
  if (replacement.includes("$")) {
    throw new Unsupported(".replace() replacements can't contain $ patterns");
  }
  m.charge(s.length);
  const at = reflectApply(S.indexOf, s, [pattern]) as number;
  if (at === -1) {
    return s;
  }
  return str(
    m,
    reflectApply(S.slice, s, [0, at]) +
      replacement +
      reflectApply(S.slice, s, [at + pattern.length])
  );
}

const STRING_METHODS = new Map<
  string,
  (m: Meter, s: string, args: unknown[]) => unknown
>([
  ["at", (m, s, a) => scan(m, s, "at", a)],
  ["charAt", (m, s, a) => scan(m, s, "charAt", a)],
  ["endsWith", (m, s, a) => scan(m, s, "endsWith", a)],
  ["includes", (m, s, a) => scan(m, s, "includes", a)],
  ["indexOf", (m, s, a) => scan(m, s, "indexOf", a)],
  ["startsWith", (m, s, a) => scan(m, s, "startsWith", a)],
  [
    "slice",
    (m, s, a) => {
      prims(a, "slice");
      return str(m, reflectApply(S.slice, s, a) as string);
    },
  ],
  [
    "toLowerCase",
    (m, s) => str(m, reflectApply(S.toLowerCase, s, []) as string),
  ],
  [
    "toUpperCase",
    (m, s) => str(m, reflectApply(S.toUpperCase, s, []) as string),
  ],
  ["trim", (m, s) => str(m, reflectApply(S.trim, s, []) as string)],
  ["toString", (_m, s) => s],
  ["padStart", (m, s, a) => pad(m, s, "padStart", a)],
  ["padEnd", (m, s, a) => pad(m, s, "padEnd", a)],
  ["split", split],
  ["replace", replace],
]);

const NUMBER_METHODS = new Map<
  string,
  (m: Meter, n: number, args: unknown[]) => unknown
>([
  [
    "toFixed",
    (_m, n, a) => {
      prims(a, "toFixed");
      return reflectApply(N.toFixed, n, a);
    },
  ],
  [
    "toString",
    (_m, n, a) => {
      prims(a, "toString");
      return reflectApply(N.toString, n, a);
    },
  ],
]);

// Template arrays are walked with index loops only: no iterator or
// Array.prototype method is looked up on them.
function each(a: unknown[], fn: (x: unknown, i: number) => void): void {
  for (let i = 0; i < a.length; i++) {
    fn(a[i], i);
  }
}

function flatten(out: Out, v: unknown, depth: number): void {
  out.visit();
  if (Array.isArray(v) && depth > 0) {
    each(v, (x) => flatten(out, x, depth - 1));
  } else {
    out.push(v);
  }
}

const ARRAY_METHODS = new Map<
  string,
  (m: Meter, a: unknown[], args: unknown[]) => unknown
>([
  [
    "map",
    (m, a, [fn]) => {
      const f = callback(fn, "map");
      const out = new Out(m);
      each(a, (x, i) => out.push(f(x, i, a)));
      return out.items;
    },
  ],
  [
    "filter",
    (m, a, [fn]) => {
      const f = callback(fn, "filter");
      const out = new Out(m);
      each(a, (x, i) => {
        if (truthy(f(x, i, a))) {
          out.push(x);
        }
      });
      return out.items;
    },
  ],
  [
    "flatMap",
    (m, a, [fn]) => {
      const f = callback(fn, "flatMap");
      const out = new Out(m);
      each(a, (x, i) => flatten(out, f(x, i, a), 1));
      return out.items;
    },
  ],
  [
    "some",
    (_m, a, [fn]) => {
      const f = callback(fn, "some");
      for (let i = 0; i < a.length; i++) {
        if (truthy(f(a[i], i, a))) {
          return true;
        }
      }
      return false;
    },
  ],
  [
    "every",
    (_m, a, [fn]) => {
      const f = callback(fn, "every");
      for (let i = 0; i < a.length; i++) {
        if (!truthy(f(a[i], i, a))) {
          return false;
        }
      }
      return true;
    },
  ],
  [
    "find",
    (_m, a, [fn]) => {
      const f = callback(fn, "find");
      for (let i = 0; i < a.length; i++) {
        if (truthy(f(a[i], i, a))) {
          return a[i];
        }
      }
      return;
    },
  ],
  [
    "reduce",
    (_m, a, args) => {
      const f = callback(args[0], "reduce");
      let i = 0;
      let acc: unknown;
      if (args.length > 1) {
        acc = args[1];
      } else {
        if (a.length === 0) {
          throw new Unsupported(
            ".reduce() of an empty array with no initial value"
          );
        }
        acc = a[0];
        i = 1;
      }
      for (; i < a.length; i++) {
        acc = f(acc, a[i], i, a);
      }
      return acc;
    },
  ],
  [
    "join",
    (m, a, args) => {
      prims(args, "join");
      const sep = args[0] === undefined ? "," : toStr(args[0]);
      let s = "";
      for (let i = 0; i < a.length; i++) {
        const x = a[i];
        s +=
          (i > 0 ? sep : "") + (x === null || x === undefined ? "" : toStr(x));
        capString(s);
      }
      return str(m, s);
    },
  ],
  [
    "slice",
    (m, a, args) => {
      prims(args, "slice");
      const start = relIndex(args[0], a.length, 0);
      const end = relIndex(args[1], a.length, a.length);
      const out = new Out(m);
      for (let i = start; i < end; i++) {
        out.push(a[i]);
      }
      return out.items;
    },
  ],
  [
    "concat",
    (m, a, args) => {
      const out = new Out(m);
      each(a, (x) => out.push(x));
      each(args, (arg) => flatten(out, arg, 1));
      return out.items;
    },
  ],
  [
    "includes",
    (m, a, [v]) => {
      m.charge(a.length);
      for (let i = 0; i < a.length; i++) {
        const x = a[i];
        refuseSymbolic(x, "`.includes()`");
        if (x === v || (Number.isNaN(x) && Number.isNaN(v))) {
          return true;
        }
      }
      return false;
    },
  ],
  [
    "indexOf",
    (m, a, [v]) => {
      m.charge(a.length);
      for (let i = 0; i < a.length; i++) {
        refuseSymbolic(a[i], "`.indexOf()`");
        if (a[i] === v) {
          return i;
        }
      }
      return -1;
    },
  ],
  [
    "at",
    (_m, a, args) => {
      prims(args, "at");
      const n = Math.trunc(toNum(args[0])) || 0;
      const i = n < 0 ? a.length + n : n;
      return i >= 0 && i < a.length ? a[i] : undefined;
    },
  ],
  [
    "flat",
    (m, a, args) => {
      prims(args, "flat");
      const depth = args[0] === undefined ? 1 : Math.trunc(toNum(args[0])) || 0;
      const out = new Out(m);
      each(a, (x) => flatten(out, x, Math.min(depth, 32)));
      return out.items;
    },
  ],
  [
    "reverse",
    (m, a) => {
      m.charge(a.length);
      for (let i = 0, j = a.length - 1; i < j; i++, j--) {
        const x = a[i];
        a[i] = a[j];
        a[j] = x;
      }
      return a;
    },
  ],
]);

/** A method call on a string, number or array receiver, or null when there is no such method. */
export function nativeMethod(
  recv: unknown,
  name: string
): ((m: Meter, args: unknown[]) => unknown) | null {
  let fn: Native | undefined;
  if (typeof recv === "string") {
    fn = STRING_METHODS.get(name) as Native | undefined;
  } else if (typeof recv === "number") {
    fn = NUMBER_METHODS.get(name) as Native | undefined;
  } else if (Array.isArray(recv)) {
    fn = ARRAY_METHODS.get(name) as Native | undefined;
  }
  if (!fn) {
    return null;
  }
  const f = fn;
  return (m, args) => {
    each(args, (arg) => refuseSymbolic(arg, `an argument of \`.${name}()\``));
    return f(m, recv as never, args);
  };
}

function numbers(args: unknown[], name: string): number[] {
  each(args, (arg) => refuseSymbolic(arg, `${name}()`));
  prims(args, name);
  const out: number[] = [];
  each(args, (a) => {
    out[out.length] = toNum(a);
  });
  return out;
}

/** `String(x)`, `Number(x)`, `Boolean(x)`. */
export const GLOBAL_CALLS = new Map<string, Static>([
  ["String", (m, [v]) => str(m, v === undefined ? "" : toStr(v))],
  ["Number", (_m, [v]) => (v === undefined ? 0 : toNum(v))],
  ["Boolean", (_m, [v]) => truthy(v)],
]);

function list(
  m: Meter,
  v: unknown,
  pick: (e: [string, unknown]) => unknown
): unknown[] {
  const out = new Out(m);
  for (const e of domainEntries(v, "Object.keys/values/entries")) {
    out.push(pick(e));
  }
  return out.items;
}

/** `Math.*`, `Object.*`, `Array.*`. */
export const GLOBAL_NS = new Map<string, Map<string, Static>>([
  [
    "Math",
    new Map<string, Static>([
      [
        "max",
        (_m, a) => reflectApply(M.max, undefined, numbers(a, "Math.max")),
      ],
      [
        "min",
        (_m, a) => reflectApply(M.min, undefined, numbers(a, "Math.min")),
      ],
      ["round", (_m, a) => M.round(numbers(a, "Math.round")[0] as number)],
      ["floor", (_m, a) => M.floor(numbers(a, "Math.floor")[0] as number)],
      ["ceil", (_m, a) => M.ceil(numbers(a, "Math.ceil")[0] as number)],
      ["abs", (_m, a) => M.abs(numbers(a, "Math.abs")[0] as number)],
    ]),
  ],
  [
    "Object",
    new Map<string, Static>([
      ["keys", (m, [v]) => list(m, v, ([k]) => k)],
      ["values", (m, [v]) => list(m, v, ([, x]) => x)],
      ["entries", (m, [v]) => list(m, v, (e) => [e[0], e[1]])],
    ]),
  ],
  [
    "Array",
    new Map<string, Static>([
      [
        "isArray",
        (_m, [v]) => {
          refuseSymbolic(v, "Array.isArray()");
          return Array.isArray(v);
        },
      ],
    ]),
  ],
]);
