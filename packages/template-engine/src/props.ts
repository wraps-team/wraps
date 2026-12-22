// The props a React Email component or HTML tag may receive (087 review 2,
// findings 1, 2 and 6). One allowlist, used by the interpreter before React
// sees an element and by `apply` before `setProp` writes an attribute.
//
// Every allowed component's props were read in its installed `dist`:
// Heading renders `as` as the tag, Button turns padding into a loop, and
// Tailwind writes class names into <style>. Before allowing a new component
// or prop, read its `dist` for raw HTML, tags taken from props, and loops
// driven by props, then add it here with a hostile test.

import { MAX_CLASS_LENGTH } from "./tailwind-style";
import { BLOCKED_KEYS } from "./values";

/**
 * React's URL attributes (`href`, `src`, `action`, `formAction`,
 * `xlinkHref`), plus other attributes browsers fetch or navigate to. A URL
 * prop must be a string whose scheme is allowed.
 */
export const URL_PROPS: ReadonlySet<string> = new Set([
  "href",
  "src",
  "action",
  "formAction",
  "xlinkHref",
  "xlink:href",
  "srcSet",
  "poster",
  "background",
  "cite",
  "data",
  "ping",
]);

const ALLOWED_SCHEMES = new Set(["http", "https", "mailto", "tel"]);
const SCHEME = /^([a-z][a-z0-9+.-]{0,31}):/;

/** Drops ASCII control characters and spaces, which browsers ignore inside a scheme. */
function withoutNoise(value: string, max: number): string {
  let out = "";
  for (let i = 0; i < value.length && out.length < max; i++) {
    const c = value.charCodeAt(i);
    if (c > 0x20 && c !== 0x7f) {
      out += value.charAt(i);
    }
  }
  return out;
}

const TOKEN_NAME = /^\s*[A-Za-z0-9_.]{1,128}\s*$/;

/**
 * The URL with its `{{name}}` placeholders removed, or null when it holds
 * any other handlebars: a `{{name|fallback}}` becomes
 * `{{#if name}}…{{else}}fallback{{/if}}` in SES, so the fallback would be
 * the URL when the variable is unset, and `#`/`/`/`else` blocks can split a
 * scheme (`java{{#if x}}{{/if}}script:`). A placeholder right before a `:`
 * is refused too, since its value would supply the scheme.
 */
function withoutPlaceholders(value: string): string | null {
  let out = "";
  let from = 0;
  for (;;) {
    const open = value.indexOf("{{", from);
    if (open === -1) {
      out += value.slice(from);
      break;
    }
    const close = value.indexOf("}}", open + 2);
    if (close === -1 || !TOKEN_NAME.test(value.slice(open + 2, close))) {
      return null;
    }
    if (/^\s*:/.test(value.slice(close + 2, close + 66))) {
      return null;
    }
    out += value.slice(from, open);
    from = close + 2;
  }
  return out.includes("}}") ? null : out;
}

/**
 * http, https, mailto and tel URLs, fragments and relative URLs. Simple
 * `{{name}}` placeholders are allowed anywhere except right before a `:`,
 * and the scheme is checked with them removed (`javascript{{x}}:` is
 * refused). Used on props before render, and by `verifyHtml` on render's
 * HTML (before `transformVariablesForSes`) and on compile's `compiledHtml`
 * (after it).
 */
export function isAllowedUrl(value: string): boolean {
  const bare = withoutPlaceholders(value);
  if (bare === null) {
    return false;
  }
  const scheme = SCHEME.exec(withoutNoise(bare, 40).toLowerCase());
  return scheme === null || ALLOWED_SCHEMES.has(scheme[1] as string);
}

// Class names: Tailwind copies them into the head <style>, and css-tree
// decodes CSS escapes there, so `\` and `<` (and quotes, braces and `;`)
// are refused outright. The corpus uses `#%-./0-9[]a-z` and spaces.
const CLASS_CHARS = /^[A-Za-z0-9 \t\n\r_:./#%!()[\],+*-]*$/;
export const MAX_CLASS_TOKENS = 64;
export { MAX_CLASS_LENGTH } from "./tailwind-style";

const TARGETS = new Set(["_blank", "_self", "_parent", "_top"]);
const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);

const COMMON = [
  "key",
  "className",
  "style",
  "id",
  "title",
  "dir",
  "lang",
  "align",
  "width",
  "height",
  "role",
];
const TABLE = ["border", "cellPadding", "cellSpacing", "bgcolor"];
const CELL = ["colSpan", "rowSpan", "valign", "bgcolor"];
const LINK = ["href", "target", "rel"];

/** Props beyond `COMMON` each tag may receive. A tag missing here gets `COMMON` only. */
const TAG_PROPS: Record<string, readonly string[]> = {
  // React Email components.
  Button: LINK,
  Column: CELL,
  Heading: ["as"],
  Img: ["src", "alt"],
  Link: LINK,
  Row: CELL,
  Section: TABLE,
  Container: TABLE,
  // HTML tags.
  a: LINK,
  img: ["src", "alt"],
  table: TABLE,
  td: CELL,
  th: CELL,
};

/** Components that take no props but `key` (Tailwind's `config` reaches <style> unescaped). */
const NO_PROPS = new Set(["Tailwind", "Preview", "Head"]);

const DATA_ARIA = /^(data|aria)-[a-z0-9-]{1,64}$/;

/**
 * Attribute names the editor's canvas uses to address nodes (plan 091): a
 * template writing its own could make a click edit a different node.
 */
export function isReservedAttribute(name: string): boolean {
  const n = name.toLowerCase();
  return n === "data-node-id" || n.startsWith("data-wraps-");
}

/** True for a prop no element may receive, whatever its value. */
export function isBlockedName(name: string): boolean {
  return (
    BLOCKED_KEYS.has(name) ||
    // Any React escape hatch named dangerously* (raw HTML injection).
    name.startsWith("dangerously") ||
    name === "ref" ||
    name === "children" ||
    /^on[A-Z]/i.test(name)
  );
}

function isScalar(v: unknown): boolean {
  return (
    v === null ||
    v === undefined ||
    typeof v === "string" ||
    typeof v === "number" ||
    typeof v === "boolean"
  );
}

/** Why `value` can't be a class name, or null. */
export function classNameProblem(value: unknown): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "string") {
    return "className must be a string";
  }
  if (value.length > MAX_CLASS_LENGTH) {
    return `className longer than ${MAX_CLASS_LENGTH} characters`;
  }
  if (!CLASS_CHARS.test(value)) {
    return "className may hold only letters, digits, spaces and _:./#%!()[],+*-";
  }
  let tokens = 0;
  for (const t of value.split(/\s+/)) {
    if (t !== "") {
      tokens += 1;
    }
  }
  if (tokens > MAX_CLASS_TOKENS) {
    return `className with more than ${MAX_CLASS_TOKENS} classes`;
  }
  return classPaddingProblem(value);
}

/**
 * @react-email/button turns horizontal padding into a loop (once per 10px)
 * and a repeated string, inside React's render and outside every budget.
 * Paddings that can reach a Button are capped here, read the way Button and
 * Tailwind read them. Plan 097's per-render worker bounds anything that gets
 * past this (a value produced by Tailwind's CSS pipeline that this parser
 * doesn't model).
 */
export const MAX_PADDING_PX = 1000;

/** Button's `convertToPx`: a number, or `<n>px|em|rem|%` (same regex); anything else is 0. */
function paddingPx(v: unknown): number {
  if (typeof v === "number") {
    return v;
  }
  if (typeof v !== "string") {
    return 0;
  }
  const m = /^([\d.]+)(px|em|rem|%)$/.exec(v);
  if (!m) {
    return 0;
  }
  const n = Number.parseFloat(m[1] as string);
  if (m[2] === "px") {
    return n;
  }
  return m[2] === "%" ? (n / 100) * 600 : n * 16;
}

/** A padding value with any part (split on spaces, and on `_` as Tailwind does) over the cap. */
function paddingTooLarge(v: unknown): boolean {
  if (typeof v === "string") {
    for (const part of v.trim().split(/[\s_]+/)) {
      if (!(Math.abs(paddingPx(part)) <= MAX_PADDING_PX)) {
        return true;
      }
    }
    return false;
  }
  return !(Math.abs(paddingPx(v)) <= MAX_PADDING_PX);
}

const PADDING_UTILITY = /^p[xytrblse]?-(.+)$/;

/** Tailwind padding utilities, arbitrary (`pl-[…]`) or on the spacing scale (`pl-N` = N x 4px). */
function classPaddingProblem(className: string): string | null {
  for (const token of className.split(/\s+/)) {
    const utility = (token.split(":").pop() as string).replace(/^[!-]+/, "");
    const m = PADDING_UTILITY.exec(utility);
    if (!m) {
      continue;
    }
    const v = m[1] as string;
    let tooLarge = false;
    if (v.startsWith("[") && v.endsWith("]")) {
      tooLarge = paddingTooLarge(v.slice(1, -1));
    } else if (/^[\d.]+$/.test(v)) {
      tooLarge = !(Number(v) * 4 <= MAX_PADDING_PX);
    }
    if (tooLarge) {
      return `padding class ${token.slice(0, 40)} over ${MAX_PADDING_PX}px`;
    }
  }
  return null;
}

const PADDING_KEYS = [
  "padding",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
];

/** Why a Button's `style` padding is refused, or null. */
export function buttonPaddingProblem(style: unknown): string | null {
  if (typeof style !== "object" || style === null) {
    return null;
  }
  for (const key of PADDING_KEYS) {
    const v = Object.hasOwn(style, key)
      ? (style as Record<string, unknown>)[key]
      : undefined;
    if (v !== undefined && paddingTooLarge(v)) {
      return `Button ${key} over ${MAX_PADDING_PX}px`;
    }
  }
  return null;
}

/**
 * Why `tag` can't receive `name` = `value`, or null when it can. `tag` is the
 * React Email component's export name or the HTML tag name. `style` is
 * checked by the caller (the interpreter builds it as a record; `apply`
 * writes it only through `setStyle`).
 */
export function propProblem(
  tag: string,
  name: string,
  value: unknown
): string | null {
  if (isBlockedName(name)) {
    return `prop ${name} is not allowed`;
  }
  if (isReservedAttribute(name)) {
    return `prop ${name} is reserved for the editor`;
  }
  const allowed =
    name === "key" ||
    (!NO_PROPS.has(tag) &&
      (COMMON.includes(name) ||
        (TAG_PROPS[tag]?.includes(name) ?? false) ||
        DATA_ARIA.test(name)));
  if (!allowed) {
    return `prop ${name} is not allowed on <${tag}>`;
  }
  if (name === "style") {
    return null;
  }
  if (name === "className") {
    return classNameProblem(value);
  }
  if (URL_PROPS.has(name)) {
    if (value === undefined || value === null) {
      return null;
    }
    if (typeof value !== "string") {
      return `${name} must be a string`;
    }
    return isAllowedUrl(value) ? null : `${name} URL scheme is not allowed`;
  }
  if (!isScalar(value)) {
    return `prop ${name} must be a string, number or boolean`;
  }
  if (name === "as" && !HEADING_TAGS.has(String(value))) {
    return "Heading as must be h1 to h6";
  }
  if (
    name === "target" &&
    value !== undefined &&
    value !== null &&
    !TARGETS.has(String(value))
  ) {
    return "target must be _blank, _self, _parent or _top";
  }
  return null;
}
