// Ops -> minimal `{start, end, text}` patches on the original text, re-parsed
// after each op (ported from plans/template-editor/ui-spike/engine/edit.mjs).

import { createTwoFilesPatch } from "diff";
import { bundleHash as computeBundleHash } from "./hash";
import { elementAt, type InlineRun } from "./inline/analyze";
import { InlineRefused } from "./inline/errors";
import { applyPatches as applyInlinePatches, planInline } from "./inline/plan";
import {
  type AnyOp,
  type InternalOp,
  internalOpSchema,
  type Op,
  opSchema,
} from "./ops";
import {
  cleanJSXText,
  type EntryTree,
  type IElement,
  type INode,
  type IText,
  importClosure,
  leadingRun,
  parseEntryTree,
  parseTsx,
} from "./parse";
import {
  classNameProblem,
  isAllowedUrl,
  isBlockedName,
  MAX_CLASS_LENGTH,
  propProblem,
  URL_PROPS,
} from "./props";
import {
  placeCanStack,
  STACK_CLASS_NAME,
  type StackNode,
  stackState,
} from "./stack";
import { tailwindRewrite } from "./tailwind-style";
import type { ModuleSet } from "./types";
import { LIMITS } from "./values";

/** An op addresses a node, or a bundle, that no longer matches (design §2.1: the client re-parses and retries). */
export class StaleOpError extends Error {
  readonly reason: "bundleHash" | "id";
  readonly opIndex: number | null;
  constructor(
    reason: "bundleHash" | "id",
    message: string,
    opIndex: number | null = null
  ) {
    super(message);
    this.name = "StaleOpError";
    this.reason = reason;
    this.opIndex = opIndex;
  }
}

/** An op that is well-formed but can't be applied (a code node, a non-literal prop, bad index). */
export class OpError extends Error {
  readonly opIndex: number;
  constructor(message: string, opIndex: number) {
    super(message);
    this.name = "OpError";
    this.opIndex = opIndex;
  }
}

class Refused extends Error {}

export type ApplyOptions = {
  /** `bundleHash(moduleSet)` the ops were computed against. */
  bundleHash: string;
  /**
   * Accept the internal restore ops (only `inverse` lists carry them). Such a
   * list is a sequence of steps: each op addresses the module set the previous
   * op produced. Never set this for ops from the API, MCP or the AI.
   */
  allowInternal?: boolean;
};

export type FileDiff = { path: string; patch: string };

export type ApplyResult = {
  moduleSet: ModuleSet;
  /** One unified diff per changed file. */
  diffs: FileDiff[];
  /**
   * Ops that undo this apply: `apply(result.moduleSet, inverse, { bundleHash:
   * bundleHash(result.moduleSet), allowInternal: true })` returns the input
   * byte for byte.
   */
  inverse: InternalOp[];
};

type Patch = { start: number; end: number; text: string };

const WIDTH = 80;

function applyPatches(source: string, patches: readonly Patch[]): string {
  // Apply from the end; at equal starts, the wider (removing) patch goes first
  // so an insertion at the same point survives.
  const sorted = [...patches].sort(
    (a, b) => b.start - a.start || b.end - a.end
  );
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1] as Patch;
    const cur = sorted[i] as Patch;
    if (cur.end > prev.start) {
      throw new Refused("overlapping patches");
    }
  }
  let out = source;
  for (const p of sorted) {
    out = out.slice(0, p.start) + p.text + out.slice(p.end);
  }
  return out;
}

/**
 * Where an old position lands after patches. An insertion at the position
 * pushes it forward; a replacement that starts at it keeps it; a position
 * strictly inside a replaced range is destroyed (null).
 */
function mapPos(patches: readonly Patch[], p: number): number | null {
  let delta = 0;
  for (const x of patches) {
    if (x.start === x.end) {
      if (x.start <= p) {
        delta += x.text.length;
      }
    } else if (x.end <= p) {
      delta += x.text.length - (x.end - x.start);
    } else if (x.start < p) {
      return null;
    }
  }
  return p + delta;
}

/** Start of `patch`'s text in the patched source. */
function newStartOf(patches: readonly Patch[], patch: Patch): number {
  let delta = 0;
  for (const x of patches) {
    if (x === patch) {
      continue;
    }
    const removing = x.end > x.start;
    if (
      (removing && x.end <= patch.start) ||
      (!removing && x.start < patch.start)
    ) {
      delta += x.text.length - (x.end - x.start);
    }
  }
  return patch.start + delta;
}

const lineStart = (s: string, i: number) => s.lastIndexOf("\n", i - 1) + 1;
const indentOf = (s: string, i: number) =>
  /^[ \t]*/.exec(s.slice(lineStart(s, i)))?.[0] ?? "";
const isElement = (n: INode): n is IElement =>
  n.kind === "element" || n.kind === "libraryComponent";
const isText = (n: INode): n is IText =>
  n.kind === "text" || n.kind === "handlebars";

// ---------------------------------------------------------------------------
// Text.

/** JSX text for `text`, or null when it needs a `{"..."}` string expression (braces, handlebars). */
function jsxText(text: string): string | null {
  if (/[{}]/.test(text)) {
    return null;
  }
  return text.replace(
    /[&<>]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c] as string
  );
}

/** What JSX makes of text `jsxText` wrote: whitespace folding, then the three entities it emits. */
function jsxValue(jsx: string): string {
  return cleanJSXText(jsx).replace(
    /&(amp|lt|gt);/g,
    (_m, e: string) => ({ amp: "&", lt: "<", gt: ">" })[e] as string
  );
}

/**
 * A text node's own source: the JSX text without its surrounding whitespace,
 * or the whole `{"..."}` container. Raw setText (inverse) replaces this span.
 */
function ownSpan(n: IText): [number, number] {
  return n.form === "braced" ? n.outer : n.litRange;
}

/**
 * The source a node owns outright. JSX text's `outer` also spans the
 * whitespace around it, which grows and shrinks with its neighbours; its
 * content is the literal range.
 */
function contentSpan(n: INode): [number, number] {
  return isText(n) && n.form === "jsx" ? n.litRange : n.outer;
}

/** True when the node's content lies inside `[from, to)`: it came from that inserted span and merged with nothing. */
function within(n: INode, from: number, to: number): boolean {
  const [a, b] = contentSpan(n);
  return a >= from && b <= to;
}

const WHITESPACE_ONLY = /^\s*$/;

function wrap(text: string, indent: string): string {
  const words = text.split(/ +/);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    if (cur && indent.length + cur.length + 1 + w.length > WIDTH) {
      lines.push(cur);
      cur = w;
    } else {
      cur = cur ? `${cur} ${w}` : w;
    }
  }
  lines.push(cur);
  return lines.join(`\n${indent}`);
}

// ---------------------------------------------------------------------------
// The session: current state plus input-addressing.

type TreeIndex = {
  tree: EntryTree;
  byStart: Map<number, INode>;
  parent: Map<INode, IElement>;
};

function indexTree(tree: EntryTree): TreeIndex {
  const byStart = new Map<number, INode>();
  const parent = new Map<INode, IElement>();
  const visit = (n: INode) => {
    byStart.set(n.outer[0], n);
    for (const c of n.children) {
      parent.set(c, n as IElement);
      visit(c);
    }
  };
  if (tree.root) {
    visit(tree.root);
  }
  return { tree, byStart, parent };
}

type OpOutcome = {
  file: string;
  patches: Patch[];
  /** Current nodes the patches delete. */
  dead?: INode[];
  /** A current node whose subtree moved: its new start in the patched source. */
  moved?: { node: INode; newStart: number };
  validate?: (next: TreeIndex) => void;
  /** Current-node starts that land somewhere `mapPos` can't predict: [old start, new start]. */
  relocate?: (next: TreeIndex) => [number, number][];
  inverse: (next: TreeIndex) => InternalOp[];
};

class Session {
  files: Record<string, string>;
  readonly entry: string;
  cur: TreeIndex;
  private base: TreeIndex;
  /** base node -> its current start, or null once removed. */
  private track = new Map<INode, number | null>();
  /** Source characters parsed so far in this call (`charge`). */
  private parsed = 0;

  /** The files `bundleHash` covered for this call: the input's entry and import closure. */
  readonly closure: ReadonlySet<string>;

  constructor(moduleSet: ModuleSet) {
    this.files = { ...moduleSet.files };
    this.entry = moduleSet.entry;
    // Computed once, from the input (087 review 2, finding 10): a batch can't
    // widen it by first adding an import to the entry.
    this.closure = new Set([
      moduleSet.entry,
      ...importClosure(moduleSet).libraryImports,
    ]);
    this.charge(this.source);
    this.cur = indexTree(parseEntryTree(this.files, this.entry));
    this.base = this.cur;
    this.rebase();
  }

  get source(): string {
    return this.files[this.entry] as string;
  }

  /**
   * Charge one parse of `source` against `LIMITS.applyParseBytes`, before
   * it runs. Every parse apply does goes through here, so the budget counts
   * the parses actually done (a move parses twice), not the ops sent, and no
   * edit can grow the entry past `LIMITS.sourceBytes` before it is parsed.
   * apply runs in-process (guarantee (c)).
   */
  charge(source: string): void {
    if (source.length > LIMITS.sourceBytes) {
      throw new Refused(
        `the edited source is over ${LIMITS.sourceBytes} characters`
      );
    }
    this.parsed += source.length;
    if (this.parsed > LIMITS.applyParseBytes) {
      throw new Refused(
        `the batch re-parses more than ${LIMITS.applyParseBytes} characters of source; split it`
      );
    }
  }

  /** Make the current state the addressing base (sequential addressing). */
  rebase(): void {
    this.base = this.cur;
    this.track = new Map();
    for (const n of this.cur.byStart.values()) {
      this.track.set(n, n.outer[0]);
    }
  }

  /** The current node for an id of the base state. */
  resolve(id: string): INode {
    const baseNode = this.base.tree.nodes.get(id);
    if (!baseNode) {
      throw new StaleOpError(
        "id",
        `no node "${id}" in the module set the ops were computed against`
      );
    }
    const pos = this.track.get(baseNode);
    if (pos === null || pos === undefined) {
      throw new Refused(
        `node "${id}" was removed by an earlier op in this set`
      );
    }
    const node = this.cur.byStart.get(pos);
    if (!node) {
      throw new Refused(`node "${id}" can no longer be located`);
    }
    return node;
  }

  /** The node `id` and the source it addresses: the state the list (or the last rebase) started from. */
  baseNode(id: string): { node: INode; source: string } | undefined {
    const node = this.base.tree.nodes.get(id);
    return node ? { node, source: this.base.tree.file.source } : undefined;
  }

  resolveElement(id: string): IElement {
    const n = this.resolve(id);
    if (!isElement(n)) {
      throw new Refused(`"${id}" is a ${n.kind} node, not an element`);
    }
    return n;
  }

  /**
   * Resolve a child index of the base parent to an index among the current
   * parent's children: "before the child that was at `index`", skipping
   * children removed or moved away by earlier ops; past the end appends.
   */
  resolveIndex(parentId: string, index: number, skip: INode | null): number {
    const baseParent = this.base.tree.nodes.get(parentId) as
      | IElement
      | undefined;
    const curParent = this.resolveElement(parentId);
    const baseKids = (baseParent?.children ?? []).filter(
      (c) => skip === null || this.track.get(c) !== skip.outer[0]
    );
    const curKids = curParent.children.filter((c) => c !== skip);
    if (index > baseKids.length) {
      throw new Refused(
        `index ${index} is past the end of "${parentId}" (${baseKids.length} children)`
      );
    }
    for (let j = index; j < baseKids.length; j++) {
      const pos = this.track.get(baseKids[j] as INode);
      if (pos === null || pos === undefined) {
        continue;
      }
      const at = curKids.findIndex((c) => c.outer[0] === pos);
      if (at !== -1) {
        return at;
      }
    }
    return curKids.length;
  }

  commit(outcome: OpOutcome): InternalOp[] {
    if (outcome.file !== this.entry) {
      throw new Refused("internal: node patches must target the entry");
    }
    if (outcome.patches.length === 0) {
      return [];
    }
    const nextSource = applyPatches(this.source, outcome.patches);
    this.charge(nextSource);
    // An intermediate state: parsed without the shared cache.
    const nextTree = parseEntryTree(this.files, this.entry, nextSource, false);
    const next = indexTree(nextTree);
    outcome.validate?.(next);

    const dead = new Set<INode>();
    for (const d of outcome.dead ?? []) {
      walk(d, (x) => dead.add(x));
    }
    const relocated = new Map<number, number>();
    if (outcome.moved) {
      const target = textAround(next, outcome.moved.newStart);
      if (!target) {
        throw new Refused("internal: moved node not found after the edit");
      }
      pairSubtrees(outcome.moved.node, target, relocated);
    }
    for (const [from, to] of outcome.relocate?.(next) ?? []) {
      relocated.set(from, to);
    }
    const deadStarts = new Set([...dead].map((d) => d.outer[0]));
    for (const [baseNode, pos] of this.track) {
      if (pos === null) {
        continue;
      }
      if (relocated.has(pos)) {
        this.track.set(baseNode, relocated.get(pos) as number);
      } else if (deadStarts.has(pos)) {
        this.track.set(baseNode, null);
      } else {
        this.track.set(baseNode, mapPos(outcome.patches, pos));
      }
    }
    this.files[this.entry] = nextSource;
    this.cur = next;
    return outcome.inverse(next);
  }

  replaceFile(path: string, text: string): void {
    this.files[path] = text;
    if (path === this.entry) {
      this.charge(text);
      for (const k of this.track.keys()) {
        this.track.set(k, null);
      }
      this.cur = indexTree(
        parseEntryTree(this.files, this.entry, this.files[this.entry], false)
      );
    }
  }
}

function walk(n: INode, fn: (n: INode) => void): void {
  fn(n);
  for (const c of n.children) {
    walk(c, fn);
  }
}

/** Pair a subtree with its moved copy (same shape) by start positions. */
function pairSubtrees(from: INode, to: INode, out: Map<number, number>): void {
  out.set(from.outer[0], to.outer[0]);
  if (from.children.length !== to.children.length) {
    return;
  }
  from.children.forEach((c, i) => {
    pairSubtrees(c, to.children[i] as INode, out);
  });
}

// ---------------------------------------------------------------------------
// Op implementations. Each returns the patches and how to build its inverse.

function textTarget(s: Session, id: string): IText {
  let n = s.resolve(id);
  if (isElement(n)) {
    const only = n.children.length === 1 ? n.children[0] : undefined;
    if (!(only && isText(only))) {
      throw new Refused(
        `<${n.tag}> has no single text child; target the text node`
      );
    }
    n = only;
  }
  if (n.kind === "code") {
    throw new Refused(
      `"${id}" is a code node (${n.reason}); edit it as code with replaceSource`
    );
  }
  if (!isText(n)) {
    throw new Refused(`"${id}" is a ${n.kind} node, not text`);
  }
  return n;
}

/** The text node starting at, or (JSX text owns its whitespace) spanning, `pos`. */
function textAround(next: TreeIndex, pos: number): INode | undefined {
  const exact = next.byStart.get(pos);
  if (exact) {
    return exact;
  }
  for (const n of next.byStart.values()) {
    if (isText(n) && n.outer[0] <= pos && pos < n.outer[1]) {
      return n;
    }
  }
  return;
}

function sameTextAt(next: TreeIndex, pos: number, text: string): IText {
  const n = textAround(next, pos);
  if (!(n && isText(n) && n.value === text)) {
    throw new Refused("internal: text did not round-trip");
  }
  return n;
}

function setText(
  s: Session,
  op: { id: string; text: string; raw?: string }
): OpOutcome {
  const n = textTarget(s, op.id);
  const src = s.source;
  const [ls, le] = n.litRange;
  const pos = n.outer[0];
  const [os, oe] = ownSpan(n);
  const oldRaw = src.slice(os, oe);
  const oldValue = n.value;
  let patch: Patch;
  if (op.raw !== undefined) {
    patch = { start: os, end: oe, text: op.raw };
  } else if (op.text === n.value) {
    return { file: s.entry, patches: [], inverse: () => [] };
  } else if (n.form === "braced") {
    const text =
      src[ls] === "`"
        ? `\`${op.text.replace(/[`\\$]/g, "\\$&")}\``
        : JSON.stringify(op.text);
    patch = { start: ls, end: le, text };
  } else {
    const jsx = jsxText(op.text);
    let text = `{${JSON.stringify(op.text)}}`;
    if (jsx !== null) {
      const wrapped = oldRaw.includes("\n")
        ? wrap(jsx, indentOf(src, ls))
        : jsx;
      if (jsxValue(wrapped) === op.text) {
        text = wrapped;
      }
    }
    patch = { start: ls, end: le, text };
  }
  const at = patch.start;
  return {
    file: s.entry,
    patches: [patch],
    validate: (next) => {
      sameTextAt(next, at, op.text);
    },
    relocate: (next) => [[pos, sameTextAt(next, at, op.text).outer[0]]],
    inverse: (next) => [
      {
        op: "setText",
        id: sameTextAt(next, at, op.text).id,
        text: oldValue,
        raw: oldRaw,
      },
    ],
  };
}

/** Patches adding one attribute: on one line if it fits in 80 columns, else one attribute per line. */
function addAttr(src: string, n: IElement, attrText: string): Patch[] {
  const open = src.slice(n.range[0], n.openEnd);
  const ind = indentOf(src, n.range[0]);
  const last = n.props.at(-1);
  if (open.includes("\n") && last) {
    const attrInd = indentOf(src, last.attrRange[0]);
    return [
      {
        start: last.attrRange[1],
        end: last.attrRange[1],
        text: `\n${attrInd}${attrText}`,
      },
    ];
  }
  const lineLen = src.slice(lineStart(src, n.range[0]), n.openEnd).length;
  if (lineLen + attrText.length + 1 <= WIDTH) {
    const at = last ? last.attrRange[1] : n.nameEnd;
    return [{ start: at, end: at, text: ` ${attrText}` }];
  }
  const attrs = [
    ...n.props.map((p) => src.slice(p.attrRange[0], p.attrRange[1])),
    attrText,
  ];
  const endAttrs = n.openEnd - (n.selfClosing ? 2 : 1);
  return [
    {
      start: n.nameEnd,
      end: endAttrs,
      text: `${attrs.map((a) => `\n${ind}  ${a}`).join("")}\n${ind}`,
    },
  ];
}

const SAFE_ATTR_STRING = /^[^"&\r\n\\]*$/;

function encodeAttrValue(value: string | number | boolean | null): string {
  if (typeof value === "string" && SAFE_ATTR_STRING.test(value)) {
    return `"${value}"`;
  }
  return `{${JSON.stringify(value)}}`;
}

// Event handlers, React's dangerously* escape hatches, ref, key and style (setStyle owns style).
const BLOCKED_PROP = /^(on[A-Z].*|dangerously\w*|ref|key|style)$/i;

/** The name `propProblem` keys by: a React Email export name, or the HTML tag. */
function allowlistTag(s: Session, n: IElement): string {
  if (n.origin === "react-email") {
    return s.cur.tree.file.imports.get(n.tag)?.imported ?? n.tag;
  }
  return n.tag;
}

function libraryPropProblem(name: string, value: unknown): string | null {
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

/** An outcome whose inverse restores the element's opening tag exactly. */
function openingTagOutcome(
  s: Session,
  n: IElement,
  patches: Patch[],
  check: (el: IElement) => boolean
): OpOutcome {
  const pos = n.outer[0];
  const oldOpen = s.source.slice(n.range[0], n.openEnd);
  const at = (next: TreeIndex): IElement => {
    const el = next.byStart.get(pos);
    if (!(el && isElement(el) && el.tag === n.tag && check(el))) {
      throw new Refused("internal: edit did not round-trip");
    }
    return el;
  };
  return {
    file: s.entry,
    patches,
    validate: (next) => {
      at(next);
    },
    inverse: (next) => [
      { op: "restoreOpeningTag", id: at(next).id, source: oldOpen },
    ],
  };
}

/**
 * `setProp` `className` `null`: the literal attribute goes, with the whitespace
 * before it. `null` when this case is the ordinary write.
 */
function removeClassName(s: Session, n: IElement): OpOutcome | null {
  const p = n.props.find((x) => x.name === "className");
  if (!p) {
    return { file: s.entry, patches: [], inverse: () => [] };
  }
  if (p.kind !== "literal") {
    return null;
  }
  const src = s.source;
  const [from, end] = p.attrRange;
  let start = from;
  while (/[ \t\r\n]/.test(src[start - 1] as string)) {
    start -= 1;
  }
  // A line break ends a `//` comment, so it stays. A URL on that line reads
  // the same here and only leaves a blank line.
  if (
    src.slice(start, from).includes("\n") &&
    src.slice(lineStart(src, start), start).includes("//")
  ) {
    start = from;
  }
  // An attribute written right against this one keeps a space before it.
  const joins = !/[ \t\r\n/>]/.test(src[end] as string);
  return openingTagOutcome(
    s,
    n,
    [{ start, end, text: joins ? " " : "" }],
    (el) => !el.props.some((x) => x.name === "className")
  );
}

function setPropOn(
  s: Session,
  n: IElement,
  name: string,
  value: string | number | boolean | null
): OpOutcome {
  if (BLOCKED_PROP.test(name)) {
    throw new Refused(
      `prop "${name}" can't be set with setProp${name === "style" ? "; use setStyle" : ""}`
    );
  }
  // The render-side allowlist (props.ts), so an op can't write what render
  // would refuse. A library component's props are its own; only names and
  // values that are unsafe anywhere are refused there.
  const problem =
    n.kind === "libraryComponent"
      ? libraryPropProblem(name, value)
      : propProblem(allowlistTag(s, n), name, value);
  if (problem !== null) {
    throw new Refused(problem);
  }
  const src = s.source;
  const p = n.props.find((x) => x.name === name);
  let patches: Patch[];
  if (!p) {
    patches = addAttr(src, n, `${name}=${encodeAttrValue(value)}`);
  } else if (p.kind === "code" || p.kind === "style") {
    throw new Refused(
      `prop "${name}" is code (${p.kind === "code" ? p.reason : "style"}); edit it as code`
    );
  } else if (p.form === "shorthand" || p.kind === "ref") {
    // A ref (`href={url}`) replaced by a literal reads as a plain attribute.
    patches = [
      {
        start: p.attrRange[0],
        end: p.attrRange[1],
        text: `${name}=${encodeAttrValue(value)}`,
      },
    ];
  } else if (p.form === "string") {
    const range = p.range as [number, number];
    patches = [
      { start: range[0], end: range[1], text: encodeAttrValue(value) },
    ];
  } else {
    const range = p.range as [number, number];
    patches = [{ start: range[0], end: range[1], text: JSON.stringify(value) }];
  }
  return openingTagOutcome(s, n, patches, (el) => {
    const q = el.props.find((x) => x.name === name);
    return q?.kind === "literal" && q.value === value;
  });
}

/** True when the element's literal className holds `token` as a whole class. */
function hasClassToken(el: IElement, token: string): boolean {
  const c = el.props.find((x) => x.name === "className");
  return (
    c?.kind === "literal" &&
    typeof c.value === "string" &&
    c.value.split(/\s+/).includes(token)
  );
}

function setStyle(
  s: Session,
  op: { id: string; key: string; value: string | number }
): OpOutcome {
  return styleOutcome(s, s.resolveElement(op.id), op);
}

function styleOutcome(
  s: Session,
  n: IElement,
  op: { key: string; value: string | number }
): OpOutcome {
  if (n.kind === "libraryComponent") {
    throw new Refused(
      `<${n.tag}> is a library component; its style lives in ${n.definedIn ?? "its definition"}`
    );
  }
  const src = s.source;
  const value = JSON.stringify(op.value);
  const style = n.props.find((x) => x.name === "style");
  if (style && style.kind !== "style") {
    throw new Refused(
      `style on <${n.tag}> is not an object literal; edit it as code`
    );
  }
  const check = (el: IElement): boolean => {
    const st = el.props.find((x) => x.name === "style");
    if (st?.kind === "style") {
      const e = st.entries.find((x) => x.key === op.key);
      if (e?.kind === "literal" && e.value === op.value) {
        return true;
      }
    }
    return false;
  };
  const entry =
    style?.kind === "style"
      ? style.entries.find((e) => e.key === op.key)
      : undefined;
  if (entry) {
    if (entry.kind !== "literal") {
      throw new Refused(
        `style.${op.key} is ${entry.kind}, not a literal; edit it as code`
      );
    }
    return openingTagOutcome(
      s,
      n,
      [{ start: entry.range[0], end: entry.range[1], text: value }],
      check
    );
  }
  // A Tailwind token already on the node: rewrite it in place (tailwind-style.ts).
  const cls = n.props.find((x) => x.name === "className");
  const tw = tailwindRewrite(op.key, op.value);
  if (
    tw &&
    cls?.kind === "literal" &&
    typeof cls.value === "string" &&
    cls.value.length <= MAX_CLASS_LENGTH &&
    cls.range &&
    cls.value.search(tw.existing) !== -1
  ) {
    const nextCls = cls.value.replace(tw.existing, tw.token);
    const problem = classNameProblem(nextCls);
    if (problem) {
      throw new Refused(problem);
    }
    const range = cls.range;
    const text =
      cls.form === "string"
        ? encodeAttrValue(nextCls)
        : JSON.stringify(nextCls);
    return openingTagOutcome(
      s,
      n,
      [{ start: range[0], end: range[1], text }],
      (el) => check(el) || hasClassToken(el, tw.token)
    );
  }
  if (style?.kind === "style") {
    const [o0, o1] = style.objRange;
    const last = style.entries.at(-1);
    if (!last) {
      return openingTagOutcome(
        s,
        n,
        [{ start: o0, end: o1, text: `{ ${op.key}: ${value} }` }],
        check
      );
    }
    const multi = src.slice(o0, o1).includes("\n");
    const afterLast = src.slice(last.propRange[1]);
    const trailingComma = /^\s*,/.exec(afterLast);
    if (multi) {
      const ind = indentOf(src, last.propRange[0]);
      if (trailingComma) {
        const at = last.propRange[1] + trailingComma[0].length;
        return openingTagOutcome(
          s,
          n,
          [{ start: at, end: at, text: `\n${ind}${op.key}: ${value},` }],
          check
        );
      }
      const at = last.propRange[1];
      return openingTagOutcome(
        s,
        n,
        [{ start: at, end: at, text: `,\n${ind}${op.key}: ${value}` }],
        check
      );
    }
    const at = trailingComma
      ? last.propRange[1] + trailingComma[0].length
      : last.propRange[1];
    const text = trailingComma
      ? ` ${op.key}: ${value},`
      : `, ${op.key}: ${value}`;
    return openingTagOutcome(s, n, [{ start: at, end: at, text }], check);
  }
  return openingTagOutcome(
    s,
    n,
    addAttr(src, n, `style={{ ${op.key}: ${value} }}`),
    check
  );
}

// --- structure -------------------------------------------------------------

/** Where a new child goes at `index` among `kids` (the parent's children, minus a moving node). */
function insertionPlan(
  src: string,
  parent: IElement,
  kids: readonly INode[],
  index: number
) {
  if (parent.selfClosing || parent.closeStart === null) {
    throw new Refused(`<${parent.tag || "fragment"}> has no children slot`);
  }
  const prev = index > 0 ? kids[index - 1] : undefined;
  const next = kids[index];
  const at = prev ? prev.outer[1] : parent.openEnd;
  const inline = (prev && isText(prev)) || (next && isText(next));
  if (inline) {
    return { at, gap: "", indent: "", trail: "" };
  }
  const sibling = next ?? prev;
  const indent = sibling
    ? indentOf(src, sibling.outer[0])
    : `${indentOf(src, parent.range[0])}  `;
  // Follow the file's blank-line convention between siblings.
  const ref = next
    ? src.slice(at, next.outer[0])
    : prev
      ? src.slice(prev.outer[1], parent.closeStart)
      : "";
  const blank = next ? /\n[ \t]*\n/.test(ref) : false;
  const gap = `${blank ? "\n\n" : "\n"}${indent}`;
  const emptySingleLine =
    kids.length === 0 &&
    !src.slice(parent.openEnd, parent.closeStart).includes("\n");
  const trail = emptySingleLine ? `\n${indentOf(src, parent.range[0])}` : "";
  return { at, gap, indent, trail };
}

const reindent = (text: string, from: string, to: string) =>
  text
    .split("\n")
    .map((l, i) => {
      if (i === 0) {
        return l;
      }
      if (l.startsWith(from)) {
        return to + l.slice(from.length);
      }
      return l.trimStart() ? to + l.trimStart() : l;
    })
    .join("\n");

const PALETTE: Record<
  string,
  { name: string; make: (cls?: string) => string }
> = {
  Text: {
    name: "Text",
    make: (cls) => paletteText(cls),
  },
  Heading: {
    name: "Heading",
    make: () => `<Heading as="h2">New heading</Heading>`,
  },
  Button: {
    name: "Button",
    make: () =>
      `<Button\n  href="https://example.com"\n  style={{ backgroundColor: "#f97316", color: "#ffffff", padding: "12px 20px" }}\n>\n  Button\n</Button>`,
  },
  Image: {
    name: "Img",
    make: () =>
      `<Img src="https://placehold.co/560x200/png" alt="" width="560" />`,
  },
  Divider: { name: "Hr", make: () => "<Hr />" },
  Section: {
    name: "Section",
    make: (cls) => `<Section>\n  ${paletteText(cls)}\n</Section>`,
  },
};

/** The text a palette Text starts with; `setColumns` reads a Column holding only this as empty. */
const PLACEHOLDER = "New paragraph";
const paletteText = (cls?: string) =>
  `<Text${cls ? ` className="${cls}"` : ""}>${PLACEHOLDER}</Text>`;

function importsRegion(tree: EntryTree): [number, number] | null {
  const imports = tree.file.ast.program.body.filter(
    (n) => n.type === "ImportDeclaration"
  );
  const first = imports[0];
  const last = imports.at(-1);
  if (!(first && last)) {
    return null;
  }
  return [first.start ?? 0, last.end ?? 0];
}

/** One patch adding every missing one of `names` to the @react-email/components import. */
function ensureImports(tree: EntryTree, names: readonly string[]): Patch[] {
  const src = tree.file.source;
  const body = tree.file.ast.program.body;
  const imp = body.find(
    (n) =>
      n.type === "ImportDeclaration" &&
      n.source.value === "@react-email/components" &&
      n.importKind !== "type"
  );
  const have = new Set(
    imp?.type === "ImportDeclaration"
      ? imp.specifiers.map((sp) => sp.local.name)
      : []
  );
  const missing = [...new Set(names)].filter((x) => !have.has(x));
  if (missing.length === 0) {
    return [];
  }
  if (imp?.type === "ImportDeclaration") {
    const last = imp.specifiers.at(-1);
    if (!last || last.type !== "ImportSpecifier") {
      throw new Refused(
        "the @react-email/components import has no named specifiers to extend"
      );
    }
    const lastEnd = last.end ?? 0;
    if (src.slice(imp.start ?? 0, imp.end ?? 0).includes("\n")) {
      const comma = src[lastEnd] === ",";
      const ind = indentOf(src, last.start ?? 0);
      return comma
        ? [
            {
              start: lastEnd + 1,
              end: lastEnd + 1,
              text: missing.map((x) => `\n${ind}${x},`).join(""),
            },
          ]
        : [
            {
              start: lastEnd,
              end: lastEnd,
              text: `,\n${ind}${missing.join(`,\n${ind}`)}`,
            },
          ];
    }
    return [{ start: lastEnd, end: lastEnd, text: `, ${missing.join(", ")}` }];
  }
  const region = importsRegion(tree);
  if (!region) {
    throw new Refused(
      "the template has no imports to extend; add the component with replaceSource"
    );
  }
  return [
    {
      start: region[1],
      end: region[1],
      text: `\nimport { ${missing.join(", ")} } from "@react-email/components";`,
    },
  ];
}

/** The child of the parent at `parentPos` that the inserted span `[from, to)` produced. */
function childIndexAt(
  next: TreeIndex,
  parentPos: number,
  from: number,
  to: number,
  nodeStart: number
): { parent: IElement; index: number; child: INode } {
  const parent = next.byStart.get(parentPos);
  if (!(parent && isElement(parent))) {
    throw new Refused("internal: parent not found after the edit");
  }
  let index = parent.children.findIndex(
    (c) => c.outer[0] >= from && c.outer[0] < to
  );
  if (index === -1) {
    index = parent.children.findIndex(
      (c) => c.outer[0] <= nodeStart && nodeStart < c.outer[1]
    );
  }
  if (index === -1) {
    throw new Refused("internal: inserted node not found after the edit");
  }
  return { parent, index, child: parent.children[index] as INode };
}

/** Inserted text `gap + body + trail` at `at`: the node starts after the gap. */
function insertionOutcome(
  s: Session,
  parent: IElement,
  at: number,
  gap: string,
  body: string,
  trail: string,
  extra: Patch[],
  expectedKids: number
): OpOutcome {
  const src = s.source;
  const parentPos = parent.outer[0];
  const ins: Patch = { start: at, end: at, text: gap + body + trail };
  const patches = [...extra, ins];
  const oldImports = extra.length > 0 ? importsRegion(s.cur.tree) : null;
  const oldImportsText = oldImports
    ? src.slice(oldImports[0], oldImports[1])
    : null;
  const locate = (next: TreeIndex) => {
    const insStart = newStartOf(patches, ins);
    const found = childIndexAt(
      next,
      mapPos(extra, parentPos) as number,
      insStart,
      insStart + ins.text.length,
      insStart + gap.length
    );
    if (found.parent.children.length !== expectedKids) {
      throw new Refused("the inserted source did not parse as one child");
    }
    // Offsets from the child's outer range to the inserted span; negative when
    // a JSX text child's outer whitespace reaches past the span.
    const before = found.child.outer[0] - insStart;
    const after = insStart + ins.text.length - found.child.outer[1];
    if (!within(found.child, insStart, insStart + ins.text.length)) {
      throw new Refused("the inserted source merged with a neighbour");
    }
    return { ...found, before, after };
  };
  return {
    file: s.entry,
    patches,
    validate: (next) => {
      locate(next);
    },
    inverse: (next) => {
      const { child, before, after } = locate(next);
      const out: InternalOp[] = [{ op: "remove", id: child.id, before, after }];
      if (oldImportsText !== null) {
        out.push({ op: "restoreImports", source: oldImportsText });
      }
      return out;
    },
  };
}

function insert(s: Session, op: Extract<Op, { op: "insert" }>): OpOutcome {
  const parent = s.resolveElement(op.parentId);
  const index = s.resolveIndex(op.parentId, op.index, null);
  const src = s.source;
  const plan = insertionPlan(src, parent, parent.children, index);
  let snippet: string;
  let extra: Patch[] = [];
  if ("palette" in op.node) {
    const sib = parent.children.find((c) => isElement(c) && c.tag === "Text") as
      | IElement
      | undefined;
    const cls = sib?.props.find(
      (p) => p.name === "className" && p.kind === "literal"
    );
    const textCls =
      cls?.kind === "literal" && typeof cls.value === "string"
        ? cls.value
        : undefined;
    if (op.node.palette === "Columns") {
      const count = op.node.count;
      snippet = rowSource(
        Array.from({ length: count }, () => `${equalWidth(count)}%`),
        {
          asClass: columnsUseClassWidth(s),
          stack: canStackIn(s, parent),
          textCls,
        }
      );
      extra = ensureImports(s.cur.tree, ["Row", "Column", "Text"]);
    } else {
      const item = PALETTE[op.node.palette] as (typeof PALETTE)[string];
      snippet = item.make(textCls);
      extra = ensureImports(s.cur.tree, [
        item.name,
        ...(item.name === "Section" ? ["Text"] : []),
      ]);
    }
  } else {
    const source = s.resolveElement(op.node.cloneOf);
    const raw = src.slice(source.outer[0], source.outer[1]);
    if (op.node.text === undefined) {
      snippet = reindent(raw, indentOf(src, source.outer[0]), "");
    } else {
      const only =
        source.children.length === 1 ? source.children[0] : undefined;
      if (!(only && isText(only))) {
        throw new Refused(
          `<${source.tag}> has no single text child to replace in the clone`
        );
      }
      const jsx = jsxText(op.node.text);
      let body =
        jsx !== null && jsxValue(jsx) === op.node.text
          ? jsx
          : `{${JSON.stringify(op.node.text)}}`;
      if (only.form === "braced") {
        // The literal range of `{"..."}` text is the string inside the braces.
        body = JSON.stringify(op.node.text);
      }
      const rel0 = only.litRange[0] - source.outer[0];
      const rel1 = only.litRange[1] - source.outer[0];
      snippet = reindent(
        raw.slice(0, rel0) + body + raw.slice(rel1),
        indentOf(src, source.outer[0]),
        ""
      );
    }
  }
  const body = plan.indent
    ? snippet
        .split("\n")
        .map((l, i) => (i === 0 || !l ? l : plan.indent + l))
        .join("\n")
    : snippet;
  return insertionOutcome(
    s,
    parent,
    plan.at,
    plan.gap,
    body,
    plan.trail,
    extra,
    parent.children.length + 1
  );
}

// --- columns ---------------------------------------------------------------

/** Equal share of 100 for `count` Columns, to two decimals (33.33 for three). */
const equalWidth = (count: number) => Math.round(10_000 / count) / 100;

const WIDTH_TOKEN = tailwindRewrite("width", "1px")?.existing as RegExp;

/** True when `n` is the react-email component `name`, whatever the template calls it locally. */
function isReactEmail(s: Session, n: IElement, name: string): boolean {
  return n.origin === "react-email" && allowlistTag(s, n) === name;
}

/** JSX whitespace: NBSP and `{" "}` are content. */
const ASCII_SPACE = /^[ \t\r\n]*$/;

const isAsciiSpace = (c: number) =>
  c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d;

/** Trims ASCII whitespace only (not U+00A0), in linear time. */
function trimAsciiWhitespace(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && isAsciiSpace(s.charCodeAt(start))) {
    start += 1;
  }
  while (end > start && isAsciiSpace(s.charCodeAt(end - 1))) {
    end -= 1;
  }
  return s.slice(start, end);
}

/** True when any Column in the entry already writes its width as a Tailwind class. */
function columnsUseClassWidth(s: Session): boolean {
  for (const n of s.cur.byStart.values()) {
    if (isElement(n) && isReactEmail(s, n, "Column")) {
      const c = n.props.find((p) => p.name === "className");
      if (
        c?.kind === "literal" &&
        typeof c.value === "string" &&
        c.value.length <= MAX_CLASS_LENGTH &&
        c.value.search(WIDTH_TOKEN) !== -1
      ) {
        return true;
      }
    }
  }
  return false;
}

type StackView = StackNode & { node: INode };

/** `n` as the stack rules read it: a renamed React Email element isn't one to them. */
function stackView(s: Session, n: INode): StackView {
  if (!isElement(n)) {
    return { node: n, kind: n.kind };
  }
  const renamed = allowlistTag(s, n) !== n.tag;
  return {
    node: n,
    kind: n.kind,
    tag: n.tag,
    origin: renamed ? "unknown" : n.origin,
  };
}

/** Whether Columns inside `parent` can take the stack-on-phones classes. */
function canStackIn(s: Session, parent: IElement): boolean {
  const ancestors: StackView[] = [];
  for (let n: IElement | undefined = parent; n; n = s.cur.parent.get(n)) {
    ancestors.push(stackView(s, n));
  }
  return placeCanStack(ancestors, (v) =>
    v.node.children.map((c) => stackView(s, c))
  ).ok;
}

type ColumnStyle = {
  /** The width is written as a class, else inline. */
  asClass: boolean;
  /** The Column stacks on phones. */
  stack: boolean;
  textCls?: string;
};

/** A `<Column>` holding one palette Text, its width written as a class or inline. */
function columnSource(width: string, how: ColumnStyle) {
  const { asClass, stack, textCls } = how;
  const classes = [
    ...(asClass ? [`w-[${width}]`] : []),
    ...(stack ? [STACK_CLASS_NAME] : []),
  ].join(" ");
  const attrs = [
    ...(classes ? [`className="${classes}"`] : []),
    ...(asClass ? [] : [`style={{ width: "${width}" }}`]),
  ].join(" ");
  return `<Column ${attrs}>\n  ${paletteText(textCls)}\n</Column>`;
}

/** A `<Row>` of Columns with the given widths (percent strings). */
function rowSource(widths: string[], how: ColumnStyle) {
  const cols = widths
    .map((w) =>
      columnSource(w, how)
        .split("\n")
        .map((l) => `  ${l}`)
        .join("\n")
    )
    .join("\n");
  return `<Row>\n${cols}\n</Row>`;
}

/**
 * A Column is empty when its inner source, minus ASCII whitespace, is nothing
 * or exactly one palette Text: `paletteText` with no class, or with the class
 * of a Text beside the Row (the class `insert` copied). Read from the raw
 * source, so `&nbsp;`, `{" "}` and `{/* comments *\/}` count as content, and a
 * placeholder restyled afterwards does too.
 */
function columnIsEmpty(
  src: string,
  col: IElement,
  textClasses: readonly string[]
): boolean {
  if (col.closeStart === null) {
    return true;
  }
  const inner = trimAsciiWhitespace(src.slice(col.openEnd, col.closeStart));
  return (
    inner === "" ||
    inner === paletteText() ||
    textClasses.some((c) => inner === paletteText(c))
  );
}

function setColumns(
  s: Session,
  op: { id: string; widths: number[] }
): InternalOp[] {
  const { widths } = op;
  if (widths.reduce((a, b) => a + b, 0) !== 100) {
    throw new Refused("setColumns: widths must sum to 100");
  }
  const row0 = s.resolveElement(op.id);
  if (!isReactEmail(s, row0, "Row")) {
    throw new Refused(`setColumns needs a <Row>, not <${row0.tag}>`);
  }
  const columnsOf = (): IElement[] => {
    const row = s.resolveElement(op.id);
    const cols: IElement[] = [];
    for (const c of row.children) {
      if (isElement(c) && isReactEmail(s, c, "Column")) {
        cols.push(c);
      } else if (!(isText(c) && ASCII_SPACE.test(c.value))) {
        throw new Refused(
          "the <Row> holds something other than <Column>s; edit it as code"
        );
      }
    }
    return cols;
  };
  const before = s.source;
  const have = columnsOf();
  const textClasses: string[] = [];
  const beside = s.cur.parent.get(row0);
  for (const c of beside?.children ?? []) {
    if (isElement(c) && c.tag === "Text") {
      const cl = c.props.find((p) => p.name === "className");
      if (cl?.kind === "literal" && typeof cl.value === "string") {
        textClasses.push(cl.value);
      }
    }
  }
  for (const col of have.slice(widths.length)) {
    if (!columnIsEmpty(before, col, textClasses)) {
      throw new Refused(
        "a Column that would be removed has content; move or remove its blocks first"
      );
    }
  }
  const asClass = columnsUseClassWidth(s);
  // Added Columns stack with their Row; an empty Row goes by what an insert does.
  const stack =
    have.length === 0
      ? canStackIn(s, row0)
      : stackState(have.map((c) => ({ kind: c.kind, props: c.props }))) ===
        "on";
  const pct = (i: number) => `${widths[i]}%`;
  for (let i = 0; i < Math.min(have.length, widths.length); i++) {
    const col = (columnsOf() as IElement[])[i] as IElement;
    s.commit(styleOutcome(s, col, { key: "width", value: pct(i) }));
  }
  // Trailing Columns, last first so each index stays put.
  for (let i = have.length - 1; i >= widths.length; i--) {
    const col = columnsOf()[i] as IElement;
    const r = removalOf(s, col);
    const kids = r.parent.children.length;
    const parentPos = r.parent.outer[0];
    s.commit({
      file: s.entry,
      patches: [{ start: r.start, end: r.end, text: "" }],
      dead: [col],
      validate: (next) => {
        const p = next.byStart.get(parentPos);
        if (!(p && isElement(p) && p.children.length === kids - 1)) {
          throw new Refused("removing the Column changed its siblings");
        }
      },
      inverse: () => [],
    });
  }
  if (widths.length > have.length) {
    const textCls = textClasses[0];
    for (let i = have.length; i < widths.length; i++) {
      const row = s.resolveElement(op.id);
      const plan = insertionPlan(
        s.source,
        row,
        row.children,
        row.children.length
      );
      const snippet = columnSource(pct(i), { asClass, stack, textCls });
      const body = plan.indent
        ? snippet
            .split("\n")
            .map((l, k) => (k === 0 || !l ? l : plan.indent + l))
            .join("\n")
        : snippet;
      s.commit(
        insertionOutcome(
          s,
          row,
          plan.at,
          plan.gap,
          body,
          plan.trail,
          ensureImports(s.cur.tree, ["Column", "Text"]),
          row.children.length + 1
        )
      );
    }
  }
  return [{ op: "replaceSource", path: s.entry, text: before }];
}

/** The removal range for a node: the node plus the whitespace line break before it. */
function removalOf(
  s: Session,
  n: INode
): { start: number; end: number; parent: IElement; index: number } {
  const parent = s.cur.parent.get(n);
  if (!parent) {
    throw new Refused("the root element can't be removed or moved");
  }
  const src = s.source;
  const index = parent.children.indexOf(n);
  const prev = index > 0 ? parent.children[index - 1] : undefined;
  const boundary = prev ? prev.outer[1] : parent.openEnd;
  let start = n.outer[0];
  while (start > boundary && /[ \t\r\n]/.test(src[start - 1] as string)) {
    start -= 1;
  }
  if (!src.slice(start, n.outer[0]).includes("\n")) {
    start = n.outer[0];
  }
  return { start, end: n.outer[1], parent, index };
}

/**
 * The fixed point a restored child is placed after: the previous sibling's
 * end (for JSX text, the end of its content, since its trailing whitespace
 * grows and shrinks with its neighbours), or the parent's opening tag.
 */
function anchorOf(parent: IElement, index: number): number {
  const prev = index > 0 ? parent.children[index - 1] : undefined;
  if (!prev) {
    return parent.openEnd;
  }
  return isText(prev) && prev.form === "jsx" ? prev.litRange[1] : prev.outer[1];
}

function remove(
  s: Session,
  op: { id: string; before?: number; after?: number }
): OpOutcome {
  const n = s.resolve(op.id);
  const r = removalOf(s, n);
  const src = s.source;
  let { start, end } = r;
  if (op.before !== undefined && op.after !== undefined) {
    start = n.outer[0] - op.before;
    end = n.outer[1] + op.after;
    const [cs, ce] = contentSpan(n);
    if (
      start < 0 ||
      end > src.length ||
      start > cs ||
      end < ce ||
      !WHITESPACE_ONLY.test(src.slice(start, cs) + src.slice(ce, end))
    ) {
      throw new Refused(
        "remove extents must cover the node and whitespace only"
      );
    }
  }
  const parentPos = r.parent.outer[0];
  const removed = src.slice(start, end);
  const kids = r.parent.children.length;
  return {
    file: s.entry,
    patches: [{ start, end, text: "" }],
    dead: [n],
    validate: (next) => {
      const p = next.byStart.get(parentPos);
      if (!(p && isElement(p) && p.children.length === kids - 1)) {
        throw new Refused(
          "removing the node changed its siblings; edit it as code"
        );
      }
    },
    inverse: (next) => {
      const p = next.byStart.get(parentPos) as IElement;
      return [
        {
          op: "restoreNode",
          parentId: p.id,
          index: r.index,
          source: removed,
          offset: start - anchorOf(p, r.index),
        },
      ];
    },
  };
}

function restoreNode(
  s: Session,
  op: Extract<InternalOp, { op: "restoreNode" }>
): OpOutcome {
  const parent = s.resolveElement(op.parentId);
  if (op.index > parent.children.length) {
    throw new Refused(`index ${op.index} is past the end of "${op.parentId}"`);
  }
  const at = anchorOf(parent, op.index) + op.offset;
  const limit = parent.children[op.index]?.outer[0] ?? parent.closeStart ?? -1;
  if (at > limit) {
    throw new Refused("restoreNode offset crosses a sibling");
  }
  const lead = leadingRun(op.source, " \t\r\n");
  return insertionOutcome(
    s,
    parent,
    at,
    op.source.slice(0, lead),
    op.source.slice(lead),
    "",
    [],
    parent.children.length + 1
  );
}

function move(s: Session, op: Extract<Op, { op: "move" }>): OpOutcome {
  const n = s.resolve(op.id);
  const target = s.resolveElement(op.parentId);
  let inside = false;
  walk(n, (x) => {
    if (x === target) {
      inside = true;
    }
  });
  if (inside) {
    throw new Refused("can't move a node into itself or its own subtree");
  }
  const src = s.source;
  const r = removalOf(s, n);
  const kids = target.children.filter((c) => c !== n);
  const index = s.resolveIndex(op.parentId, op.index, n);
  const plan = insertionPlan(src, target, kids, index);
  const raw = src.slice(n.outer[0], n.outer[1]);
  const body = plan.indent
    ? reindent(raw, indentOf(src, n.outer[0]), plan.indent)
    : raw;
  const removal: Patch = { start: r.start, end: r.end, text: "" };
  const ins: Patch = {
    start: plan.at,
    end: plan.at,
    text: plan.gap + body + plan.trail,
  };
  const patches = [removal, ins];
  const insStart = newStartOf(patches, ins);
  const newStart = insStart + plan.gap.length;
  const removed = src.slice(r.start, r.end);
  const oldParentPos = r.parent.outer[0];
  const oldKids = r.parent.children.length;
  // Step 2 of the inverse addresses the source with only the removal applied.
  // Taking the node out must leave its siblings as they were (an inline node
  // between two text runs would merge them).
  const removedSource = applyPatches(src, [removal]);
  s.charge(removedSource);
  const removedOnly = indexTree(
    parseEntryTree(s.files, s.entry, removedSource, false)
  );
  const oldParentAfter = removedOnly.byStart.get(
    mapPos([removal], oldParentPos) as number
  );
  if (
    !(
      oldParentAfter &&
      isElement(oldParentAfter) &&
      oldParentAfter.children.length === oldKids - 1
    )
  ) {
    throw new Refused(
      "taking the node out changes its siblings; move it as code"
    );
  }
  const targetPos = target.outer[0];
  const targetKids = target === r.parent ? oldKids : target.children.length + 1;
  return {
    file: s.entry,
    patches,
    moved: { node: n, newStart },
    validate: (next) => {
      const t = next.byStart.get(mapPos(patches, targetPos) as number);
      const moved = textAround(next, newStart);
      const merged = !(
        moved && within(moved, insStart, insStart + ins.text.length)
      );
      if (merged || !(t && isElement(t) && t.children.length === targetKids)) {
        throw new Refused(
          "the moved node merges with its new siblings; move it as code"
        );
      }
    },
    inverse: (next) => {
      const moved = textAround(next, newStart) as INode;
      return [
        {
          op: "remove",
          id: moved.id,
          before: moved.outer[0] - insStart,
          after: insStart + ins.text.length - moved.outer[1],
        },
        {
          op: "restoreNode",
          parentId: oldParentAfter.id,
          index: r.index,
          source: removed,
          offset: r.start - anchorOf(oldParentAfter, r.index),
        },
      ];
    },
  };
}

function restoreOpeningTag(
  s: Session,
  op: Extract<InternalOp, { op: "restoreOpeningTag" }>
): OpOutcome {
  const n = s.resolveElement(op.id);
  const kids = n.children.length;
  return openingTagOutcome(
    s,
    n,
    [{ start: n.range[0], end: n.openEnd, text: op.source }],
    (el) => el.children.length === kids && el.selfClosing === n.selfClosing
  );
}

function restoreImports(
  s: Session,
  op: Extract<InternalOp, { op: "restoreImports" }>
): OpOutcome {
  const region = importsRegion(s.cur.tree);
  if (!region) {
    throw new Refused("the template has no imports");
  }
  const old = s.source.slice(region[0], region[1]);
  return {
    file: s.entry,
    patches: [{ start: region[0], end: region[1], text: op.source }],
    inverse: () => [{ op: "restoreImports", source: old }],
  };
}

/**
 * Replace the children of `n` (`[openEnd, closeStart)`), plus `extra` patches
 * before it (imports). The inverse is `restoreChildren` of the old bytes, and
 * `restoreImports` when `oldImports` is given. The element keeps its id: an id
 * is its path plus a hash of its tag and literal props. Every child is dead
 * afterwards: addressing one in the same list is refused.
 */
function childrenOutcome(
  s: Session,
  n: IElement,
  text: string,
  extra: Patch[],
  oldImports: string | null
): OpOutcome {
  if (n.closeStart === null) {
    throw new Refused(`<${n.tag}> is self-closing; it has no children`);
  }
  const src = s.source;
  const oldChildren = src.slice(n.openEnd, n.closeStart);
  const oldOpen = src.slice(n.range[0], n.openEnd);
  const pos = n.outer[0];
  const patches: Patch[] = [
    ...extra,
    { start: n.openEnd, end: n.closeStart, text },
  ];
  const newPos = mapPos(extra, pos) as number;
  const delta = text.length - oldChildren.length;
  const at = (next: TreeIndex): IElement => {
    const el = next.byStart.get(newPos);
    if (
      !(
        el &&
        isElement(el) &&
        el.tag === n.tag &&
        el.closeStart !== null &&
        next.tree.file.source.slice(el.range[0], el.openEnd) === oldOpen &&
        el.range[1] - el.range[0] === n.range[1] - n.range[0] + delta
      )
    ) {
      throw new Refused("the new children changed the element's own tag");
    }
    return el;
  };
  return {
    file: s.entry,
    patches,
    dead: n.children,
    validate: (next) => {
      at(next);
    },
    inverse: (next) => {
      const out: InternalOp[] = [
        { op: "restoreChildren", id: at(next).id, source: oldChildren },
      ];
      if (oldImports !== null) {
        out.push({ op: "restoreImports", source: oldImports });
      }
      return out;
    },
  };
}

function restoreChildren(
  s: Session,
  op: Extract<InternalOp, { op: "restoreChildren" }>
): OpOutcome {
  return childrenOutcome(s, s.resolveElement(op.id), op.source, [], null);
}

/** `setInline`: the planner's new children for the block, and the imports it needed. */
function setInlineOp(
  s: Session,
  op: Extract<Op, { op: "setInline" }>
): OpOutcome {
  const n = s.resolveElement(op.id);
  const src = s.source;
  if (n.isFragment || n.selfClosing || n.closeStart === null) {
    throw new Refused(
      `<${n.tag || "fragment"}> has no children to edit as rich text`
    );
  }
  // Keys address the children as the list found them: an earlier edit inside this block would shift them.
  const was = s.baseNode(op.id);
  if (
    was &&
    isElement(was.node) &&
    was.node.closeStart !== null &&
    was.source.slice(was.node.openEnd, was.node.closeStart) !==
      src.slice(n.openEnd, n.closeStart)
  ) {
    throw new Refused(
      "the block's children were already edited earlier in this list; send this setInline in its own apply"
    );
  }
  // Analysing the block walks the whole template, even when nothing changes: charge it like a parse.
  s.charge(src);
  let plan: ReturnType<typeof planInline>;
  try {
    plan = planInline(s.cur.tree, n, op.runs as InlineRun[], {
      parseNext: (source) => {
        s.charge(source);
        return parseEntryTree(s.files, s.entry, source, false);
      },
      ensureImport: (doc, name) => ensureImports(doc, [name]),
    });
  } catch (err) {
    if (err instanceof InlineRefused) {
      throw new Refused(err.message);
    }
    throw err;
  }
  const blk = elementAt(plan.next, plan.blockStart);
  if (plan.noop) {
    return { file: s.entry, patches: [], inverse: () => [] };
  }
  if (!blk || blk.closeStart === null) {
    throw new Refused("internal: the edited block can't be found again");
  }
  const text = plan.next.file.source.slice(blk.openEnd, blk.closeStart);
  const outcome = childrenOutcome(
    s,
    n,
    text,
    plan.importPatches,
    plan.importPatches.length > 0
      ? (() => {
          const r = importsRegion(s.cur.tree);
          return r ? src.slice(r[0], r[1]) : null;
        })()
      : null
  );
  // Exactness: the edit may touch the block's children and the imports only.
  if (applyInlinePatches(src, outcome.patches) !== plan.next.file.source) {
    throw new Refused(
      "internal: the edit reached outside the block's children"
    );
  }
  return outcome;
}

// ---------------------------------------------------------------------------

function runOp(s: Session, op: AnyOp): InternalOp[] {
  switch (op.op) {
    case "setText":
      return s.commit(setText(s, op));
    case "setProp": {
      const n = s.resolveElement(op.id);
      if (n.kind === "libraryComponent") {
        throw new Refused(
          `<${n.tag}> is a library component; use setComponentProp`
        );
      }
      const removed =
        op.name === "className" && op.value === null
          ? removeClassName(s, n)
          : null;
      return s.commit(removed ?? setPropOn(s, n, op.name, op.value));
    }
    case "setComponentProp": {
      const n = s.resolveElement(op.id);
      if (n.kind !== "libraryComponent") {
        throw new Refused(`<${n.tag}> is not a library component; use setProp`);
      }
      return s.commit(setPropOn(s, n, op.name, op.value));
    }
    case "setStyle":
      return s.commit(setStyle(s, op));
    case "setColumns":
      return setColumns(s, op);
    case "insert":
      return s.commit(insert(s, op));
    case "remove":
      return s.commit(remove(s, op));
    case "move":
      return s.commit(move(s, op));
    case "restoreNode":
      return s.commit(restoreNode(s, op));
    case "restoreOpeningTag":
      return s.commit(restoreOpeningTag(s, op));
    case "restoreImports":
      return s.commit(restoreImports(s, op));
    case "setInline":
      return s.commit(setInlineOp(s, op));
    case "restoreChildren":
      return s.commit(restoreChildren(s, op));
    case "replaceSource": {
      if (!Object.hasOwn(s.files, op.path)) {
        throw new Refused(
          `replaceSource: "${op.path}" is not in the module set`
        );
      }
      // Only files bundleHash covered: the input's entry and import closure.
      if (!s.closure.has(op.path)) {
        throw new Refused(
          `replaceSource: "${op.path}" is not the entry or a file it imports`
        );
      }
      if (op.text.length > LIMITS.sourceBytes) {
        throw new Refused(
          `replaceSource: the text is over ${LIMITS.sourceBytes} characters`
        );
      }
      s.charge(op.text);
      parseTsx(op.text, op.path);
      const old = s.files[op.path] as string;
      s.replaceFile(op.path, op.text);
      return [{ op: "replaceSource", path: op.path, text: old }];
    }
    default:
      throw new Refused(`unknown op ${(op as { op: string }).op}`);
  }
}

const anyOpSchema = internalOpSchema.or(opSchema);

/**
 * Apply ops to a module set. Every op is turned into text patches on the
 * current source and the entry is re-parsed after each one.
 *
 * Addressing: every id and index in a public op set refers to `moduleSet`
 * (the bundle `bundleHash` names), even after earlier ops in the same set
 * changed it. Throws `StaleOpError` when the bundle hash or an id doesn't
 * match, `OpError` when an op can't be applied, `TemplateParseError` when a
 * file doesn't parse.
 */
export function apply(
  moduleSet: ModuleSet,
  ops: readonly unknown[],
  options: ApplyOptions
): ApplyResult {
  if (ops.length > LIMITS.opsPerApply) {
    throw new OpError(
      `more than ${LIMITS.opsPerApply} ops in one apply`,
      LIMITS.opsPerApply
    );
  }
  const parsedOps = ops.map((raw, i) => {
    const result = (options.allowInternal ? anyOpSchema : opSchema).safeParse(
      raw
    );
    if (!result.success) {
      throw new OpError(
        `op ${i} is invalid: ${result.error.issues.map((x) => x.message).join("; ")}`,
        i
      );
    }
    return result.data as AnyOp;
  });
  const current = computeBundleHash(moduleSet);
  if (current !== options.bundleHash) {
    throw new StaleOpError(
      "bundleHash",
      `bundleHash ${options.bundleHash} is stale; the module set is at ${current}`
    );
  }
  const session = new Session(moduleSet);
  const inverses: InternalOp[][] = [];
  parsedOps.forEach((op, i) => {
    if (options.allowInternal) {
      session.rebase();
    }
    try {
      inverses.push(runOp(session, op));
    } catch (err) {
      if (err instanceof Refused) {
        throw new OpError(`op ${i} (${op.op}): ${err.message}`, i);
      }
      if (err instanceof StaleOpError) {
        throw new StaleOpError(
          err.reason,
          `op ${i} (${op.op}): ${err.message}`,
          i
        );
      }
      throw err;
    }
  });
  const diffs: FileDiff[] = [];
  for (const path of Object.keys(session.files)) {
    const before = moduleSet.files[path] as string;
    const after = session.files[path] as string;
    if (before !== after) {
      diffs.push({
        path,
        patch: patchFor(path, before, after),
      });
    }
  }
  return {
    moduleSet: { entry: moduleSet.entry, files: session.files },
    diffs,
    inverse: inverses.reverse().flat(),
  };
}

/**
 * Myers' diff costs O(size x edits), which a large replaceSource makes
 * quadratic (a 60k-character rewrite ran past two minutes). Past
 * `MAX_EDIT_LENGTH` edits the patch is the whole file, removed and re-added:
 * the same text a full diff would apply, without the search.
 */
const MAX_EDIT_LENGTH = 2000;

function patchFor(path: string, before: string, after: string): string {
  return (
    createTwoFilesPatch(`a/${path}`, `b/${path}`, before, after, "", "", {
      context: 3,
      maxEditLength: MAX_EDIT_LENGTH,
    }) ?? wholeFilePatch(path, before, after)
  );
}

function patchLines(text: string, sign: "-" | "+"): string[] {
  if (text === "") {
    return [];
  }
  const lines = text.split("\n");
  const eol = lines.at(-1) === "";
  if (eol) {
    lines.pop();
  }
  const out = lines.map((l) => sign + l);
  if (!eol) {
    out.push("\\ No newline at end of file");
  }
  return out;
}

/** `createTwoFilesPatch`'s output for a diff that replaces every line. */
function wholeFilePatch(path: string, before: string, after: string): string {
  const removed = patchLines(before, "-");
  const added = patchLines(after, "+");
  const count = (lines: string[]) =>
    lines.filter((l) => !l.startsWith("\\")).length;
  const range = (n: number) => `${n === 0 ? 0 : 1},${n}`;
  return [
    "===================================================================",
    `--- a/${path}\t`,
    `+++ b/${path}\t`,
    `@@ -${range(count(removed))} +${range(count(added))} @@`,
    ...removed,
    ...added,
    "",
  ].join("\n");
}
