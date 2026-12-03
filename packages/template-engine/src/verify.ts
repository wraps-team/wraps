// A check of the finished HTML on a real HTML5 parser (087 review 2): the
// backstop behind the prop allowlist. It never rewrites the HTML; any
// finding is an issue, and the caller drops the HTML.
//
// The allowlists come from rendering the 46 corpus templates, widened to
// what the interpreter's own tag and prop allowlists can emit. Exported so a
// host (plan 097's API adapter) can re-run it on the trusted side.

import { parse } from "parse5";
import { isAllowedUrl, URL_PROPS } from "./props";
import type { Issue } from "./types";

const TAGS = new Set([
  // Document shell from @react-email/render and Html, Head, Body.
  "html",
  "head",
  "body",
  "meta",
  // Only inside <head>, written by Tailwind; checked below.
  "style",
  // What React Email components render.
  "table",
  "tbody",
  "tr",
  "td",
  "p",
  "a",
  "img",
  "hr",
  "div",
  "span",
  "code",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  // The interpreter's HTML allowlist.
  "b",
  "br",
  "em",
  "i",
  "li",
  "ol",
  "pre",
  "small",
  "strong",
  "th",
  "thead",
  "u",
  "ul",
  "center",
]);

const ATTRS = new Set([
  "class",
  "style",
  "id",
  "title",
  "dir",
  "lang",
  "align",
  "width",
  "height",
  "role",
  "border",
  "cellpadding",
  "cellspacing",
  "bgcolor",
  "colspan",
  "rowspan",
  "valign",
  "href",
  "target",
  "rel",
  "src",
  "alt",
]);

const META_ATTRS = new Set(["content", "http-equiv", "name"]);
const META_NAMES = new Set([
  "x-apple-disable-message-reformatting",
  "viewport",
  "color-scheme",
  "supported-color-schemes",
  "format-detection",
]);

const URL_ATTRS = new Set(
  [...URL_PROPS].map((p) => p.toLowerCase().replace("xlinkhref", "xlink:href"))
);

const TARGETS = new Set(["_blank", "_self", "_parent", "_top"]);
const DATA_ARIA = /^(data|aria)-[a-z0-9-]{1,64}$/;

// React's text separators and Suspense boundaries, @react-email/render's
// markers, and Button's Outlook padding (numbers and hair spaces only).
const COMMENTS = new Set(["$", "/$", " ", "html", "head", "body"]);
const MSO_COMMENT =
  /^\[if mso\]><i style="mso-font-width:-?[\d.]{1,24}%(;mso-text-raise:-?[\d.]{1,24})?" hidden>(&#8202;){0,200}(&#8203;)?<\/i><!\[endif\]$/;

// The corpus's XHTML Transitional doctype is "non-conforming"; nothing else
// in the corpus is a parse error, so any other error is refused (a
// `</style>` breakout leaves a stray end tag, for one).
const ALLOWED_PARSE_ERRORS = new Set(["non-conforming-doctype"]);

const MAX_ISSUES = 20;

type Node = {
  nodeName: string;
  tagName?: string;
  attrs?: { name: string; value: string }[];
  childNodes?: Node[];
  data?: string;
  value?: string;
  content?: Node;
};

/** Problems with rendered HTML, or `[]`. Never throws for any input. */
export function verifyHtml(html: string): Issue[] {
  const issues: Issue[] = [];
  const add = (message: string): void => {
    if (issues.length < MAX_ISSUES) {
      issues.push({ at: "html", message });
    }
  };
  if (html === "") {
    return issues;
  }
  let doc: Node;
  try {
    doc = parse(html, {
      onParseError: (e: { code: string }) => {
        if (!ALLOWED_PARSE_ERRORS.has(e.code)) {
          add(`HTML parse error ${e.code}`);
        }
      },
    }) as unknown as Node;
  } catch (err) {
    return [
      { at: "html", message: `HTML could not be parsed: ${String(err)}` },
    ];
  }
  // An explicit stack: deeply nested output must not overflow the call stack.
  const stack: { n: Node; inHead: boolean }[] = [{ n: doc, inHead: false }];
  let styles = 0;
  while (stack.length > 0) {
    const { n, inHead } = stack.pop() as { n: Node; inHead: boolean };
    if (n.nodeName === "#comment") {
      const data = n.data ?? "";
      if (!(COMMENTS.has(data) || MSO_COMMENT.test(data))) {
        add("HTML comment not allowed");
      }
    } else if (n.tagName !== undefined) {
      checkElement(n, inHead, add);
      if (n.tagName === "style") {
        styles += 1;
      }
    }
    const head = inHead || n.tagName === "head";
    for (const c of n.childNodes ?? []) {
      stack.push({ n: c, inHead: head });
    }
    if (n.content) {
      stack.push({ n: n.content, inHead: head });
    }
  }
  // A `</style>` inside generated CSS ends the element early; the real end
  // tag is then left over, and parse5 drops it silently in <body>. So every
  // `</style` in the text must close a <style> the parser saw.
  if (countStyleEnds(html) !== styles) {
    add("</style> without a matching <style>");
  }
  return issues;
}

function countStyleEnds(html: string): number {
  const lower = html.toLowerCase();
  let n = 0;
  let at = lower.indexOf("</style");
  while (at !== -1) {
    n += 1;
    at = lower.indexOf("</style", at + 7);
  }
  return n;
}

function checkElement(
  n: Node,
  inHead: boolean,
  add: (m: string) => void
): void {
  const tag = n.tagName as string;
  if (!TAGS.has(tag)) {
    add(`<${tag}> is not allowed in rendered HTML`);
    return;
  }
  if (tag === "style") {
    const css = (n.childNodes ?? []).map((c) => c.value ?? "").join("");
    if (!inHead) {
      add("<style> outside <head>");
    }
    if (css.includes("<")) {
      add("<style> contains <");
    }
  }
  for (const a of n.attrs ?? []) {
    const name = a.name;
    if (tag === "meta") {
      if (!META_ATTRS.has(name)) {
        add(`attribute ${name} is not allowed on <meta>`);
      } else if (
        name === "http-equiv" &&
        a.value.toLowerCase() !== "content-type"
      ) {
        add(`<meta http-equiv="${a.value.slice(0, 32)}"> is not allowed`);
      } else if (name === "name" && !META_NAMES.has(a.value)) {
        add(`<meta name="${a.value.slice(0, 32)}"> is not allowed`);
      }
      continue;
    }
    if (!(ATTRS.has(name) || DATA_ARIA.test(name))) {
      add(`attribute ${name.slice(0, 32)} is not allowed on <${tag}>`);
      continue;
    }
    if (URL_ATTRS.has(name) && !isAllowedUrl(a.value)) {
      add(`${name} URL scheme is not allowed on <${tag}>`);
    }
    if (name === "target" && !TARGETS.has(a.value)) {
      add(`target="${a.value.slice(0, 32)}" is not allowed`);
    }
  }
}
