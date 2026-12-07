// A check of the finished HTML on a real HTML5 parser (087 review 2): the
// backstop behind the prop allowlist. It never rewrites the HTML; any
// finding is an issue, and the caller drops the HTML.
//
// The allowlists come from rendering the 46 corpus templates, widened to
// what the interpreter's own tag and prop allowlists can emit. Exported so a
// host (plan 097's API adapter) can re-run it on the trusted side.

import { transformVariablesForSes } from "@wraps/template-render";
import {
  type DefaultTreeAdapterMap,
  defaultTreeAdapter,
  html as htmlSpec,
  Parser,
  type Token,
  type TokenHandler,
} from "parse5";
import { type OpenBlock, type Stage, scanHandlebars } from "./handlebars-rule";
import { isAllowedUrl, isReservedAttribute, URL_PROPS } from "./props";
import type { Issue } from "./types";
import { LIMITS } from "./values";

export const TAGS = new Set([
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
/**
 * Elements open at once, counted on parse5's own stack (its push and pop
 * hooks): its scope checks walk that stack, so each tag costs up to this.
 * The corpus nests at most 23 deep.
 */
const MAX_DEPTH = 64;
/** Elements, comments, text nodes and foster-parented text parse5 builds (the corpus: at most 377). */
const MAX_NODES = 50_000;
/**
 * Tags and comments the tokenizer reads. An end tag that closes nothing
 * builds no node but still walks the open-element stack (up to MAX_DEPTH),
 * so tags are capped on their own: 3.9M stray end tags at depth 62 took
 * 2.7 s and built nothing. The corpus reads at most 446.
 */
const MAX_TAGS = 100_000;
/**
 * Attributes on one tag. parse5's tokenizer checks each new attribute name
 * against every earlier one on the tag (`getTokenAttr`), before the tag
 * reaches any hook: 80k distinct attributes on one tag took 50 s. The corpus
 * writes at most 8.
 */
const MAX_ATTRS = 64;
/**
 * Mutable so a test can tighten one; production code never writes them.
 * `formattingEntries` caps parse5's list of active formatting elements
 * (087 review 4, finding 3): each push scans it (Noah's ark) and
 * `unshift`s it, and it goes through no tree-adapter hook. Reconstruction
 * keeps it near the depth cap on every input tried (the corpus: at most 6);
 * this is the backstop.
 */
export const VERIFY_CAPS = { formattingEntries: 256 };

class StopParse extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const HTML_NS = htmlSpec.NS.HTML;

/**
 * parse5's default tree adapter, with the work counted where it happens: one
 * source of truth for depth, node count and the tag allowlist, which stops
 * the parse the moment any is passed (087 review 3, finding 2).
 */
function boundedAdapter(): typeof defaultTreeAdapter {
  let depth = 0;
  let nodes = 0;
  const count = (): void => {
    nodes += 1;
    if (nodes > MAX_NODES) {
      throw new StopParse(`more than ${MAX_NODES} nodes`);
    }
  };
  return {
    ...defaultTreeAdapter,
    createElement(tagName, namespaceURI, attrs) {
      count();
      if (namespaceURI !== HTML_NS || !TAGS.has(tagName)) {
        throw new StopParse(`<${tagName.slice(0, 16)}> is not allowed`);
      }
      return defaultTreeAdapter.createElement(tagName, namespaceURI, attrs);
    },
    createCommentNode(data) {
      count();
      return defaultTreeAdapter.createCommentNode(data);
    },
    insertText(parentNode, text) {
      // Appending to the last text node is O(1); only a new node counts.
      // (Counting every call made each word of a long text run a "node".)
      const last = parentNode.childNodes.at(-1);
      if (last === undefined || !defaultTreeAdapter.isTextNode(last)) {
        count();
      }
      defaultTreeAdapter.insertText(parentNode, text);
    },
    insertTextBefore(parentNode, text, referenceNode) {
      count();
      defaultTreeAdapter.insertTextBefore(parentNode, text, referenceNode);
    },
    // A second <html> or <body> start tag merges its attributes into the
    // first: no node, no parse error, and the default adapter rebuilds a
    // Set of the recipient's attributes each time, so repeats were
    // quadratic (2000 <body> tags of 64 new data-* names took 14 s). React
    // writes each once.
    adoptAttributes() {
      throw new StopParse("a second <html> or <body> start tag");
    },
    onItemPush() {
      depth += 1;
      if (depth > MAX_DEPTH) {
        throw new StopParse(`nested deeper than ${MAX_DEPTH}`);
      }
    },
    onItemPop() {
      depth -= 1;
    },
  };
}

/** Four times the interpreter's output budget: React adds markup around what it counts. */
const MAX_HTML = 4 * LIMITS.outputBytes;

type Node = {
  nodeName: string;
  tagName?: string;
  attrs?: { name: string; value: string }[];
  childNodes?: Node[];
  data?: string;
  value?: string;
  content?: Node;
};

/** Options for `verifyHtml`. */
export type VerifyOptions = {
  /**
   * `"compiled"` (the default): HTML after `transformVariablesForSes`, the
   * template every send path evaluates; only the five handlebars forms, and
   * only HTML that `transformVariablesForSes` leaves unchanged.
   * `"source"`: render's HTML, before the transform, which may also hold
   * `{{ name }}` and `{{name|fallback}}`.
   */
  stage?: Stage;
  /**
   * The ids a `render(..., { nodeIds: true })` may put in `data-node-id`:
   * the entry's own, from `parse`. Honoured only at the "source" stage; a
   * `data-node-id` whose decoded value is not in the set is refused, and
   * without the set every one is. `data-wraps-*` is always refused.
   */
  nodeIds?: ReadonlySet<string>;
};

/** Problems with rendered HTML, or `[]`. Never throws for any input. */
export function verifyHtml(html: string, options: VerifyOptions = {}): Issue[] {
  const issues: Issue[] = [];
  const add = (message: string): void => {
    if (issues.length < MAX_ISSUES) {
      issues.push({ at: "html", message });
    }
  };
  if (html === "") {
    return issues;
  }
  // verifyHtml also runs in-process on the host (guarantee (c)), so the
  // input is capped before parse5 sees it.
  if (html.length > MAX_HTML) {
    return [{ at: "html", message: `HTML over ${MAX_HTML} characters` }];
  }
  // Character references for braces would make parse5's decoded text hold
  // `{{` or `}}` where Handlebars, which reads the raw text, sees none.
  if (BRACE_REFERENCE.test(html)) {
    return [{ at: "html", message: "a character reference for { or }" }];
  }
  let doc: Node;
  const stage = options.stage ?? "compiled";
  const nodeIds = stage === "source" ? options.nodeIds : undefined;
  const hb = new HandlebarsOrder(stage);
  try {
    const parser = new Parser<DefaultTreeAdapterMap>({
      treeAdapter: boundedAdapter(),
      onParseError: (e: { code: string }) => {
        if (!ALLOWED_PARSE_ERRORS.has(e.code)) {
          // The first refused error ends the parse.
          throw new StopParse(`parse error ${e.code}`);
        }
      },
    });
    // The handlebars rule sees the tokens in source order, as the tokenizer
    // hands them to the tree builder (its states, such as <style>'s raw
    // text, still set by the real parser).
    const tokenizer = parser.tokenizer as unknown as {
      handler: TokenHandler;
      currentToken: { attrs?: unknown[] } | null;
      _leaveAttrName(): void;
    };
    // A public, typed field of parse5 8.0.1's Parser: a rename fails typecheck.
    const formatting = parser.activeFormattingElements;
    tokenizer.handler = hb.observe(tokenizer.handler, () => {
      if (formatting.entries.length > VERIFY_CAPS.formattingEntries) {
        throw new StopParse(
          `more than ${VERIFY_CAPS.formattingEntries} active formatting elements`
        );
      }
    });
    // parse5 8.0.1 (pinned): every attribute name goes through
    // _leaveAttrName, which runs the quadratic duplicate check.
    const leaveAttrName = tokenizer._leaveAttrName.bind(tokenizer);
    tokenizer._leaveAttrName = () => {
      if ((tokenizer.currentToken?.attrs?.length ?? 0) >= MAX_ATTRS) {
        throw new StopParse(`tag with more than ${MAX_ATTRS} attributes`);
      }
      leaveAttrName();
    };
    parser.tokenizer.write(html, true);
    doc = parser.document as unknown as Node;
  } catch (err) {
    if (err instanceof StopParse) {
      return [{ at: "html", message: `HTML ${err.code}` }];
    }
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
      checkElement(n, inHead, add, nodeIds);
      if (n.tagName === "style") {
        styles += 1;
      }
    }
    const head = inHead || n.tagName === "head";
    for (const c of n.childNodes ?? []) {
      stack.push({ n: c, inHead: head });
    }
  }
  for (const p of hb.problems) {
    add(p);
  }
  // Every `{{` in the input must be one the rule read in a text run or an
  // attribute value: any other place (a tag or attribute name, the doctype,
  // a comment) is one it didn't check (087 review 4, finding 2).
  if (hb.problems.length === 0 && countOf(html, "{{") !== hb.tagsRead) {
    add("{{ outside text and attribute values");
  }
  // Every send path evaluates transformVariablesForSes(compiledHtml), not
  // compiledHtml itself. HTML the rule accepts at the compiled stage must be
  // a fixed point of it, so the rule checked the string that is evaluated
  // (087 review 5, finding 1: {{else.}} became a real {{else}}). A backstop
  // since review 6: the compiled-stage allowlist already refuses dotted names
  // and fallbacks. Linear: the transform matches only at `{{`, and every `{{`
  // here is an allowed tag.
  if (
    issues.length === 0 &&
    stage === "compiled" &&
    transformVariablesForSes(html) !== html
  ) {
    add("HTML transformVariablesForSes would change");
  }
  // A `</style>` inside generated CSS ends the element early; the real end
  // tag is then left over, and parse5 drops it silently in <body>. So every
  // `</style` in the text must close a <style> the parser saw.
  if (countStyleEnds(html) !== styles) {
    add("</style> without a matching <style>");
  }
  return issues;
}

const hasBrace = (s: string | null): boolean =>
  s !== null && (s.includes("{") || s.includes("}"));

/** `&#123;`, `&#x7b;`, `&lcub;`, `&lbrace;` and their closing forms, with or without `;`. */
const BRACE_REFERENCE = /&(#0*12[35]|#x0*7[bd]|[lr]cub|[lr]brace)/i;

/** Elements the tree builder never pushes (no end tag). */
const VOID = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);

/**
 * The handlebars rule (src/handlebars-rule.ts) over the token stream: text
 * runs (consecutive character tokens) are scanned in order at the element
 * depth the start and end tags give, so a block can only span text whose
 * markup in between is whole elements. Each attribute value must hold its
 * own complete tags and blocks. Comment data and `<style>` text may hold no
 * `{{`, and tag names, attribute names and the doctype no `{` or `}`.
 */
class HandlebarsOrder {
  readonly problems: string[] = [];
  /** `{{` read in text runs and attribute values. */
  tagsRead = 0;
  private readonly open: OpenBlock[] = [];
  private depth = 0;
  private tags = 0;
  private text = "";
  private inStyle = false;

  constructor(private readonly stage: Stage) {}

  observe(next: TokenHandler, afterTag: () => void): TokenHandler {
    const chars = (t: Token.CharacterToken): void => {
      this.text += t.chars;
    };
    return {
      onCharacter: (t) => {
        chars(t);
        next.onCharacter(t);
      },
      onWhitespaceCharacter: (t) => {
        chars(t);
        next.onWhitespaceCharacter(t);
      },
      onNullCharacter: (t) => {
        chars(t);
        next.onNullCharacter(t);
      },
      onComment: (t) => {
        this.flush();
        this.tag();
        if (t.data.includes("{{")) {
          this.fail("{{ inside an HTML comment");
        }
        next.onComment(t);
      },
      onDoctype: (t) => {
        this.flush();
        if ([t.name, t.publicId, t.systemId].some(hasBrace)) {
          this.fail("{ or } in the doctype");
        }
        next.onDoctype(t);
      },
      onStartTag: (t) => {
        this.flush();
        this.tag();
        // Every start tag the tokenizer reads, including ones the tree
        // builder ignores: Handlebars reads them all.
        if (hasBrace(t.tagName)) {
          this.fail("{ or } in a start tag name");
        }
        for (const a of t.attrs) {
          this.attribute(a.name, a.value);
        }
        if (!VOID.has(t.tagName)) {
          this.depth += 1;
        }
        this.inStyle = t.tagName === "style";
        next.onStartTag(t);
        afterTag();
      },
      onEndTag: (t) => {
        this.flush();
        this.tag();
        this.inStyle = false;
        if (hasBrace(t.tagName)) {
          this.fail("{ or } in an end tag name");
        }
        for (const a of t.attrs) {
          this.attribute(a.name, a.value);
        }
        if (!VOID.has(t.tagName)) {
          this.depth -= 1;
          const top = this.open.at(-1);
          if (top !== undefined && this.depth < top.depth) {
            this.fail(
              "a handlebars block spans an end tag of the element it opened in"
            );
          }
        }
        next.onEndTag(t);
        afterTag();
      },
      onEof: (t) => {
        this.flush();
        if (this.open.length > 0) {
          this.fail("a handlebars block is never closed");
        }
        next.onEof(t);
      },
      onParseError: next.onParseError,
    };
  }

  private tag(): void {
    this.tags += 1;
    if (this.tags > MAX_TAGS) {
      throw new StopParse(`more than ${MAX_TAGS} tags`);
    }
  }

  private attribute(name: string, value: string): void {
    if (hasBrace(name)) {
      this.fail("{ or } in an attribute name");
      return;
    }
    const open: OpenBlock[] = [];
    const { problem, tags } = scanHandlebars(value, open, 0, this.stage);
    this.tagsRead += tags;
    if (problem !== null || open.length > 0) {
      this.fail(
        `attribute ${name.slice(0, 32)}: ${problem ?? "a handlebars block that doesn't close in the same value"}`
      );
    }
  }

  private flush(): void {
    const text = this.text;
    if (text === "") {
      return;
    }
    this.text = "";
    if (this.inStyle) {
      if (text.includes("{{")) {
        this.fail("{{ inside <style>");
      }
      return;
    }
    const { problem, tags } = scanHandlebars(
      text,
      this.open,
      this.depth,
      this.stage
    );
    this.tagsRead += tags;
    if (problem !== null) {
      this.fail(`text: ${problem}`);
    }
  }

  private fail(message: string): void {
    if (this.problems.length === 0) {
      this.problems.push(message);
    }
  }
}

/** Non-overlapping occurrences of `needle`. */
function countOf(text: string, needle: string): number {
  let n = 0;
  let at = text.indexOf(needle);
  while (at !== -1) {
    n += 1;
    at = text.indexOf(needle, at + needle.length);
  }
  return n;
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
  add: (m: string) => void,
  nodeIds: ReadonlySet<string> | undefined
): void {
  const tag = n.tagName as string;
  if (!TAGS.has(tag)) {
    add(`<${tag}> is not allowed in rendered HTML`);
    return;
  }
  if (tag === "meta") {
    // Pinned to what Head writes: a different charset is how a decoder and
    // a sanitiser are made to disagree.
    const attrs = new Map((n.attrs ?? []).map((a) => [a.name, a.value]));
    if (
      attrs.has("http-equiv") &&
      attrs.get("content") !== "text/html; charset=UTF-8"
    ) {
      add('<meta http-equiv> content must be "text/html; charset=UTF-8"');
    }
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
    if (isReservedAttribute(name)) {
      // parse5 has lower-cased the name and decoded the value, so every
      // spelling of the attribute is checked as the browser will read it.
      if (name === "data-node-id" && nodeIds?.has(a.value)) {
        continue;
      }
      add(`attribute ${name.slice(0, 32)} is reserved for the editor`);
      continue;
    }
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
