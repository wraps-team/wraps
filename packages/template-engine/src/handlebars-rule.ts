// The handlebars rule of `verifyHtml` (087 review 3, finding 1).
//
// `compiledHtml` is a Handlebars template: SES, the dashboard preview and
// the test sends all evaluate it, and none of them escape values. A tag or
// block that crosses an attribute value removes or keeps raw markup around
// it, which can flip quote parity and turn text React wrote as an attribute
// value into attribute names (an event handler). So, over the HTML:
//
// - every `{{…}}` lies entirely inside one text run or one attribute value;
// - a block (`{{#x}}`/`{{else}}`/`{{/x}}`, or `{{!-- --}}`) opens, branches
//   and closes inside one attribute value, or across text runs that are
//   siblings under the same parent, so it can only remove whole elements;
// - partials `{{>`, raw blocks `{{{{`, inverse `{{^`, decorators `{{#*`,
//   partial blocks `{{#>` and whitespace control `~` are refused, and so is
//   an unclosed tag or comment, and a `--}}` that closes nothing.
//
// `verifyHtml` applies it to the tokens parse5's tokenizer reads, in source
// order, which is the order Handlebars reads: "siblings under the same
// parent" is checked as "every tag between is balanced at the block's
// depth", so a repair parse5's tree builder makes can't hide a crossing.
//
// `{{{name}}}` and `{{&name}}` are allowed: substituted values are outside
// guarantee (a) (see CLAUDE.md rule 2).

/** An open block: `{{#name}}` (with its name), or `{{!--`. */
export type OpenBlock = (
  | { kind: "block"; name: string }
  | { kind: "comment" }
) & {
  /** Element depth where it opened; it must branch and close at the same depth. */
  depth: number;
};

const BLOCK_NAME = /^#\s*([A-Za-z0-9_.-]+)/;
const CLOSE_NAME = /^\/\s*([A-Za-z0-9_.-]+)\s*$/;

const MOVED =
  "a handlebars block or comment that doesn't close under the parent it opened in";

/**
 * Scans `text`, at element depth `depth`, for handlebars, continuing the
 * blocks already open in `open` (which it updates). Returns why the text is
 * refused, or null. Linear: every search starts where the last one ended.
 */
export function scanHandlebars(
  text: string,
  open: OpenBlock[],
  depth = 0
): string | null {
  let i = 0;
  // The next `--}}` at or after `i`, searched again only once `i` passes
  // it (-1 once there is none): searching from every tag was quadratic.
  let dashes = text.indexOf("--}}");
  const nextDashes = (): number => {
    if (dashes !== -1 && dashes < i) {
      dashes = text.indexOf("--}}", i);
    }
    return dashes;
  };
  for (;;) {
    const top = open.at(-1);
    if (top?.kind === "comment") {
      const end = nextDashes();
      if (end === -1) {
        return null;
      }
      if (top.depth !== depth) {
        return MOVED;
      }
      open.pop();
      i = end + 4;
      continue;
    }
    const at = text.indexOf("{{", i);
    const stray = nextDashes();
    if (stray !== -1 && (at === -1 || stray < at)) {
      return "--}} that closes no {{!--";
    }
    if (at === -1) {
      return null;
    }
    if (text.startsWith("{{{{", at)) {
      return "raw blocks ({{{{) are not allowed";
    }
    if (text.startsWith("{{!--", at)) {
      open.push({ kind: "comment", depth });
      i = at + 5;
      continue;
    }
    const triple = text.charAt(at + 2) === "{";
    const closer = triple ? "}}}" : "}}";
    const from = at + (triple ? 3 : 2);
    const close = text.indexOf(closer, from);
    if (close === -1) {
      return "{{ with no }} in the same text or attribute value";
    }
    const inner = text.slice(from, close);
    if (inner.includes("{{")) {
      return "{{ inside another {{…}}";
    }
    const problem = tagProblem(inner.trim(), open, depth);
    if (problem !== null) {
      return problem;
    }
    i = close + closer.length;
  }
}

function tagProblem(
  t: string,
  open: OpenBlock[],
  depth: number
): string | null {
  if (t.startsWith("~") || t.endsWith("~")) {
    return "whitespace control ({{~ or ~}}) is not allowed";
  }
  if (t.startsWith("!")) {
    // A short comment, closed at the first }}.
    return null;
  }
  if (t.startsWith(">")) {
    return "partials ({{>) are not allowed";
  }
  if (t.startsWith("^")) {
    return "inverse blocks ({{^) are not allowed";
  }
  if (t.startsWith("#*") || t.startsWith("#>")) {
    return "decorators and partial blocks are not allowed";
  }
  if (t.startsWith("#")) {
    const m = BLOCK_NAME.exec(t);
    if (!m) {
      return "a block with no helper name";
    }
    open.push({ kind: "block", name: m[1] as string, depth });
    return null;
  }
  if (t === "else" || t.startsWith("else ")) {
    const top = open.at(-1);
    if (top?.kind !== "block") {
      return "{{else}} outside a block";
    }
    return top.depth === depth ? null : MOVED;
  }
  if (t.startsWith("/")) {
    const m = CLOSE_NAME.exec(t);
    const top = open.at(-1);
    if (!m || top?.kind !== "block" || top.name !== m[1]) {
      return `{{${t.slice(0, 24)}}} closes no open block here`;
    }
    if (top.depth !== depth) {
      return MOVED;
    }
    open.pop();
    return null;
  }
  return null;
}
