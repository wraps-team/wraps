// setInline as text patches (ported from the rich-text spike's inline.mjs).
//
// Old and new runs are flattened into units (one per UTF-16 char or atom). The planner takes the common prefix and
// suffix, descends into the deepest mark element that holds the changed window, and rewrites only that window.
// The result is re-parsed and its runs compared with the requested runs; if they differ the whole children list
// is rewritten instead (a fallback), and if that differs too the op is refused.
import type * as t from "@babel/types";
import type { IElement } from "../parse";
import {
  type Analysis,
  analyzeBlock,
  type Container,
  cleanMark,
  elementAt,
  en,
  type InlineDoc,
  type InlineRun,
  type Item,
  indentAt,
  lineEnd,
  lineStart,
  markId,
  normalizeRuns,
  parseInlineOf,
  RANK,
  runsToUnits,
  st,
  type UMark,
  type Unit,
  unit,
  unitEq,
} from "./analyze";
import { InlineRefused } from "./errors";
import { checkNewMark, validateRuns } from "./validate";
import {
  blockSigOf,
  type ResolvedVocab,
  resolveVocab,
  type Vocab,
  type VocabEntry,
  vocabOf,
  vocabOpen,
} from "./vocab";

export type Patch = { start: number; end: number; text: string };

/** What the planner needs from the host (apply.ts), so this module doesn't import it. */
export type PlanEnv = {
  /** Parse `source` as the entry again (uncached, charged against the apply budget). */
  parseNext: (source: string) => InlineDoc;
  /** Patches adding `name` to the @react-email/components import, none when it is already there. */
  ensureImport: (doc: InlineDoc, name: string) => Patch[];
};

const WIDTH = 80;

export function applyPatches(
  source: string,
  patches: readonly Patch[]
): string {
  const sorted = [...patches].sort(
    (a, b) => b.start - a.start || b.end - a.end
  );
  for (let i = 1; i < sorted.length; i++) {
    if ((sorted[i] as Patch).end > (sorted[i - 1] as Patch).start) {
      throw new InlineRefused("overlapping patches");
    }
  }
  const parts: string[] = [];
  let cursor = 0;
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i] as Patch;
    parts.push(source.slice(cursor, p.start), p.text);
    cursor = p.end;
  }
  parts.push(source.slice(cursor));
  return parts.join("");
}

/** Map an old offset through patches (against the same source, non-overlapping). */
function mapThrough(patches: readonly Patch[], pos: number): number {
  let d = 0;
  for (const x of patches) {
    if (x.end <= pos) {
      d += x.text.length - (x.end - x.start);
    }
  }
  return pos + d;
}

// JSX text escaping. `{{var}}` handlebars tokens are emitted as {"{{var}}"} string expressions, because a bare
// {{x}} in JSX is an object expression.
const HB_SPLIT = /(\{\{[^{}]*\}\})/;
const JSX_UNSAFE = /[&<>{}]/g;
const JSX_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  "{": '{"{"}',
  "}": '{"}"}',
};
export function escapeJsxText(text: string): string {
  return text
    .split(HB_SPLIT)
    .map((part, i) =>
      i % 2 === 1
        ? `{${JSON.stringify(part)}}`
        : part.replace(JSX_UNSAFE, (c) => JSX_ESCAPES[c] as string)
    )
    .join("");
}

// ---- runs -> JSX -----------------------------------------------------------

type Leaf = { k: "text" | "br" | "var" | "hb" | "ref" | "code"; v: string };
type TreeNode = Leaf | { k: "el"; mark: UMark; kids: TreeNode[] };

/**
 * Group units into a tree of mark elements. A mark that spans more units goes outside; on a tie a mark that came
 * from the source (by its original depth) goes outside a new one; then link > span > bold > ... > code.
 */
function buildTree(
  units: Unit[],
  ctxKeys: Set<string>,
  depthOf: (key: string) => number | undefined
): TreeNode[] {
  const rel = units.map((u) => ({
    u,
    m: u.m.filter((m) => !(m.key && ctxKeys.has(m.key))),
  }));
  function build(lo: number, hi: number, active: Set<string>): TreeNode[] {
    const out: TreeNode[] = [];
    let i = lo;
    while (i < hi) {
      const cur = rel[i] as (typeof rel)[number];
      const rest = cur.m.filter((m) => !active.has(markId(m)));
      if (!rest.length) {
        const u = cur.u;
        if (u.t === "c") {
          let j = i;
          let s = "";
          while (
            j < hi &&
            (rel[j] as (typeof rel)[number]).u.t === "c" &&
            (rel[j] as (typeof rel)[number]).m.every((m) =>
              active.has(markId(m))
            )
          ) {
            s += (rel[j] as (typeof rel)[number]).u.v;
            j++;
          }
          out.push({ k: "text", v: s });
          i = j;
        } else {
          out.push({ k: u.t, v: u.v });
          i++;
        }
        continue;
      }
      const ext = (m: UMark) => {
        let j = i;
        while (
          j < hi &&
          (rel[j] as (typeof rel)[number]).m.some(
            (x) => markId(x) === markId(m)
          )
        ) {
          j++;
        }
        return j;
      };
      const scored = rest.map((m) => {
        const d = m.key ? depthOf(m.key) : undefined;
        return { m, end: ext(m), depth: d ?? 1e9 };
      });
      scored.sort(
        (a, b) =>
          b.end - a.end ||
          a.depth - b.depth ||
          (RANK[a.m.type] as number) - (RANK[b.m.type] as number)
      );
      const { m, end } = scored[0] as (typeof scored)[number];
      const next = new Set(active);
      next.add(markId(m));
      out.push({ k: "el", mark: m, kids: build(i, end, next) });
      i = end;
    }
    return out;
  }
  return build(0, rel.length, new Set());
}

const isAllSpaces = (v: string) => {
  for (let i = 0; i < v.length; i += 1) {
    if (v.charAt(i) !== " ") {
      return false;
    }
  }
  return v.length > 0;
};

const PLAIN_ATTR = /^[^"&\r\n\\]*$/;
/** A JSX attribute value for `v`: JSX strings take no backslash escapes and decode entities, so those go in `{"..."}`. */
const attrValue = (v: string) =>
  PLAIN_ATTR.test(v) ? `"${v}"` : `{${JSON.stringify(v)}}`;

/** The opening tag `o` with its href set to `href` (string), as text. */
function withHref(
  src: string,
  o: t.JSXOpeningElement,
  href: string,
  base: number
): string {
  const text = src.slice(o.start ?? 0, o.end ?? 0);
  const a = o.attributes.find(
    (x): x is t.JSXAttribute =>
      x.type === "JSXAttribute" &&
      x.name.type === "JSXIdentifier" &&
      x.name.name === "href"
  );
  const lit = attrValue(href);
  if (!a) {
    const at = en(o.name) - base;
    return `${text.slice(0, at)} href=${lit}${text.slice(at)}`;
  }
  if (!a.value) {
    return `${text.slice(0, en(a) - base)}=${lit}${text.slice(en(a) - base)}`;
  }
  return (
    text.slice(0, st(a.value) - base) + lit + text.slice(en(a.value) - base)
  );
}

type Emitter = {
  emit: (nodes: TreeNode[], stringOnlyCtx: string | null) => string;
  imports: Set<string>;
};

function makeEmitter(
  a: Analysis,
  getVocab: () => ResolvedVocab,
  hrefChanges: Map<string, string>
): Emitter {
  const doc = a.doc;
  const src = doc.file.source;
  const imports = new Set<string>();
  function open(mark: UMark): {
    open: string;
    close: string;
    info: { tag: string; stringOnly?: boolean } | null;
  } {
    const C = mark.key
      ? a.els.get(mark.key)
      : mark.copyOf
        ? a.els.get(mark.copyOf)
        : undefined;
    if (C) {
      const o = C.el.openingElement;
      let text = src.slice(st(o), en(o));
      const nh = mark.key
        ? hrefChanges.get(mark.key)
        : mark.type === "link" &&
            mark.href != null &&
            mark.href !== C.mark?.href
          ? mark.href
          : null;
      if (nh != null) {
        text = withHref(src, o, nh, st(o));
      }
      const close = C.el.closingElement as t.JSXClosingElement;
      return {
        open: text,
        close: src.slice(st(close), en(close)),
        info: C.info,
      };
    }
    const v = getVocab()[mark.type] as VocabEntry | undefined;
    if (!v) {
      throw new InlineRefused(`can't create a new ${mark.type} mark`);
    }
    const tagKey = doc.file.imports.get(v.tag)?.imported ?? v.tag;
    const href =
      mark.hrefExpr != null ? `{${mark.hrefExpr}}` : attrValue(mark.href ?? "");
    checkNewMark(v, tagKey, mark.type === "link" ? (mark.href ?? null) : null);
    if (v.needsImport) {
      imports.add(v.needsImport);
    }
    return { open: vocabOpen(v, mark, href), close: `</${v.tag}>`, info: v };
  }
  function emit(nodes: TreeNode[], stringOnlyCtx: string | null): string {
    let s = "";
    for (const n of nodes) {
      if (stringOnlyCtx && n.k !== "text") {
        throw new InlineRefused(`<${stringOnlyCtx}> only takes plain text`);
      }
      if (n.k === "el") {
        const tg = open(n.mark);
        if (
          tg.info?.stringOnly &&
          (n.kids.length !== 1 || (n.kids[0] as TreeNode).k !== "text")
        ) {
          throw new InlineRefused(`<${tg.info.tag}> only takes plain text`);
        }
        s += tg.open + emit(n.kids, null) + tg.close;
      } else if (n.k === "text") {
        s += escapeJsxText(n.v);
      } else if (n.k === "br") {
        s += "<br />";
      } else if (n.k === "var" || n.k === "hb") {
        s += `{${JSON.stringify(n.v)}}`;
      } else {
        s += `{${n.v}}`;
      }
    }
    return s;
  }
  return { emit, imports };
}

// Leading/trailing spaces next to a line break would be dropped by JSX: write them as {" "}.
function protectEdges(s: string, leftNL: boolean, rightNL: boolean): string {
  // Loops, not `/ +$/`: that regex rescans a long run of spaces from every position (quadratic).
  let a = 0;
  if (leftNL) {
    while (a < s.length && s.charAt(a) === " ") {
      a += 1;
    }
  }
  let b = s.length;
  if (rightNL) {
    while (b > a && s.charAt(b - 1) === " ") {
      b -= 1;
    }
  }
  const wrap = (x: string) => (x ? `{${JSON.stringify(x)}}` : "");
  return wrap(s.slice(0, a)) + s.slice(a, b) + wrap(s.slice(b));
}

// ---- locating the window in the source -------------------------------------

const hasKey = (u: Unit, key: string) => u.m.some((m) => m.key === key);

const textPos = (it: Item, i: number): number | null =>
  it.kind === "text" && it.map ? (it.map[i] as number) : null;

/** Where a unit boundary `u` sits in container E's source, for the start or end of a replaced range. */
function locate(
  E: Container,
  u: number,
  side: "start" | "end"
): { pos: number; u: number } {
  for (const it of E.items) {
    if (it.u0 < u && u < it.u1) {
      const p = textPos(it, u - it.u0);
      if (p !== null) {
        return { pos: p, u };
      }
      return side === "start"
        ? { pos: it.start, u: it.u0 }
        : { pos: it.end, u: it.u1 };
    }
  }
  const bearing = E.items.filter((it) => it.u1 > it.u0);
  const first = (it: Item) => textPos(it, 0) ?? it.start;
  const lastOf = (it: Item) =>
    it.kind === "text" && it.map ? (it.map.at(-1) as number) : it.end;
  if (side === "start") {
    const it = bearing.find((x) => x.u0 >= u);
    if (it) {
      return { pos: first(it), u };
    }
    const prev = bearing.at(-1);
    return { pos: prev ? lastOf(prev) : E.contentStart, u };
  }
  const it = [...bearing].reverse().find((x) => x.u1 <= u);
  if (it) {
    return { pos: lastOf(it), u };
  }
  const next = bearing[0];
  return { pos: next ? first(next) : E.contentStart, u };
}

function insertionPoint(
  E: Container,
  u: number
): { start: number; end: number; ws: number; we: number } {
  for (const it of E.items) {
    if (it.u0 < u && u < it.u1) {
      const p = textPos(it, u - it.u0);
      if (p !== null) {
        return { start: p, end: p, ws: u, we: u };
      }
      return { start: it.start, end: it.end, ws: it.u0, we: it.u1 };
    }
  }
  const bearing = E.items.filter((it) => it.u1 > it.u0);
  const prev = [...bearing].reverse().find((x) => x.u1 === u);
  const next = bearing.find((x) => x.u0 === u);
  let p: number;
  if (prev?.kind === "text" && prev.map) {
    p = prev.map.at(-1) as number;
  } else if (next?.kind === "text" && next.map) {
    p = next.map[0] as number;
  } else if (prev) {
    p = prev.end;
  } else if (next) {
    p = next.start;
  } else {
    p = E.contentStart;
  }
  return { start: p, end: p, ws: u, we: u };
}

/** A text item that holds unit index k, and whether that unit is a line-break separator in the raw source. */
function sepSpaceAt(
  E: Container,
  units: Unit[],
  k: number,
  src: string
): { a: number; b: number } | null {
  const u = units[k];
  if (k < 0 || !u || u.t !== "c" || u.v !== " ") {
    return null;
  }
  for (const it of E.items) {
    if (it.kind === "text" && it.map && it.u0 <= k && k < it.u1) {
      const a = it.map[k - it.u0] as number;
      const b = it.map[k - it.u0 + 1] as number;
      if (src.slice(a, b).includes("\n")) {
        return { a, b };
      }
    }
  }
  return null;
}

// ---- the plan ---------------------------------------------------------------

export type InlinePlan = {
  /** The entry after the edit. */
  next: InlineDoc;
  /** The block's start in `next`. */
  blockStart: number;
  /** Patches against the old source that touch outside the block's children (imports). */
  importPatches: Patch[];
  fallback: boolean;
  wrappedLines: number;
  noop: boolean;
};

export type PlanOptions = { vocab?: Vocab; forceFull?: boolean };

type Window = {
  patches: Patch[];
};

/** Keys: drop unknown ones or ones of another mark type; a changed href on a kept link becomes an attribute edit. */
function normalizeKeys(
  a: Analysis,
  V0: Unit[],
  hrefChanges: Map<string, string>
): Unit[] {
  let V = V0.map((u) => {
    if (!u.m.some((m) => m.key)) {
      return u;
    }
    const m = u.m.map((x): UMark => {
      if (!x.key) {
        return x;
      }
      const C = a.els.get(x.key);
      if (!C || C.mark?.type !== x.type) {
        return { ...x, key: undefined };
      }
      if (
        x.type === "link" &&
        (x.href !== C.mark.href || x.hrefExpr !== C.mark.hrefExpr)
      ) {
        const want = x.hrefExpr != null ? null : (x.href ?? "");
        if (want == null) {
          return { ...x, key: undefined };
        }
        const prev = hrefChanges.get(x.key);
        if (prev != null && prev !== want) {
          return { ...x, key: undefined };
        }
        hrefChanges.set(x.key, want);
        return { ...C.mark };
      }
      return x;
    });
    return unit(u.t, u.v, m.map(cleanMark));
  });
  // A key may own only one contiguous span; later spans of the same key become new marks copying its tag.
  const spanEnd = new Map<string, number>();
  V = V.map((u, i) => {
    const m = u.m.map((x): UMark => {
      if (!x.key) {
        return x;
      }
      const last = spanEnd.get(x.key);
      if (last != null && last !== i - 1) {
        return { ...x, key: undefined, copyOf: x.key };
      }
      spanEnd.set(x.key, i);
      return x;
    });
    return m.some((x, k) => x !== u.m[k])
      ? unit(
          u.t,
          u.v,
          m.map((x) => (x.copyOf ? { ...cleanMark(x), copyOf: x.copyOf } : x))
        )
      : u;
  });
  return V;
}

function fullRewrite(
  a: Analysis,
  V: Unit[],
  emitter: Emitter,
  depthOf: (key: string) => number | undefined
): Patch[] {
  const src = a.doc.file.source;
  const E = a.root;
  const tree = buildTree(V, new Set(), depthOf);
  let body = emitter.emit(tree, a.stringOnly ? a.tag : null);
  const inner = src.slice(E.contentStart, E.contentEnd);
  const ind = indentAt(src, st(E.el));
  if (inner.includes("\n")) {
    body = protectEdges(body, true, true);
    return [
      {
        start: E.contentStart,
        end: E.contentEnd,
        text: `\n${ind}  ${body}\n${ind}`,
      },
    ];
  }
  return [{ start: E.contentStart, end: E.contentEnd, text: body }];
}

const SPACE_OR_TAB = /[ \t]/;
const BLANK = /^[ \t]*$/;
const ANY_SPACE = /\s/;
const NOT_TEXT_END = /[>}\s]/;
const NOT_TEXT_START = /[<{\s]/;

/** The window patch (or a string-literal patch) for the changed units. */
function windowPatches(
  a: Analysis,
  U: Unit[],
  V: Unit[],
  p: number,
  q: number,
  emitter: Emitter,
  depthOf: (key: string) => number | undefined
): Window {
  const src = a.doc.file.source;
  let ws = p;
  let we = U.length - q;
  let ne = V.length - q;
  // descend into the deepest mark element that holds the window and whose mark every new unit keeps
  let E = a.root;
  for (;;) {
    let next: Container | null = null;
    for (const it of E.items) {
      if (it.kind !== "el" || !it.sub) {
        continue;
      }
      const C = it.sub;
      if (!(C.u0 <= ws && we <= C.u1)) {
        continue;
      }
      if (C.u1 - C.u0 - (we - ws) + (ne - ws) <= 0) {
        continue;
      }
      if (!V.slice(ws, ne).every((u) => hasKey(u, C.key))) {
        continue;
      }
      next = C;
      break;
    }
    if (!next) {
      break;
    }
    E = next;
  }
  let start: number;
  let end: number;
  if (ws === we) {
    ({ start, end, ws, we } = insertionPoint(E, ws));
  } else {
    const s = locate(E, ws, "start");
    const e = locate(E, we, "end");
    start = s.pos;
    ws = s.u;
    end = e.pos;
    we = e.u;
  }
  ne = V.length - (U.length - we);
  const ctxKeys = new Set(E.chain.map((m) => m.key as string));
  let strOnly: string | null = null;
  if (E.info?.stringOnly) {
    strOnly = E.info.tag;
  } else if (a.root === E && a.stringOnly) {
    strOnly = a.tag;
  }
  const body0 = emitter.emit(
    buildTree(V.slice(ws, ne), ctxKeys, depthOf),
    strOnly
  );
  // A space carried by a line break survives only between two pieces of text. When the window's edge is a tag
  // or an expression, write that space as {" "} so the line structure stays as it is.
  const sepL = sepSpaceAt(E, U, ws - 1, src);
  const sepR = sepSpaceAt(E, U, we, src);
  const L = !!sepL && start === sepL.b;
  const R = !!sepR && end === sepR.a;
  const fixEdges = (s0: string) => {
    let s = s0;
    const leftCh = s ? s[0] : src[end];
    const rightCh = s ? s.at(-1) : src[start - 1];
    if (L && (leftCh === "<" || leftCh === "{")) {
      s = `{" "}${s}`;
    }
    if (R && (rightCh === ">" || rightCh === "}")) {
      s = `${s}{" "}`;
    }
    return s;
  };
  // whole string literal replaced by plain text and variables: keep it a string literal
  const strItem = E.items.find(
    (it) => it.kind === "str" && it.start === start && it.end === end
  );
  const winUnits = V.slice(ws, ne);
  if (
    strItem?.lit &&
    winUnits.every(
      (u) =>
        u.t !== "br" &&
        u.t !== "ref" &&
        u.t !== "code" &&
        u.m.every((m) => ctxKeys.has(m.key as string))
    )
  ) {
    const str = winUnits.map((u) => u.v).join("");
    let lit: string;
    if (strItem.quote === "'") {
      lit = `'${JSON.stringify(str).slice(1, -1).replace(/'/g, "\\'").replace(/\\"/g, '"')}'`;
    } else if (strItem.quote === "`") {
      lit = `\`${str.replace(/[`\\$]/g, "\\$&")}\``;
    } else {
      lit = JSON.stringify(str);
    }
    return {
      patches: [{ start: strItem.lit[0], end: strItem.lit[1], text: lit }],
    };
  }
  const leftNL = BLANK.test(src.slice(lineStart(src, start), start));
  const rightNL =
    BLANK.test(src.slice(end, lineEnd(src, end))) &&
    lineEnd(src, end) < src.length;
  const body = fixEdges(protectEdges(body0, leftNL, rightNL));
  // A newline gap that sat between text and a tag (and so meant nothing) becomes a space once text meets text
  // across it. Close such a gap when the new runs have no space there.
  const gapL = (() => {
    let i = start;
    while (i > 0 && SPACE_OR_TAB.test(src[i - 1] as string)) {
      i--;
    }
    if (src[i - 1] !== "\n") {
      return null;
    }
    let j = i - 1;
    while (j > 0 && ANY_SPACE.test(src[j - 1] as string)) {
      j--;
    }
    return j;
  })();
  const gapR = (() => {
    let i = end;
    while (i < src.length && SPACE_OR_TAB.test(src[i] as string)) {
      i++;
    }
    if (src[i] !== "\n") {
      return null;
    }
    while (i < src.length && ANY_SPACE.test(src[i] as string)) {
      i++;
    }
    return i;
  })();
  const textEnd = (c: string | undefined) => !!c && !NOT_TEXT_END.test(c);
  const textStart = (c: string | undefined) => !!c && !NOT_TEXT_START.test(c);
  if (gapL != null && !L) {
    const first = body ? body[0] : gapR != null ? src[gapR] : src[end];
    if (textEnd(src[gapL - 1]) && textStart(first)) {
      start = gapL;
    }
  }
  if (gapR != null && !R) {
    const last = body ? body.at(-1) : src[start - 1];
    if (textEnd(last) && textStart(src[gapR])) {
      end = gapR;
    }
  }
  return { patches: [{ start, end, text: body }] };
}

// ---- wrapping lines the edit touched ----------------------------------------

type WrapCand = { at: number; del: number; text: string; eol: number };

function wrapTouched(
  next: InlineDoc,
  patches: Patch[],
  blockStart: number,
  env: PlanEnv
): InlineDoc | null {
  const src = next.file.source;
  const blk = elementAt(next, blockStart);
  if (!blk) {
    return null;
  }
  const sorted = [...patches].sort((x, y) => x.start - y.start);
  const ranges = sorted.map((x): [number, number] => {
    const s = mapThrough(sorted, x.start);
    return [s, s + x.text.length];
  });
  // JSXText ranges and {" "} containers inside the block
  const texts: [number, number][] = [];
  const spaces = new Set<number>();
  const joints = new Set<number>();
  const walkJsx = (el: t.JSXElement) => {
    const kids = el.children;
    // a tag or expression touching non-space text or another tag: a newline there means nothing to JSX
    for (let k = 1; k < kids.length; k++) {
      const x = kids[k - 1] as t.Node;
      const b = kids[k] as t.Node;
      if (en(x) !== st(b) || (x.type === "JSXText" && b.type === "JSXText")) {
        continue;
      }
      if (
        ANY_SPACE.test(src[st(b) - 1] as string) ||
        ANY_SPACE.test(src[st(b)] as string)
      ) {
        continue;
      }
      joints.add(st(b));
    }
    for (const ch of kids) {
      if (ch.type === "JSXText") {
        texts.push([st(ch), en(ch)]);
      } else if (ch.type === "JSXElement") {
        walkJsx(ch);
      } else if (
        ch.type === "JSXExpressionContainer" &&
        ch.expression.type === "StringLiteral" &&
        isAllSpaces(ch.expression.value)
      ) {
        spaces.add(en(ch));
      }
    }
  };
  walkJsx(blk.ast as t.JSXElement);
  // texts are in source order and don't overlap: a binary search, not a scan per character
  const textAt = (i: number) => {
    let lo = 0;
    let hi = texts.length - 1;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const [s, e] = texts[mid] as [number, number];
      if (i < s) {
        hi = mid - 1;
      } else if (i >= e) {
        lo = mid + 1;
      } else {
        return texts[mid];
      }
    }
    return;
  };
  const lines = new Set<number>();
  for (const [s, e] of ranges) {
    for (
      let i = lineStart(src, s);
      i <= e && i < src.length;
      i = lineEnd(src, i) + 1
    ) {
      lines.add(i);
    }
  }
  const wp: Patch[] = [];
  const SP = `{" "}`;
  for (const ls of [...lines].sort((x, y) => x - y)) {
    const le = lineEnd(src, ls);
    if (le - ls <= WIDTH) {
      continue;
    }
    const ind = indentAt(src, ls);
    // break points: a space between two words of JSX text (becomes a newline); a space between text and a tag or
    // expression (becomes {" "} + newline, as prettier writes it); the end of a {" "} (newline after it)
    const cands: WrapCand[] = [];
    for (let i = ls + ind.length; i < le; i++) {
      const tx = textAt(i);
      if (src[i] === " " && tx) {
        const [ts, te] = tx;
        const prev = src[i - 1] as string;
        const nxt = src[i + 1] as string;
        if (ts < i && i + 1 < te && /\S/.test(prev) && /\S/.test(nxt)) {
          cands.push({ at: i, del: 1, text: `\n${ind}`, eol: 0 });
        } else if (
          i === te - 1 &&
          /[<{]/.test(nxt) &&
          /\S/.test(prev) &&
          ts < i
        ) {
          cands.push({ at: i, del: 1, text: `${SP}\n${ind}`, eol: SP.length });
        } else if (
          i === ts &&
          /[>}]/.test(prev) &&
          /\S/.test(nxt) &&
          i + 1 < te
        ) {
          cands.push({ at: i, del: 1, text: `${SP}\n${ind}`, eol: SP.length });
        }
      } else if (
        (spaces.has(i) || joints.has(i)) &&
        /\S/.test(src[i] as string)
      ) {
        cands.push({ at: i, del: 0, text: `\n${ind}`, eol: 0 });
      }
    }
    // greedy fill: break at the last point that keeps the line within WIDTH
    let from = ls;
    let base = 0;
    let best: WrapCand | null = null;
    for (let k = 0; k < cands.length; k++) {
      const c = cands[k] as WrapCand;
      const col = base + (c.at - from) + c.eol;
      if (col <= WIDTH) {
        best = c;
        continue;
      }
      if (!best && c.at - from > 0) {
        best = c; // nothing fits: break at the earliest point, to shorten the overflow
      }
      if (best) {
        wp.push({ start: best.at, end: best.at + best.del, text: best.text });
        from = best.at + best.del;
        base = ind.length;
        if (best !== c) {
          k--;
        }
        best = null;
      }
    }
    if (best && base + (le - from) > WIDTH) {
      wp.push({ start: best.at, end: best.at + best.del, text: best.text });
    }
  }
  if (!wp.length) {
    return null;
  }
  return env.parseNext(applyPatches(src, wp));
}

// ---- setInline -------------------------------------------------------------

/**
 * Plan `runs` for `block`. Throws InlineRefused when the block can't be edited as rich text, a run isn't allowed
 * (validate.ts), or the rewritten JSX doesn't read back as the requested runs.
 */
export function planInline(
  doc: InlineDoc,
  block: IElement,
  runs: readonly InlineRun[],
  env: PlanEnv,
  { vocab, forceFull = false }: PlanOptions = {}
): InlinePlan {
  const a = analyzeBlock(doc, block);
  if (a.reason) {
    throw new InlineRefused(`block can't be edited as rich text: ${a.reason}`);
  }
  if (!a.root.el.closingElement) {
    throw new InlineRefused(
      "block can't be edited as rich text: it is self-closing"
    );
  }
  validateRuns(a, runs);
  const src = doc.file.source;
  const U = a.units;
  let V: Unit[];
  try {
    V = runsToUnits(runs);
  } catch (err) {
    throw new InlineRefused(err instanceof Error ? err.message : String(err));
  }
  if (a.plain && V.some((u) => u.m.length || u.t === "br")) {
    throw new InlineRefused(`<${a.tag}> text must be plain`);
  }
  const hrefChanges = new Map<string, string>();
  V = normalizeKeys(a, V, hrefChanges);

  // Only a mark with no kept element needs the template's vocabulary, and building it walks every text block.
  let resolved: ResolvedVocab | null = null;
  const getVocab = () => {
    resolved ??= resolveVocab(
      vocab ?? vocabOf(doc),
      blockSigOf(doc, a.root.el)
    );
    return resolved;
  };
  const emitter = makeEmitter(a, getVocab, hrefChanges);
  const depthOf = (key: string) => a.els.get(key)?.depth;

  let p = 0;
  while (p < U.length && p < V.length && unitEq(U[p] as Unit, V[p] as Unit)) {
    p++;
  }
  let q = 0;
  while (
    q < U.length - p &&
    q < V.length - p &&
    unitEq(U.at(-1 - q) as Unit, V.at(-1 - q) as Unit)
  ) {
    q++;
  }

  let patches: Patch[];
  let fallback = false;
  if (forceFull) {
    patches = fullRewrite(a, V, emitter, depthOf);
    fallback = true;
  } else if (p === U.length && p === V.length) {
    patches = [];
  } else {
    patches = windowPatches(a, U, V, p, q, emitter, depthOf).patches;
  }

  // href edits on kept links whose opening tag is outside the rewritten window
  const addHrefPatches = (ps: Patch[]): Patch[] => {
    const out = [...ps];
    for (const [key, href] of hrefChanges) {
      const o = (a.els.get(key) as Container).el.openingElement;
      if (ps.some((x) => x.start <= st(o) && en(o) <= x.end)) {
        continue;
      }
      out.push({
        start: st(o),
        end: en(o),
        text: withHref(src, o, href, st(o)),
      });
    }
    return out;
  };
  const blockStart = st(a.root.el);
  const attempt = (ps: Patch[]) => {
    const importPatches = [...emitter.imports].flatMap((name) =>
      env.ensureImport(doc, name)
    );
    const all = [...addHrefPatches(ps), ...importPatches];
    if (!all.length) {
      return { next: doc, all, importPatches, start: blockStart };
    }
    const next = env.parseNext(applyPatches(src, all));
    return { next, all, importPatches, start: mapThrough(all, blockStart) };
  };
  const want = JSON.stringify(normalizeRuns(runs));
  const ok = (next: InlineDoc, start: number) => {
    const el = elementAt(next, start);
    if (!el) {
      return false;
    }
    const got = parseInlineOf(next, el);
    return got.ok && JSON.stringify(normalizeRuns(got.runs)) === want;
  };
  let res = attempt(patches);
  if (res.all.length && !ok(res.next, res.start) && !forceFull) {
    fallback = true;
    emitter.imports.clear();
    res = attempt(fullRewrite(a, V, emitter, depthOf));
    if (!ok(res.next, res.start)) {
      throw new InlineRefused(
        "the rewritten JSX does not round-trip to the requested runs"
      );
    }
  } else if (forceFull && !ok(res.next, res.start)) {
    throw new InlineRefused("a full rewrite does not round-trip");
  }
  // break long lines the edit touched, only at spaces inside JSX text (never next to a tag)
  let wrappedLines = 0;
  let next = res.next;
  if (res.all.length) {
    const wrapped = wrapTouched(res.next, res.all, res.start, env);
    if (wrapped && ok(wrapped, res.start)) {
      wrappedLines = 1;
      next = wrapped;
    }
  }
  return {
    next,
    blockStart: res.start,
    importPatches: res.importPatches,
    fallback,
    wrappedLines,
    noop: res.all.length === 0,
  };
}
