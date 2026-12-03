/**
 * Shared Handlebars helpers used by template compilation, the broadcast
 * variable mapper action, and any preview iframe that needs to substitute
 * variables and evaluate {{#if}}/{{else}}/{{/if}} blocks.
 *
 * Kept in its own module so server actions and client components can import
 * just these helpers without pulling in compile-template.ts's heavy
 * sucrase / @react-email/render dependencies.
 */

import {
  type CompiledTemplate,
  nestKeys as canonicalNestKeys,
  compileTemplate,
} from "@wraps/template-render";
// Subpath import: dependency-free regex, safe to ship to the browser.
import {
  buildSesRenderData,
  transformVariablesForSes,
} from "@wraps/template-render/mustache-case";

/**
 * Bare-word Handlebars tokens that the variable extractor matches but
 * should NOT be surfaced as user variables.
 *
 * The extractor's name pattern `[a-zA-Z0-9_.]+` already skips the
 * common block helper forms `{{#if}}`, `{{/if}}`, `{{#each}}`, `{{/each}}`
 * (because of `#` and `/`). Only two bare words actually slip through:
 *
 *   - `{{else}}` — the alternate branch of an `{{#if}}` or `{{#unless}}`
 *   - `{{this}}` — the current Handlebars context reference
 *
 * Keep this set tight. Adding `if` / `unless` / `each` / `with` here
 * would be misleading because those forms can never appear bare in the
 * extractor's output, and an over-broad set risks filtering future user vars.
 */
export const HANDLEBARS_KEYWORDS = new Set(["else", "this"]);

/**
 * Extract `{{variable}}` / `{{variable|fallback}}` placeholders from a
 * template string (subject line, compiled HTML, etc.).
 *
 * The name pattern is restricted to `[a-zA-Z0-9_.]+` ON PURPOSE: block
 * helper tags like `{{#if firstName}}` and `{{/if}}` must never be
 * extracted as variables (`#` and `/` don't match), and HANDLEBARS_KEYWORDS
 * above is sized to that contract. Don't loosen the pattern.
 *
 * Matches exactly the tags transformVariablesForSes rewrites at publish
 * (whitespace around the name and pipe unbounded, a fallback of at most 256
 * characters once trimmed), so the coverage check and variable mapper see
 * every variable publish will substitute.
 */
export function extractHandlebarsVariables(
  source: string
): Array<{ name: string; fallback?: string }> {
  const vars: Array<{ name: string; fallback?: string }> = [];
  const seen = new Set<string>();
  for (const { name, fallback } of scanMustaches(source)) {
    if (!(seen.has(name) || HANDLEBARS_KEYWORDS.has(name))) {
      seen.add(name);
      vars.push(fallback ? { name, fallback } : { name });
    }
  }
  return vars;
}

// A hand-scan with the matches of template-render's transformVariablesForSes
// (087's mustacheAt; its braceFinder is exported for its test only), i.e. of
// the regex
//   /\{\{\s*([a-zA-Z0-9_.]+)(?:\s*\|\s*([^}]{0,256}))?\s*\}\}/g
// with the fallback trimmed. As a regex it is quadratic: the `\s*` runs
// overlap `[^}]{0,256}`, so one `{{a|` before 4,000 spaces took 2.5 s (plan
// 088). This runs server-side on user HTML (actions/batch.ts coverage
// check), so every run here is scanned once. handlebars.test.ts checks it
// against a frozen copy of the regex on 087's cases.
const WHITESPACE = /\s/;
const NAME_CHAR = /[a-zA-Z0-9_.]/;
const isWs = (ch: string | undefined): boolean =>
  ch !== undefined && WHITESPACE.test(ch);
const isNameChar = (ch: string | undefined): boolean =>
  ch !== undefined && NAME_CHAR.test(ch);

/**
 * The first `}` at or after a position, for positions that only move
 * forward, and the length of the whitespace run right before it. Each `}`
 * and its run are found once.
 *
 * `from` must never decrease between calls: the cached `}` is reused while
 * it lies at or after `from`, so after a rewind it may not be the first.
 */
function braceFinder(
  text: string
): (from: number) => { at: number; trailing: number } {
  let at = -2;
  let trailing = 0;
  return (from) => {
    if (at !== -1 && at < from) {
      at = text.indexOf("}", from);
      trailing = 0;
      while (at - 1 - trailing >= 0 && isWs(text[at - 1 - trailing])) {
        trailing += 1;
      }
    }
    return { at, trailing };
  };
}

function* scanMustaches(
  text: string
): Generator<{ name: string; fallback: string | undefined }> {
  const firstBrace = braceFinder(text);
  let at = text.indexOf("{{");
  while (at !== -1) {
    const m = mustacheAt(text, at, firstBrace);
    if (m === null) {
      at = text.indexOf("{{", at + 1);
      continue;
    }
    yield m;
    at = text.indexOf("{{", m.end);
  }
}

/** The `{{name}}` or `{{name|fallback}}` tag at `start`, or null. */
function mustacheAt(
  text: string,
  start: number,
  firstBrace: ReturnType<typeof braceFinder>
): { name: string; fallback: string | undefined; end: number } | null {
  let p = start + 2;
  while (isWs(text[p])) {
    p += 1;
  }
  const nameStart = p;
  while (isNameChar(text[p])) {
    p += 1;
  }
  if (p === nameStart) {
    return null;
  }
  const name = text.slice(nameStart, p);
  while (isWs(text[p])) {
    p += 1;
  }
  if (text.startsWith("}}", p)) {
    return { name, fallback: undefined, end: p + 2 };
  }
  if (text[p] !== "|") {
    return null;
  }
  // The fallback region ends at the first `}`, which must start `}}`.
  // `from` strictly increases from call to call, as braceFinder requires:
  // the next `{{` is searched at or after this `|` (after a match, after its
  // `}}`; after a failure, from start + 1, and a start that reaches a `|`
  // has its name and `|` after it). Never rewind the scan past `p`.
  const from = p + 1;
  const brace = firstBrace(from);
  if (brace.at === -1 || text[brace.at + 1] !== "}") {
    return null;
  }
  const length = brace.at - from;
  let leading = 0;
  while (leading < length && isWs(text[from + leading])) {
    leading += 1;
  }
  // All whitespace: the fallback is empty. Otherwise the run before the `}`
  // lies inside the region.
  const trailing = leading === length ? 0 : brace.trailing;
  const fallback = text.slice(from + leading, brace.at - trailing);
  if (fallback.length > 256) {
    return null;
  }
  return { name, fallback, end: brace.at + 2 };
}

/**
 * Re-export the canonical `nestKeys` from `@wraps/template-render`. This
 * file used to ship its own copy; the canonical version is now the single
 * source of truth and the dashboard preview, the broadcast variable mapper,
 * the subscription mailer, and any future consumer all share it.
 */
export const nestKeys = canonicalNestKeys;

/**
 * Render compiled template HTML through Handlebars with substitution data
 * so a preview iframe shows what the email will actually look like —
 * including `{{#if}}/{{else}}/{{/if}}` block evaluation and `{{var}}`
 * substitution.
 *
 * The compiled HTML stored in the database keeps its raw `{{var}}`
 * placeholders (so SES and the workflow runtime can substitute per-recipient
 * at send time). This helper is for *display only* in the dashboard.
 *
 * Falls back to the raw HTML if Handlebars compilation fails so a malformed
 * template doesn't blank out the preview pane.
 */
// Bounded cache of compiled templates keyed by html string. The carousel
// re-renders 5 times per recipient swap and the editor re-renders on every
// keystroke; without memoization we'd recompile the same template
// repeatedly. 32 entries is enough for any realistic preview session — when
// full we drop everything and start over (a proper LRU isn't worth the
// complexity at this scale).
//
// The compile + render itself lives in @wraps/template-render so the
// dashboard preview, the test-send endpoint, the workflow worker, and the
// subscription mailer all use the same code path. This module just adds
// the per-html memoization layer that's specific to the browser-side
// preview hot path.
const COMPILE_CACHE_MAX = 32;
const compileCache = new Map<string, CompiledTemplate>();

function getCompiledTemplate(html: string): CompiledTemplate {
  const cached = compileCache.get(html);
  if (cached) {
    return cached;
  }
  // Transform inside the cache so it runs once per template, not once per
  // render — this cache exists for the preview hot path.
  const tmpl = compileTemplate(transformVariablesForSes(html));
  if (compileCache.size >= COMPILE_CACHE_MAX) {
    compileCache.clear();
  }
  compileCache.set(html, tmpl);
  return tmpl;
}

/**
 * Render a compiled template the way a send would.
 *
 * `transformVariablesForSes` first (inside the compile cache), exactly like the
 * batch sender and the workflow step handlers: stored `compiledHtml` holds the
 * authoring syntax (`{{firstName|there}}`, `{{contact.firstName}}`), and
 * Handlebars cannot parse it — `|` is block-params syntax, so a fallback
 * variable is a compile error, not a substitution. Untransformed, a preview
 * silently fell back to raw `{{...}}` and a test send failed with a Handlebars
 * parse error while the real broadcast rendered fine.
 *
 * `buildSesRenderData` widens the data to the key shape the transformed
 * template expects, whichever shape the caller passed.
 */
export function renderForPreview(
  html: string,
  data: Record<string, unknown>
): string {
  if (!html) {
    return html;
  }
  return getCompiledTemplate(html)(buildSesRenderData(data));
}

// Variables that usually hold a paragraph rather than a word, so a form gives
// them a textarea. An <input> cannot hold a newline at all — text pasted into
// one is silently flattened — which is how a broadcast's {{content}} lost its
// line breaks before reaching the renderer.
const LONG_FORM_NAME_PATTERN =
  /content|body|message|paragraph|description|markdown|html/i;

/**
 * Shared by the broadcast variable mapper and the send-test form so the same
 * variable does not get a textarea in one and a single-line input in the other.
 *
 * Deliberately no length heuristic: this is recomputed on every render, so a
 * "value is long now" rule would swap <Input> for <Textarea> mid-keystroke and
 * unmount the focused element. Newlines only arrive from loaded data, never
 * from typing, so that check is stable while the user types.
 */
export function isLongFormVariable(name: string, value: string): boolean {
  return LONG_FORM_NAME_PATTERN.test(name) || value.includes("\n");
}
