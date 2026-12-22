// biome-ignore-all lint/style/useForOf: template arrays are walked by index, so no Array.prototype iterator is looked up on them.
// Symbolic mode's emitter: conditionals on a template variable become
// handlebars blocks, and `build()` in interpreter.ts has every symbolic value
// (values.ts `SymbolicInfo`) written out before React sees it. A template's
// own components receive the values themselves.
//
//   x ? A : B            {{#if x}}A{{else}}B{{/if}}
//   x && A               {{#if x}}A{{/if}}
//   x || A, x ?? A       {{#if x}}{{x}}{{else}}A{{/if}}
//   !x ? A : B, !x && A  the same, branches swapped
//
// React puts `<!-- -->` between adjacent text children, so a conditional
// whose branches are all text is one string (`TextBlockInfo`). One with
// elements stays opaque (`ElementBlockInfo`) until it is the child of an HTML
// tag or React Email component, so its open, else and close tags always share
// a parent, whatever a library component does with its children.
import { Fragment } from "react";
import {
  MAX_OPEN_BLOCKS,
  type OpenBlock,
  scanHandlebars,
} from "./handlebars-rule";
import {
  capString,
  ELEMENTS,
  isRecord,
  nullObject,
  type SymbolicInfo,
  symbolicInfo,
  symbolicValue,
  type TextBlockInfo,
  toStr,
  Unsupported,
  type VarInfo,
  varText,
} from "./values";

/** What the emitter needs from the runtime: work accounting. */
export type Work = { tick(): void; charge(units: number): void };

const ELSE = "{{else}}";
const END = "{{/if}}";
const openTag = (name: string) => `{{#if ${name}}}`;

function checkDepth(depth: number): void {
  if (depth > 32) {
    throw new Unsupported("value nested too deeply");
  }
}

// ---------------------------------------------------------------------------
// Building a conditional.

/** Refuse a test the handlebars rule can't carry, before its branches run. */
export function checkTest(test: VarInfo): void {
  // The SES transform flattens `{{a.b}}` but not `{{#if a.b}}`, so a dotted
  // condition would always be false (handlebars-rule.ts).
  if (test.name.includes(".")) {
    throw new Unsupported("conditions on a dotted variable aren't supported");
  }
  if (!/^\w+$/.test(test.name)) {
    throw new Unsupported("a condition needs a variable with a plain name");
  }
}

/** Refuse hand-written tags that would close or split the engine's own block. */
function checkTags(rt: Work, text: string, open: OpenBlock[]): void {
  rt.charge(text.length);
  const { problem } = scanHandlebars(text, open, 0, "source");
  if (problem !== null) {
    throw new Unsupported(`in a conditional branch: ${problem}`);
  }
}

type TextBranch = Omit<TextBlockInfo, "kind">;

/** A branch as text, or null when it holds elements. */
function textBranch(v: unknown): TextBranch | null {
  const plain = { depth: 0, hasNumber: false, hasBoolean: false };
  if (v === null || v === undefined) {
    return { ...plain, text: "" };
  }
  if (typeof v === "boolean") {
    return { ...plain, text: "", hasBoolean: true };
  }
  if (typeof v === "number") {
    return { ...plain, text: String(v), hasNumber: true };
  }
  if (typeof v === "string") {
    return { ...plain, text: v };
  }
  const s = symbolicInfo(v);
  if (s?.kind === "var") {
    return { ...plain, text: varText(s), hasNumber: s.mayBeNumber };
  }
  return s?.kind === "text" ? s : null;
}

/**
 * Check a branch with elements, and count the blocks nested in it. Every
 * text at the branch's own element depth is scanned with one `open` list, so
 * a block may span items but not leave the branch. Text inside an element is
 * deeper, where `verifyHtml` refuses a tag that closes a block outside.
 */
function checkBranch(
  rt: Work,
  v: unknown,
  open: OpenBlock[],
  level = 0
): number {
  rt.tick();
  checkDepth(level);
  if (typeof v === "string") {
    checkTags(rt, v, open);
    return 0;
  }
  if (typeof v === "number") {
    return 0;
  }
  const s = symbolicInfo(v);
  if (s?.kind === "text") {
    // `concat` may have joined it with hand-written tags.
    checkTags(rt, s.text, open);
  }
  if (s !== undefined) {
    return s.kind === "var" ? 0 : s.depth;
  }
  if (Array.isArray(v)) {
    let depth = 0;
    for (let i = 0; i < v.length; i++) {
      depth = Math.max(depth, checkBranch(rt, v[i], open, level + 1));
    }
    return depth;
  }
  if (typeof v === "object" && v !== null && ELEMENTS.has(v)) {
    const el = v as { type: unknown; props: { children?: unknown } };
    if (el.type === Fragment) {
      checkFragment(rt, el.props.children, open, level + 1);
    }
    return 0;
  }
  throw new Unsupported("a conditional value must be text or elements");
}

/** A fragment adds no element, so its text is at the branch's own depth. */
function checkFragment(
  rt: Work,
  children: unknown,
  open: OpenBlock[],
  level: number
): void {
  rt.tick();
  checkDepth(level);
  if (typeof children === "string") {
    checkTags(rt, children, open);
  } else if (Array.isArray(children)) {
    for (let i = 0; i < children.length; i++) {
      checkFragment(rt, children[i], open, level + 1);
    }
  } else if (
    typeof children === "object" &&
    children !== null &&
    ELEMENTS.has(children)
  ) {
    checkBranch(rt, children, open, level + 1);
  }
}

function checkClosed(open: OpenBlock[]): void {
  if (open.length > 0) {
    throw new Unsupported(
      "in a conditional branch: a handlebars block that doesn't close in it"
    );
  }
}

/** `{{#if test}}whenSet{{else}}otherwise{{/if}}`, as the value a template holds. */
export function conditional(
  rt: Work,
  test: VarInfo,
  whenSet: unknown,
  otherwise: unknown
): unknown {
  checkTest(test);
  test.shown = true;
  const a = textBranch(whenSet);
  const b = textBranch(otherwise);
  let depth = 1;
  if (a !== null && b !== null) {
    for (const branch of [a, b]) {
      const open: OpenBlock[] = [];
      checkTags(rt, branch.text, open);
      checkClosed(open);
      depth = Math.max(depth, branch.depth + 1);
    }
  } else {
    for (const branch of [whenSet, otherwise]) {
      const open: OpenBlock[] = [];
      if (!isEmpty(branch)) {
        depth = Math.max(depth, checkBranch(rt, branch, open) + 1);
      }
      checkClosed(open);
    }
  }
  if (depth > MAX_OPEN_BLOCKS) {
    throw new Unsupported(`more than ${MAX_OPEN_BLOCKS} nested conditionals`);
  }
  if (a === null || b === null) {
    return symbolicValue({
      kind: "elements",
      test: test.name,
      whenSet,
      otherwise,
      depth,
    });
  }
  const text = capString(
    openTag(test.name) + a.text + (b.text === "" ? "" : ELSE + b.text) + END
  );
  rt.charge(text.length);
  return symbolicValue({
    kind: "text",
    text,
    depth,
    hasNumber: a.hasNumber || b.hasNumber,
    hasBoolean: a.hasBoolean || b.hasBoolean,
  });
}

/** A template literal's or `+`'s operands as one string, or one text block when an operand is one. */
export function concat(rt: Work, parts: readonly unknown[]): unknown {
  let text = "";
  let depth = 0;
  for (const part of parts) {
    const s = symbolicInfo(part);
    if (s?.kind === "elements") {
      throw new Unsupported("a conditional element can't be joined with text");
    }
    if (s?.kind === "text") {
      if (s.hasBoolean) {
        throw new Unsupported(
          "a conditional joined with text can't be true or false: write the text"
        );
      }
      text += s.text;
      depth = Math.max(depth, s.depth);
    } else {
      text += toStr(part);
    }
    capString(text);
  }
  rt.charge(text.length);
  return depth === 0
    ? text
    : symbolicValue({
        kind: "text",
        text,
        depth,
        hasNumber: false,
        hasBoolean: false,
      });
}

/** `a + b` with a symbolic operand: a string concatenation, or refused. */
export function symbolicPlus(rt: Work, a: unknown, b: unknown): unknown {
  const operands = [a, b];
  // JavaScript concatenates when either operand is a string. Otherwise a
  // number (or true, false, null or undefined) would make it an addition.
  const joins = operands.some((v) => typeof v === "string");
  const adds = (s: SymbolicInfo) =>
    (s.kind === "var" && (s.mayBeNumber || s.mayBeBoolean)) ||
    (s.kind === "text" && (s.hasNumber || s.hasBoolean));
  for (const v of operands) {
    const s = symbolicInfo(v);
    const text = s === undefined ? typeof v === "string" : joins || !adds(s);
    if (!text) {
      throw new Unsupported("arithmetic on a variable isn't supported");
    }
  }
  return concat(rt, [a, b]);
}

// ---------------------------------------------------------------------------
// Writing the values out for React.

function isEmpty(v: unknown): boolean {
  return v === null || v === undefined || typeof v === "boolean" || v === "";
}

/**
 * An element's children with every symbolic value written out, as a new
 * array. A conditional's tags and branches become siblings, never merged
 * with the text next to them.
 */
export function lowerChildren(
  rt: Work,
  kids: readonly unknown[],
  depth = 0
): unknown[] {
  const out: unknown[] = [];
  for (let i = 0; i < kids.length; i++) {
    lowerChild(rt, kids[i], out, depth);
  }
  return out;
}

function lowerChild(rt: Work, v: unknown, out: unknown[], depth: number): void {
  rt.tick();
  checkDepth(depth);
  const write = (text: string) => {
    rt.charge(text.length);
    out.push(text);
  };
  if (Array.isArray(v)) {
    out.push(lowerChildren(rt, v, depth + 1));
    return;
  }
  const s = symbolicInfo(v);
  switch (s?.kind) {
    case "var":
      write(varText(s));
      return;
    case "text":
      write(s.text);
      return;
    case "elements":
      write(openTag(s.test));
      if (!isEmpty(s.whenSet)) {
        lowerChild(rt, s.whenSet, out, depth);
      }
      if (!isEmpty(s.otherwise)) {
        write(ELSE);
        lowerChild(rt, s.otherwise, out, depth);
      }
      write(END);
      return;
    default:
      out.push(v);
  }
}

/** The element a prop is for: `html` is false for a React Email component. */
export type PropOwner = { name: string; html: boolean };

/**
 * A prop's value with every symbolic value written out. A `style` record is
 * copied, never changed: several elements may share it.
 */
export function lowerProp(
  rt: Work,
  owner: PropOwner,
  prop: string,
  value: unknown,
  depth = 0
): unknown {
  rt.tick();
  checkDepth(depth);
  const s = symbolicInfo(value);
  if (s !== undefined) {
    const text = attributeText(owner, prop, s);
    rt.charge(text.length);
    return text;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      out.push(lowerProp(rt, owner, prop, value[i], depth + 1));
    }
    return out;
  }
  if (isRecord(value)) {
    const out = nullObject();
    for (const k of Object.keys(value)) {
      out[k] = lowerProp(rt, owner, prop, value[k], depth + 1);
    }
    return out;
  }
  return value;
}

function attributeText(
  owner: PropOwner,
  prop: string,
  s: SymbolicInfo
): string {
  if (s.kind === "var") {
    return varText(s);
  }
  if (s.kind === "elements") {
    throw new Unsupported(`${prop} can't hold elements`);
  }
  if (s.hasBoolean) {
    throw new Unsupported(
      `${prop} can't be true or false in a conditional: write the text`
    );
  }
  if (prop === "style") {
    // Components read their style: Button's padding cap would see neither
    // branch of "{{#if x}}2000px{{else}}1px{{/if}}" (props.ts `paddingPx`).
    if (!owner.html) {
      throw new Unsupported(
        `a conditional style value isn't supported on <${owner.name}>`
      );
    }
    if (s.hasNumber) {
      throw new Unsupported(
        'a conditional number in style loses its unit: write it as text, like "8px"'
      );
    }
  }
  return s.text;
}
