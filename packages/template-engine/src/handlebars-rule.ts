// The handlebars rule of `verifyHtml` (087 reviews 3, 4 and 5).
//
// `compiledHtml` is a Handlebars template: SES, the dashboard preview and
// the test sends all evaluate it (after `transformVariablesForSes`), and
// none of them escape values. A tag or block that crosses an attribute
// value removes or keeps raw markup around it, which can flip quote parity
// and turn text React wrote as an attribute value into attribute names (an
// event handler).
//
// The rule is an allowlist (Jarod's decision on review 4). handlebars.js's
// lexer has escapes, comments, whitespace control, segment literals and
// strings, each closing somewhere other than "the first }}", and keywords
// that change what a tag does; any of them lets a template steer how
// substitution parses the markup around it. So every `{{` must begin
// exactly one of five forms:
//
//   {{NAME}}  {{{NAME}}}  {{#if NAME}}  {{else}}  {{/if}}
//
// At the compiled stage a NAME is one segment, [A-Za-z_][A-Za-z0-9_]{0,63};
// at the source stage only, it may be dot-separated segments of
// [A-Za-z_][A-Za-z0-9_]*, none empty, at most 64 characters. Either way its
// first segment isn't `else`, `if`, `this` or `each`. There is no other whitespace, no `\` right before the `{{` and
// no `}` right after the `}}`. Anything else (comments, `~`, `[`, quotes,
// partials, `{{#each}}`, `{{#unless}}`, helpers) is refused.
//
// What that pins, without modelling handlebars.js's lexer: each allowed
// tag ends at the same `}}` in both lexers, and has the same role there (a
// variable, an `#if` opening, an `else` branch, a close), because the
// keyword rule keeps `{{else.}}`-style names from lexing as a branch. And
// at the compiled stage `verifyHtml` also requires that
// `transformVariablesForSes` leaves the HTML unchanged, so the string it
// checked is the string a send evaluates.
//
// Before the transform (render's HTML, the "source" stage) the source
// forms `{{ NAME }}` and `{{NAME|fallback}}` are allowed too: the fallback
// holds no `{`, `}` or `\`, and the transform turns both into the five
// forms. Only `compiledHtml`, or HTML re-checked at the compiled stage, may
// reach a Handlebars path.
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

// A NAME is dot-separated segments, none empty, 64 characters at most (the
// first lookahead). Its first segment may not be a keyword (the second):
// handlebars.js lexes `{{else` followed by any non-word character as an
// else branch (`else\b`), so `{{else.}}` is a branch, not a variable (087
// review 5); `if`, `this` and `each` are refused with it.
const KEYWORD = "(?!(?:else|if|this|each)(?![A-Za-z0-9_]))";
const SEGMENT = "[A-Za-z_][A-Za-z0-9_]*";
const NAME = `(?![A-Za-z0-9_.]{65})${KEYWORD}${SEGMENT}(?:\\.${SEGMENT})*`;
// At the compiled stage, no dots: transformVariablesForSes camel-cases a
// dotted `{{NAME}}` but leaves `{{#if a.b}}` alone, and SES's data keys are
// flattened (`aB`), so a dotted `#if` would always be false (087 review 6).
const FLAT_NAME = `${KEYWORD}[A-Za-z_][A-Za-z0-9_]{0,63}`;
// Capture groups: 1 the name after `#if `, 2 `else`, 3 `/if`.
const COMPILED_TAG = new RegExp(
  `\\{\\{(?:\\{${FLAT_NAME}\\}|#if (${FLAT_NAME})|(else)|(/if)|${FLAT_NAME})\\}\\}`,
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

// Capture groups: 1 the name of a bare `{{{NAME}}}`, 2 the name after
// `#if `, 3 `else`, 4 `/if`, 5 the name of a bare `{{NAME}}`.
const GUARD_TAG = new RegExp(
  `\\{\\{(?:\\{(${FLAT_NAME})\\}|#if (${FLAT_NAME})|(else)|(/if)|(${FLAT_NAME}))\\}\\}`,
  "y"
);

/** An open `{{#if NAME}}` during `bareUnguardedNames`' scan. */
type GuardFrame = { name: string; inElse: boolean };

/**
 * The names `text` renders bare (`{{NAME}}` or `{{{NAME}}}`) at least once
 * outside the then-branch of an `{{#if NAME}}` on the same name. A use in
 * the `{{else}}` branch of its own `#if` is not guarded.
 *
 * For compiled HTML (after `verifyHtml`, so only the five forms remain) and
 * for a transformed subject, which isn't verified (099b scans the row's
 * subject at send time): a `{{` that begins none of the five forms is
 * skipped, and stray `{{else}}`/`{{/if}}` are ignored, so it never throws. Linear: every search starts where the last one ended,
 * each tag is one bounded sticky match, and the guard check walks at most
 * `MAX_OPEN_BLOCKS` frames. A `#if` past that cap isn't pushed (its body is
 * scanned as unguarded); its `else` and `/if` are matched to it by count.
 */
export function bareUnguardedNames(text: string): Set<string> {
  const names = new Set<string>();
  const open: GuardFrame[] = [];
  let unpushed = 0;
  let at = text.indexOf("{{");
  while (at !== -1) {
    GUARD_TAG.lastIndex = at;
    const m = GUARD_TAG.exec(text);
    if (m === null) {
      at = text.indexOf("{{", at + 1);
      continue;
    }
    const bare = m[1] ?? m[5];
    if (bare !== undefined) {
      if (!open.some((f) => f.name === bare && !f.inElse)) {
        names.add(bare);
      }
    } else if (m[2] !== undefined) {
      if (unpushed > 0 || open.length >= MAX_OPEN_BLOCKS) {
        unpushed += 1;
      } else {
        open.push({ name: m[2], inElse: false });
      }
    } else if (unpushed > 0) {
      if (m[4] !== undefined) {
        unpushed -= 1;
      }
    } else if (m[3] !== undefined) {
      const top = open.at(-1);
      if (top !== undefined) {
        top.inElse = true;
      }
    } else {
      open.pop();
    }
    at = text.indexOf("{{", at + m[0].length);
  }
  return names;
}
