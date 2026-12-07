// Rich text inside a text block: JSX children <-> runs (ported from the rich-text spike's inline.mjs).
//
// A run is { type: "text", text, marks } or an atom { type: "br" | "var" | "hb" | "ref" | "code", src?, marks }.
// A mark is { type: "bold"|"italic"|"underline"|"strike"|"code"|"link"|"span", key?, href?, hrefExpr? }.
// `key` is `e<offset>` of the JSX element the mark came from, counted from the end of the block's opening tag. Marks that keep their key keep that element's exact
// opening tag; marks without a key are new and are written with the JSX this template already uses for that mark.
import type * as t from "@babel/types";
import {
  classifyValue,
  cleanJSXText,
  type EntryTree,
  type IElement,
  type INode,
  unwrap,
} from "../parse";
import { InlineRefused } from "./errors";

export const MARK_TYPES = [
  "link",
  "span",
  "bold",
  "italic",
  "underline",
  "strike",
  "code",
] as const;
export type MarkType = (typeof MARK_TYPES)[number];
export const ATOM_TYPES = ["br", "var", "hb", "ref", "code"] as const;
export type AtomType = (typeof ATOM_TYPES)[number];

export type InlineMark = {
  type: MarkType;
  key?: string;
  href?: string;
  hrefExpr?: string;
};
export type InlineRun =
  | { type: "text"; text: string; marks: InlineMark[] }
  | { type: AtomType; src?: string; marks: InlineMark[] };

/** A mark while the planner works: a new mark may copy the opening tag of a kept one. */
export type UMark = InlineMark & { copyOf?: string };
/** One unit per UTF-16 character ("c") or per atom. */
export type Unit = { t: "c" | AtomType; v: string; m: UMark[]; mk: string };

export type InlineDoc = EntryTree;

export const RANK: Record<string, number> = Object.fromEntries(
  MARK_TYPES.map((m, i) => [m, i])
);
const HTML_MARKS: Record<string, MarkType> = {
  strong: "bold",
  b: "bold",
  em: "italic",
  i: "italic",
  u: "underline",
  s: "strike",
  del: "strike",
  strike: "strike",
  code: "code",
  a: "link",
  span: "span",
};
const RE_MARKS: Record<string, MarkType> = { Link: "link", CodeInline: "code" };
/**
 * Library components that are inline marks. The engine has no component
 * metadata yet, so this is the place to extend: the two site-kit components.
 */
export const LIB_MARKS: Record<string, MarkType> = { A: "link", Code: "code" };
/**
 * Library components typed `children: string` (site-kit's `A`, `Code` and the two buttons): nothing may nest
 * inside them. The engine reads only the entry's source, not the library files' prop types, so this is a list
 * to extend, not derived.
 */
export const STRING_ONLY: ReadonlySet<string> = new Set([
  "A",
  "Code",
  "PrimaryButton",
  "SecondaryButton",
]);
/** Blocks whose text must stay plain (no marks, no line breaks). */
const PLAIN_BLOCKS: ReadonlySet<string> = new Set([
  "Preview",
  "title",
  "option",
  "textarea",
]);

// ---- small helpers ---------------------------------------------------------

export const st = (n: t.Node): number => n.start ?? 0;
export const en = (n: t.Node): number => n.end ?? 0;

export function tagName(n: t.Node): string {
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

export const lineStart = (s: string, i: number) =>
  s.lastIndexOf("\n", i - 1) + 1;
export const lineEnd = (s: string, i: number) => {
  const k = s.indexOf("\n", i);
  return k === -1 ? s.length : k;
};
export const indentAt = (s: string, i: number) =>
  /^[ \t]*/.exec(s.slice(lineStart(s, i)))?.[0] ?? "";

// Handlebars tokens inside a string: a whole inline {{#if}}..{{/if}} block is one atom; {{name}} is a variable;
// any other {{...}} (a split {{#if x}}, {{else}}, {{/if}}) is an atom too.
// Scanned with indexOf, never a lazy regex: a lazy `[\s\S]*?` to `{{/if}}` rescans the rest of the string for
// every `{{#if x}}` that has no close (quadratic). Once no `{{/if}}` follows, no later `{{#if` can find one either.
const VAR_RE = /^\{\{\s*([\w.]+)\s*\}\}$/;
const ELSE_OR_CLOSE = /^\{\{\s*(else|\/)/;
const IF_CLOSE = "{{/if}}";
const WORD = /[\w.]/;
const SPACE = /\s/;
export const isVarSrc = (s: string) => VAR_RE.test(s);

/** The end of `{{#if NAME}}` at `i` (`\{\{#if\s+[\w.]+\s*\}\}`), or -1. A single left-to-right pass. */
function ifHeaderEnd(s: string, i: number): number {
  if (!s.startsWith("{{#if", i)) {
    return -1;
  }
  let j = i + 5;
  const ws = j;
  while (j < s.length && SPACE.test(s.charAt(j))) {
    j += 1;
  }
  if (j === ws) {
    return -1;
  }
  const name = j;
  while (j < s.length && WORD.test(s.charAt(j))) {
    j += 1;
  }
  if (j === name) {
    return -1;
  }
  while (j < s.length && SPACE.test(s.charAt(j))) {
    j += 1;
  }
  return s.startsWith("}}", j) ? j + 2 : -1;
}

/** The end of `{{[^{}]*}}` at `i`, or -1. Stops at the first brace, so scans never overlap. */
function plainTagEnd(s: string, i: number): number {
  let j = i + 2;
  while (j < s.length && s.charAt(j) !== "{" && s.charAt(j) !== "}") {
    j += 1;
  }
  return s.startsWith("}}", j) ? j + 2 : -1;
}

type Token = { t: "text" | "var" | "hb"; v: string };
export function tokenizeString(s: string): Token[] {
  const out: Token[] = [];
  let last = 0;
  let pos = 0;
  let closeAfter = true; // false once no `{{/if}}` is left in the rest of the string
  while (true) {
    const at = s.indexOf("{{", pos);
    if (at === -1) {
      break;
    }
    let end = -1;
    if (closeAfter) {
      const h = ifHeaderEnd(s, at);
      if (h !== -1) {
        const c = s.indexOf(IF_CLOSE, h);
        if (c === -1) {
          closeAfter = false;
        } else {
          end = c + IF_CLOSE.length;
        }
      }
    }
    if (end === -1) {
      end = plainTagEnd(s, at);
    }
    if (end === -1) {
      pos = at + 1;
      continue;
    }
    if (at > last) {
      out.push({ t: "text", v: s.slice(last, at) });
    }
    const v = s.slice(at, end);
    out.push({
      t: VAR_RE.test(v) && !ELSE_OR_CLOSE.test(v) ? "var" : "hb",
      v,
    });
    last = end;
    pos = end;
  }
  if (last < s.length) {
    out.push({ t: "text", v: s.slice(last) });
  }
  return out;
}

// Entities Babel decodes in JSX text. Unknown ones make the text item unsplittable (it is then rewritten whole).
const ENT: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ensp: " ",
  emsp: " ",
  thinsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  middot: "·",
  bull: "•",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
  rarr: "→",
  larr: "←",
  times: "×",
  zwnj: "‌",
  zwj: "‍",
};
const ENTITY = /^&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/;

type Ch = { c: string; s: number; e: number };

/** cleanJSXText with a map from each cleaned char to its raw source offset. `map[value.length]` is just after the last content char. */
export function cleanWithMap(
  raw: string,
  base: number
): { value: string; map: number[] } {
  const chars: Ch[] = [];
  for (let i = 0; i < raw.length; ) {
    if (raw[i] === "&") {
      const m = ENTITY.exec(raw.slice(i, i + 12));
      if (m) {
        const k = m[1] as string;
        let c: string | undefined;
        if (k[0] === "#") {
          const cp =
            k[1] === "x"
              ? Number.parseInt(k.slice(2), 16)
              : Number.parseInt(k.slice(1), 10);
          c = cp <= 0x10_ff_ff ? String.fromCodePoint(cp) : undefined;
        } else {
          c = Object.hasOwn(ENT, k) ? ENT[k] : undefined;
        }
        if (c != null) {
          for (const cu of c.split("")) {
            chars.push({ c: cu, s: base + i, e: base + i + m[0].length });
          }
          i += m[0].length;
          continue;
        }
      }
    }
    if (raw[i] === "\r" && raw[i + 1] === "\n") {
      chars.push({ c: "\n", s: base + i, e: base + i + 2 });
      i += 2;
      continue;
    }
    chars.push({
      c: raw[i] === "\r" ? "\n" : (raw[i] as string),
      s: base + i,
      e: base + i + 1,
    });
    i++;
  }
  const lines: Ch[][] = [[]];
  for (const ch of chars) {
    if (ch.c === "\n") {
      lines.push([]);
    } else {
      (lines.at(-1) as Ch[]).push(ch);
    }
  }
  const isSp = (x: Ch) => x.c === " " || x.c === "\t";
  let lastNonEmpty = 0;
  lines.forEach((l, i) => {
    if (l.some((x) => !isSp(x))) {
      lastNonEmpty = i;
    }
  });
  let value = "";
  const map: number[] = [];
  let end = base;
  lines.forEach((line, i) => {
    let a = 0;
    let b = line.length;
    if (i !== 0) {
      while (a < b && isSp(line[a] as Ch)) {
        a++;
      }
    }
    if (i !== lines.length - 1) {
      while (b > a && isSp(line[b - 1] as Ch)) {
        b--;
      }
    }
    if (b > a) {
      for (let k = a; k < b; k++) {
        const x = line[k] as Ch;
        value += x.c === "\t" ? " " : x.c;
        map.push(x.s);
      }
      end = (line[b - 1] as Ch).e;
      if (i !== lastNonEmpty) {
        value += " ";
        map.push(end);
      }
    }
  });
  map.push(end);
  return { value, map };
}

// ---- marks -----------------------------------------------------------------

export type MarkInfo = {
  type?: MarkType;
  br?: boolean;
  tag: string;
  lib?: boolean;
  stringOnly?: boolean;
};

/** `style={{ textDecoration: "line-through" }}` on the element's opening tag. */
function hasLineThrough(el: t.JSXElement): boolean {
  for (const a of el.openingElement.attributes) {
    if (
      a.type !== "JSXAttribute" ||
      a.name.type !== "JSXIdentifier" ||
      a.name.name !== "style" ||
      a.value?.type !== "JSXExpressionContainer" ||
      a.value.expression.type !== "ObjectExpression"
    ) {
      continue;
    }
    for (const p of a.value.expression.properties) {
      if (
        p.type === "ObjectProperty" &&
        ((p.key.type === "Identifier" && p.key.name === "textDecoration") ||
          (p.key.type === "StringLiteral" &&
            p.key.value === "textDecoration")) &&
        p.value.type === "StringLiteral" &&
        p.value.value.includes("line-through")
      ) {
        return true;
      }
    }
  }
  return false;
}

/** A library component typed `children: string`, used as the block itself. */
function isStringOnlyComponent(doc: InlineDoc, tag: string): boolean {
  const imp = doc.file.imports.get(tag);
  return !!imp?.from.startsWith(".") && STRING_ONLY.has(imp.imported);
}

export function markInfo(
  doc: InlineDoc,
  el: t.JSXElement | t.JSXFragment | t.Node
): MarkInfo | null {
  if (el.type !== "JSXElement") {
    return null;
  }
  const tag = tagName(el.openingElement.name);
  if (tag === "br") {
    return { br: true, tag };
  }
  if (/^[a-z]/.test(tag)) {
    // The renderer allows neither <s> nor <del>: a strike is a span with a line-through style.
    if (tag === "span" && hasLineThrough(el)) {
      return { type: "strike", tag };
    }
    const type = Object.hasOwn(HTML_MARKS, tag) ? HTML_MARKS[tag] : undefined;
    return type ? { type, tag } : null;
  }
  const imp = doc.file.imports.get(tag);
  if (imp?.from === "@react-email/components") {
    const type = Object.hasOwn(RE_MARKS, imp.imported)
      ? RE_MARKS[imp.imported]
      : undefined;
    return type ? { type, tag } : null;
  }
  if (imp?.from.startsWith(".") && Object.hasOwn(LIB_MARKS, imp.imported)) {
    return {
      type: LIB_MARKS[imp.imported],
      tag,
      lib: true,
      stringOnly: STRING_ONLY.has(imp.imported),
    };
  }
  return null;
}

function hrefOf(
  doc: InlineDoc,
  el: t.JSXElement
): { href: string } | { hrefExpr: string } {
  const a = el.openingElement.attributes.find(
    (x): x is t.JSXAttribute =>
      x.type === "JSXAttribute" &&
      x.name.type === "JSXIdentifier" &&
      x.name.name === "href"
  );
  if (!a || a.value == null) {
    return { href: "" };
  }
  if (a.value.type === "StringLiteral") {
    return { href: a.value.value };
  }
  const ex =
    a.value.type === "JSXExpressionContainer"
      ? unwrap(a.value.expression)
      : a.value;
  if (ex.type === "StringLiteral") {
    return { href: ex.value };
  }
  if (ex.type === "TemplateLiteral" && ex.expressions.length === 0) {
    return { href: ex.quasis[0]?.value.cooked ?? "" };
  }
  return { hrefExpr: doc.file.source.slice(st(ex), en(ex)) };
}

export const markId = (m: UMark) =>
  `${m.type}|${m.key ?? ""}|${m.href ?? ""}|${m.hrefExpr ?? ""}`;
export const markSig = (ms: UMark[]) => ms.map(markId).sort().join(";");

export function cleanMark(m: UMark): UMark {
  const o: UMark = { type: m.type };
  if (m.key) {
    o.key = m.key;
  }
  if (m.type === "link") {
    if (m.hrefExpr != null) {
      o.hrefExpr = m.hrefExpr;
    } else {
      o.href = m.href ?? "";
    }
  }
  return o;
}

export function unit(tt: Unit["t"], v: string, m: UMark[]): Unit {
  return { t: tt, v, m, mk: markSig(m) };
}
export const unitEq = (a: Unit, b: Unit) =>
  a.t === b.t && a.v === b.v && a.mk === b.mk;

// ---- JSX children -> units -------------------------------------------------

export type Item = {
  start: number;
  end: number;
  u0: number;
  u1: number;
  kind: "ws" | "text" | "comment" | "str" | "atom" | "br" | "el";
  value?: string;
  map?: number[] | null;
  lit?: [number, number];
  quote?: string;
  sub?: Container;
};

export type Container = {
  key: string;
  el: t.JSXElement;
  mark: UMark | null;
  info: MarkInfo | null;
  chain: UMark[];
  depth: number;
  items: Item[];
  u0: number;
  u1: number;
  contentStart: number;
  contentEnd: number;
};

export type Analysis = {
  tag: string;
  root: Container;
  units: Unit[];
  els: Map<string, Container>;
  reason: string | null;
  comments: number;
  codeAtoms: number;
  plain: boolean;
  stringOnly: boolean;
  blockMark: MarkType | null;
  doc: InlineDoc;
};

const isElementNode = (n: INode | undefined): n is IElement =>
  n !== undefined && (n.kind === "element" || n.kind === "libraryComponent");

/** The element node of `tree` that starts at `pos`. */
export function elementAt(tree: InlineDoc, pos: number): IElement | null {
  for (const n of tree.nodes.values()) {
    if (isElementNode(n) && n.range[0] === pos) {
      return n;
    }
  }
  return null;
}

function stringValue(e: t.Node): string | null {
  if (e.type === "StringLiteral") {
    return e.value;
  }
  if (e.type === "TemplateLiteral" && e.expressions.length === 0) {
    return e.quasis[0]?.value.cooked ?? "";
  }
  return null;
}

/** Walks the block's children. Returns the units, a tree of containers, or a reason the block can't be represented. */
export function analyzeBlock(doc: InlineDoc, block: IElement): Analysis {
  const el0 = block.ast;
  if (el0.type !== "JSXElement") {
    throw new InlineRefused(`${block.id} is not an element with children`);
  }
  const src = doc.file.source;
  // A mark's key is its element's offset from the end of the block's opening tag, not from the file's: an earlier
  // op in the same list moves the block, or changes its opening tag, and a key from the input must still find
  // its element. (An earlier edit to the block's children is refused by the op.)
  const origin = en(el0.openingElement);
  const keyOf = (el: t.Node) => `e${st(el) - origin}`;
  const units: Unit[] = [];
  const els = new Map<string, Container>();
  let reason: string | null = null;
  let comments = 0;
  let codeAtoms = 0;
  const push = (tt: Unit["t"], v: string, chain: UMark[]) =>
    units.push(unit(tt, v, chain));

  function textItem(
    ch: t.JSXText,
    C: Container,
    base: Omit<Item, "kind" | "u1">,
    chain: UMark[]
  ) {
    const value = cleanJSXText(ch.value);
    if (!value) {
      C.items.push({ ...base, kind: "ws", u1: base.u0 });
      return;
    }
    const cm = cleanWithMap(src.slice(st(ch), en(ch)), st(ch));
    // one unit per UTF-16 code unit
    for (const c of value.split("")) {
      push("c", c, chain);
    }
    C.items.push({
      ...base,
      kind: "text",
      value,
      map: cm.value === value ? cm.map : null,
      u1: units.length,
    });
  }

  function expressionItem(
    ch: t.JSXExpressionContainer,
    C: Container,
    base: Omit<Item, "kind" | "u1">,
    chain: UMark[]
  ) {
    const ex = ch.expression;
    if (ex.type === "JSXEmptyExpression") {
      comments++;
      C.items.push({ ...base, kind: "comment", u1: base.u0 });
      return;
    }
    const e = unwrap(ex);
    const value = stringValue(e);
    if (value !== null) {
      if (value.includes("\n")) {
        reason = "preformatted text (a string with \\n)";
        return;
      }
      for (const tok of tokenizeString(value)) {
        if (tok.t === "text") {
          for (const c of tok.v.split("")) {
            push("c", c, chain);
          }
        } else {
          push(tok.t, tok.v, chain);
        }
      }
      C.items.push({
        ...base,
        kind: "str",
        lit: [st(e), en(e)],
        quote: src[st(e)],
        value,
        u1: units.length,
      });
      return;
    }
    const c = classifyValue(e, src);
    const tt: Unit["t"] = c.kind === "ref" ? "ref" : "code";
    if (tt === "code") {
      codeAtoms++;
    }
    push(tt, src.slice(st(e), en(e)), chain);
    C.items.push({ ...base, kind: "atom", u1: units.length });
  }

  function elementItem(
    ch: t.JSXElement,
    C: Container,
    base: Omit<Item, "kind" | "u1">,
    chain: UMark[],
    depth: number
  ) {
    const mi = markInfo(doc, ch);
    const tag = tagName(ch.openingElement.name);
    if (!mi) {
      reason = `contains <${tag}>`;
      return;
    }
    if (mi.br) {
      if (!ch.openingElement.selfClosing) {
        reason = "<br> with children";
        return;
      }
      push("br", "", chain);
      C.items.push({ ...base, kind: "br", u1: units.length });
      return;
    }
    if (ch.openingElement.selfClosing) {
      reason = `empty <${tag} />`;
      return;
    }
    const mark = cleanMark({
      type: mi.type as MarkType,
      key: keyOf(ch),
      ...(mi.type === "link" ? hrefOf(doc, ch) : {}),
    });
    const sub = container(ch, mark, mi, [...chain, mark], depth + 1);
    if (!reason && sub.u1 === sub.u0) {
      reason = `empty <${tag}> (no text inside)`;
    }
    C.items.push({ ...base, kind: "el", sub, u1: units.length });
  }

  function container(
    el: t.JSXElement,
    mark: UMark | null,
    info: MarkInfo | null,
    chain: UMark[],
    depth: number
  ): Container {
    const C: Container = {
      key: keyOf(el),
      el,
      mark,
      info,
      chain,
      depth,
      items: [],
      u0: units.length,
      u1: 0,
      contentStart: en(el.openingElement),
      contentEnd: el.closingElement
        ? st(el.closingElement)
        : en(el.openingElement),
    };
    if (mark) {
      els.set(C.key, C);
    }
    for (const ch of el.children) {
      if (reason) {
        break;
      }
      const base = { start: st(ch), end: en(ch), u0: units.length };
      if (ch.type === "JSXText") {
        textItem(ch, C, base, chain);
      } else if (ch.type === "JSXExpressionContainer") {
        expressionItem(ch, C, base, chain);
      } else if (ch.type === "JSXElement") {
        elementItem(ch, C, base, chain, depth);
      } else if (ch.type === "JSXFragment") {
        reason = "contains a fragment";
      } else {
        reason = "spread child";
      }
    }
    C.u1 = units.length;
    return C;
  }

  const root = container(el0, null, null, [], 0);
  const plain = PLAIN_BLOCKS.has(block.tag);
  if (!reason && plain && units.some((u) => u.m.length || u.t === "br")) {
    reason = `<${block.tag}> text must be plain`;
  }
  const blockInfo = markInfo(doc, el0);
  return {
    tag: block.tag,
    root,
    units,
    els,
    reason,
    comments,
    codeAtoms,
    plain,
    stringOnly:
      !!blockInfo?.stringOnly || isStringOnlyComponent(doc, block.tag),
    blockMark: blockInfo?.type ?? null,
    doc,
  };
}

// ---- units <-> runs --------------------------------------------------------

export function unitsToRuns(units: Unit[]): InlineRun[] {
  const out: (InlineRun & { mk?: string })[] = [];
  for (const u of units) {
    const marks = u.m.map(cleanMark) as InlineMark[];
    const mk = markSig(marks);
    if (u.t === "c") {
      const last = out.at(-1);
      if (last?.type === "text" && last.mk === mk) {
        last.text += u.v;
        continue;
      }
      out.push({ type: "text", text: u.v, marks, mk });
    } else if (u.t === "br") {
      out.push({ type: "br", marks });
    } else {
      out.push({ type: u.t, src: u.v, marks });
    }
  }
  for (const r of out) {
    // biome-ignore lint/performance/noDelete: the property must not exist on the run
    delete r.mk;
  }
  return out;
}

/** A run list's flattened units. Throws on a run the model can't hold. */
export function runsToUnits(runs: readonly InlineRun[]): Unit[] {
  const units: Unit[] = [];
  for (const r of runs) {
    const marks = (r.marks ?? []).map((m) => {
      if (!Object.hasOwn(RANK, m.type)) {
        throw new Error(`unknown mark ${m.type}`);
      }
      return cleanMark(m);
    });
    const seen = new Set<string>();
    for (const m of marks) {
      if (seen.has(m.type)) {
        throw new Error(`two ${m.type} marks on one run`);
      }
      seen.add(m.type);
    }
    if (r.type === "text") {
      // a typed {{name}} becomes a variable; a newline becomes a line break
      String(r.text ?? "")
        .split("\n")
        .forEach((line, li) => {
          if (li) {
            units.push(unit("br", "", marks));
          }
          for (const tok of tokenizeString(line)) {
            if (tok.t === "text") {
              for (const c of tok.v.split("")) {
                units.push(unit("c", c, marks));
              }
            } else {
              units.push(unit(tok.t, tok.v, marks));
            }
          }
        });
    } else if (r.type === "br") {
      units.push(unit("br", "", marks));
    } else if (ATOM_TYPES.includes(r.type)) {
      if (typeof r.src !== "string" || !r.src) {
        throw new Error(`${r.type} atom needs src`);
      }
      if (r.type === "var" && !VAR_RE.test(r.src)) {
        throw new Error(`bad variable ${r.src}`);
      }
      units.push(unit(r.type, r.src, marks));
    } else {
      throw new Error(`unknown run type ${(r as { type: string }).type}`);
    }
  }
  return units;
}

export type ParsedInline =
  | { ok: false; reason: string }
  | {
      ok: true;
      runs: InlineRun[];
      codeAtoms: number;
      comments: number;
      plain: boolean;
      stringOnly: boolean;
      blockMark: MarkType | null;
    };

/** Runs for a block, or `{ ok: false, reason }`. */
export function parseInlineOf(doc: InlineDoc, block: IElement): ParsedInline {
  const a = analyzeBlock(doc, block);
  if (a.reason) {
    return { ok: false, reason: a.reason };
  }
  return {
    ok: true,
    runs: unitsToRuns(a.units),
    codeAtoms: a.codeAtoms,
    comments: a.comments,
    plain: a.plain,
    stringOnly: a.stringOnly,
    blockMark: a.blockMark,
  };
}

/** Normalised form for comparing runs regardless of keys (what the reader sees, plus link targets). */
export function normalizeRuns(runs: readonly InlineRun[]): InlineRun[] {
  const units = runsToUnits(runs).map((u) =>
    unit(
      u.t,
      u.v,
      u.m.map((m) => ({ ...m, key: undefined }))
    )
  );
  return unitsToRuns(units);
}

// ---- text blocks in a template ---------------------------------------------

function textish(doc: InlineDoc, el: t.JSXElement): boolean {
  for (const ch of el.children) {
    if (ch.type === "JSXText" && cleanJSXText(ch.value)) {
      return true;
    }
    if (
      ch.type === "JSXExpressionContainer" &&
      ch.expression.type !== "JSXEmptyExpression"
    ) {
      const e = unwrap(ch.expression);
      const s = stringValue(e);
      if (s?.trim()) {
        return true;
      }
      if (s === null && classifyValue(e, doc.file.source).kind === "ref") {
        return true;
      }
    }
    if (ch.type === "JSXElement") {
      const mi = markInfo(doc, ch);
      if (mi && !mi.br && textish(doc, ch)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Every text-bearing element: an element with non-whitespace text, a string literal, a `{ref}`, or a mark element
 * holding text among its direct children, and that is not itself inside another text block.
 */
export function textBlocks(doc: InlineDoc): IElement[] {
  const out: IElement[] = [];
  const visit = (n: INode) => {
    if (!isElementNode(n)) {
      return;
    }
    if (n.tag !== "" && n.ast.type === "JSXElement" && textish(doc, n.ast)) {
      out.push(n);
      return;
    }
    for (const c of n.children) {
      visit(c);
    }
  };
  if (doc.root) {
    visit(doc.root);
  }
  return out;
}

export { hrefOf as hrefOfElement };
