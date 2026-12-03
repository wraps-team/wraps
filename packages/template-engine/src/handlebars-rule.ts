// The handlebars rule of `verifyHtml` (087 reviews 3 and 4).
//
// `compiledHtml` is a Handlebars template: SES, the dashboard preview and
// the test sends all evaluate it, and none of them escape values. A tag or
// block that crosses an attribute value removes or keeps raw markup around
// it, which can flip quote parity and turn text React wrote as an attribute
// value into attribute names (an event handler).
//
// The rule is an allowlist (Jarod's decision on review 4). handlebars.js's
// lexer has escapes, comments, whitespace control, segment literals and
// strings, each closing somewhere other than "the first }}", and any of
// them lets a template steer how substitution parses the markup around it.
// So every `{{` must begin exactly one of five forms, which end at the same
// `}}` in handlebars.js and here:
//
//   {{NAME}}  {{{NAME}}}  {{#if NAME}}  {{else}}  {{/if}}
//
// with NAME = [A-Za-z_][A-Za-z0-9_.]{0,63}, no other whitespace, no `\`
// right before the `{{` and no `}` right after the `}}`. Before `transformVariablesForSes` (render's HTML)
// the source forms `{{ NAME }}` and `{{NAME|fallback}}` are allowed too:
// the fallback holds no `{`, `}` or `\`, and the transform turns both into
// the five forms. Anything else (comments, `~`, `[`, quotes, partials,
// `{{#each}}`, `{{#unless}}`, helpers), and a `}` right after a tag's `}}`,
// is refused. Rather than model the handlebars.js lexer, this refuses every
// construct where the two lexers can find different tag boundaries. (Inside
// an allowed tag handlebars.js may still read a NAME differently, such as
// `a..b` or `a.1`; it then throws, which fails the send and moves no markup.)
//
// Structure: every tag lies inside one text run or one attribute value; a
// block opens, branches and closes inside one attribute value, or across
// text runs at the same element depth with whole elements between, so
// substitution can only remove whole elements. `verifyHtml` applies it to
// the tokens parse5's tokenizer reads, in source order, and checks that it
// saw every `{{` in the input.
//
// `{{{name}}}` is allowed: substituted values are outside guarantee (a)
// (see CLAUDE.md rule 2).

/** Which side of `transformVariablesForSes` the HTML is on. */
export type Stage = "compiled" | "source";

/** An open `{{#if}}`, at the element depth where it opened. */
export type OpenBlock = { depth: number };

/** Open blocks at once (the corpus nests at most 2). */
export const MAX_OPEN_BLOCKS = 32;

const NAME = "[A-Za-z_][A-Za-z0-9_.]{0,63}";
// Capture groups: 1 the name after `#if `, 2 `else`, 3 `/if`.
const COMPILED_TAG = new RegExp(
  `\\{\\{(?:\\{${NAME}\\}|#if (${NAME})|(else)|(/if)|${NAME})\\}\\}`,
  "y"
);
const SOURCE_TAG = new RegExp(
  `\\{\\{(?:\\{${NAME}\\}|#if (${NAME})|(else)|(/if)|\\s*${NAME}\\s*(?:\\|[^{}\\\\]{0,256})?)\\}\\}`,
  "y"
);

const MOVED =
  "a handlebars block that doesn't close under the parent it opened in";

/** The scan's result: why the text is refused (or null), and how many `{{` it read. */
export type Scan = { problem: string | null; tags: number };

/**
 * Scans `text`, at element depth `depth`, continuing the blocks already
 * open in `open` (which it updates). Linear: every search starts where the
 * last one ended, and each tag is one sticky match of bounded length.
 */
export function scanHandlebars(
  text: string,
  open: OpenBlock[],
  depth = 0,
  stage: Stage = "compiled"
): Scan {
  const re = stage === "source" ? SOURCE_TAG : COMPILED_TAG;
  let tags = 0;
  let from = 0;
  for (;;) {
    const at = text.indexOf("{{", from);
    if (at === -1) {
      return { problem: null, tags };
    }
    tags += 1;
    if (at > 0 && text.charAt(at - 1) === "\\") {
      return {
        problem: "\\{{ (an escaped handlebars tag) is not allowed",
        tags,
      };
    }
    re.lastIndex = at;
    const m = re.exec(text);
    if (m === null) {
      return {
        problem: `handlebars tag not in the allowlist: ${JSON.stringify(text.slice(at, at + 24))}`,
        tags,
      };
    }
    const end = at + m[0].length;
    // handlebars.js closes `{{x}}}` at `}}}` (and then throws): refuse it, so
    // every allowed tag ends at the same `}}` in both lexers.
    if (text.charAt(end) === "}" && !m[0].startsWith("{{{")) {
      return {
        problem:
          "} right after a handlebars tag (handlebars.js reads }}} as one close)",
        tags,
      };
    }
    const problem = structure(m, open, depth);
    if (problem !== null) {
      return { problem, tags };
    }
    from = end;
  }
}

function structure(
  m: RegExpExecArray,
  open: OpenBlock[],
  depth: number
): string | null {
  if (m[1] !== undefined) {
    if (open.length >= MAX_OPEN_BLOCKS) {
      return `more than ${MAX_OPEN_BLOCKS} open handlebars blocks`;
    }
    open.push({ depth });
    return null;
  }
  if (m[2] !== undefined || m[3] !== undefined) {
    const top = open.at(-1);
    if (top === undefined) {
      return m[2] !== undefined
        ? "{{else}} outside a block"
        : "{{/if}} closes no open block here";
    }
    if (top.depth !== depth) {
      return MOVED;
    }
    if (m[3] !== undefined) {
      open.pop();
    }
  }
  return null;
}
