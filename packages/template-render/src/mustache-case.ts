/**
 * Normalize Handlebars mustache tokens in plain-text output.
 *
 * `@react-email/render({ plainText: true })` uppercases `<Heading>` content
 * via html-to-text's default h1 behavior. When a template puts Handlebars
 * syntax inside a heading, the plain-text version contains tokens like
 * `{{#IF FIRSTNAME}}` instead of `{{#if firstName}}`. SES Handlebars is
 * case-sensitive — it will not recognize `#IF` as the `if` block helper
 * and reports the variable `IF` as missing from the rendering data.
 *
 * This function restores the original casing of known Handlebars keywords
 * (if/unless/each/with/else) and known template variable names so the
 * plain-text body parses identically to the HTML body at SES send time.
 *
 * Tokens whose names are not in either the keyword set or the canonical
 * variable set are left untouched — we only rewrite what we know.
 *
 * Not yet replaceable by upstream. `@react-email/render` 2.1.0 added
 * `unstableToPlainText`, which sidesteps html-to-text and does preserve the
 * casing this function exists to restore. It is not usable yet: measured on
 * 2.1.0, it prefixes the body with a literal `$htmlheadbody`, leaks raw
 * `[if mso]><i style=...` conditional comments around every `<Button>`, and
 * appends a trailing `/$`. Worse output than the problem it solves. Re-measure
 * when it drops the `unstable` prefix — this whole module goes away when it does.
 */

const HANDLEBARS_BLOCK_HELPERS = new Set(["if", "unless", "each", "with"]);

export function normalizePlainTextMustaches(
  text: string,
  canonicalVars: Set<string>
): string {
  // Lowercased lookup for the full identifier — handles both bare names
  // (`firstName`) and dotted paths (`contact.firstName`). The production
  // canonical set is built by scanning the original HTML output, which
  // preserves case, so full paths are always present when they should be.
  const canonicalByLower = new Map<string, string>();
  for (const name of canonicalVars) {
    canonicalByLower.set(name.toLowerCase(), name);
  }

  // Restore an identifier that may contain dots (e.g. CONTACT.FIRSTNAME).
  // Returns the original input unchanged when the lowercased form isn't
  // in the canonical set — being conservative is safer than guessing,
  // since a wrong guess just produces a different SES rejection error
  // while leaving the author with no obvious fix.
  function restoreIdentifier(name: string): string {
    return canonicalByLower.get(name.toLowerCase()) ?? name;
  }

  // Token regex: optional sigil, dotted name, optional space-separated args.
  // The name group now allows dots so {{CONTACT.FIRSTNAME}} matches as a
  // single token instead of leaving the trailing `.FIRSTNAME` unmatched.
  return text.replace(
    /\{\{([#/]?)([A-Z][A-Z0-9_]*(?:\.[A-Z0-9_]+)*)((?:\s+[A-Z0-9_.]+)*)\s*\}\}/g,
    (match, sigil: string, name: string, args: string) => {
      const lower = name.toLowerCase();
      const isHelper = lower === "else" || HANDLEBARS_BLOCK_HELPERS.has(lower);
      const restoredArgs = args
        .split(/\s+/)
        .filter(Boolean)
        .map(restoreIdentifier)
        .join(" ");
      if (isHelper) {
        const suffix = restoredArgs ? ` ${restoredArgs}` : "";
        return `{{${sigil}${lower}${suffix}}}`;
      }
      // Not a helper — restore the dotted identifier if its full form
      // is in the canonical set. Variables don't take trailing arguments,
      // so leave any template that has both a non-helper name AND args
      // alone.
      if (!args && canonicalByLower.has(lower)) {
        return `{{${sigil}${canonicalByLower.get(lower)}}}`;
      }
      return match;
    }
  );
}

// JavaScript's `\s`, which is also what `String.prototype.trim` removes.
const WHITESPACE = /\s/;
const isWs = (ch: string | undefined): boolean =>
  ch !== undefined && WHITESPACE.test(ch);
const NAME_CHAR = /[a-zA-Z0-9_.]/;
const isNameChar = (ch: string | undefined): boolean =>
  ch !== undefined && NAME_CHAR.test(ch);
const LETTER = /[a-zA-Z]/;
const WHITESPACE_RUN = /\s+/;
const isLetter = (ch: string | undefined): boolean =>
  ch !== undefined && LETTER.test(ch);
const isArgChar = (ch: string | undefined): boolean =>
  isNameChar(ch) || isWs(ch);

/**
 * The first `}` at or after a position, for positions that only move
 * forward, and the length of the whitespace run right before it. Each `}`
 * is found once and its run counted once, so all queries together are
 * linear in the text. Exported for its test only.
 *
 * `from` must never decrease between calls: the cached `}` is reused while
 * it lies at or after `from`, so after a rewind it may not be the first.
 */
export function braceFinder(text: string): (from: number) => {
  at: number;
  trailing: number;
} {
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

/**
 * Scan compiled HTML for every Handlebars identifier it references —
 * bare variables (`{{firstName}}`), fallback syntax (`{{firstName|there}}`),
 * and block-helper arguments (`{{#if firstName}}`). The HTML render
 * preserves authoring case, so this set is the source of truth for
 * restoring identifiers that html-to-text uppercased in the plain-text
 * render.
 */
export function extractCanonicalVars(html: string): Set<string> {
  const vars = new Set<string>();
  // Fallbacks are bounded: an unbounded `[^}]*` costs O(rest of the text)
  // for every `{{a|` with no `}` after it. No class overlaps another, but
  // each such `{{a|` still scans and backtracks over up to 256 characters,
  // so this is O(256 n), not a small-constant linear scan (087 review 7;
  // the bounds test times it).
  for (const m of html.matchAll(
    /\{\{([a-zA-Z0-9_.]+)(?:\|[^}]{0,256})?\}\}/g
  )) {
    if (m[1]) {
      vars.add(m[1]);
    }
  }
  for (const arg of blockArguments(html)) {
    vars.add(arg);
  }
  return vars;
}

/**
 * The argument words of every `{{#helper args}}` and `{{/helper args}}`, in
 * order. A hand-scan with exactly the old regex's matches:
 *   /\{\{[#/][a-zA-Z]+\s+([a-zA-Z0-9_.\s]{1,256}?)\s*\}\}/g
 * whose `\s+`, lazy argument list and `\s*` all overlap on whitespace, so
 * `{{#if ` and 20k spaces took over a minute (087). The arguments run to the
 * first character outside `[a-zA-Z0-9_.\s]`, which must start `}}`; they
 * matched when they start with whitespace, are not a single whitespace
 * character, and are 256 characters at most once trimmed.
 */
function blockArguments(html: string): string[] {
  const args: string[] = [];
  let at = html.indexOf("{{");
  while (at !== -1) {
    let p = at + 2;
    const sigil = html[p];
    let end = -1;
    if (sigil === "#" || sigil === "/") {
      p += 1;
      const helper = p;
      while (isLetter(html[p])) {
        p += 1;
      }
      const from = p;
      while (p > helper && isArgChar(html[p])) {
        p += 1;
      }
      const list = html.slice(from, p);
      if (p > helper && isWs(list[0]) && html.startsWith("}}", p)) {
        const words = list.trim();
        if (words === "" ? list.length >= 2 : words.length <= 256) {
          for (const word of words.split(WHITESPACE_RUN)) {
            if (word) {
              args.push(word);
            }
          }
          end = p + 2;
        }
      }
    }
    at = html.indexOf("{{", end === -1 ? at + 1 : end);
  }
  return args;
}

/**
 * Normalize a plain-text email body for SES, restoring Handlebars keyword
 * and identifier casing that the HTML→text conversion destroyed (h1/Heading
 * content gets uppercased, so `{{#if firstName}}` becomes `{{#IF FIRSTNAME}}`
 * — which SES rejects as a missing `IF` attribute at send time). Pass the
 * compiled HTML the text was derived from; it supplies the canonical casing.
 */
export function normalizePlainTextForSes(text: string, html: string): string {
  return normalizePlainTextMustaches(text, extractCanonicalVars(html));
}

/**
 * Convert our variable name (dot notation) to SES-compatible format (camelCase)
 * Examples:
 *   - "contact.email" → "contactEmail"
 *   - "contact.firstName" → "contactFirstName"
 *   - "organization.name" → "organizationName"
 *   - "unsubscribeUrl" → "unsubscribeUrl" (no change)
 */
export function toSesVariableName(name: string): string {
  if (!name.includes(".")) {
    return name;
  }

  const parts = name.split(".");
  return parts
    .map((part, index) =>
      index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)
    )
    .join("");
}

/**
 * Transform HTML content to use SES-compatible variable names
 * Handles both simple and fallback formats:
 *   - {{contact.email}} → {{contactEmail}}
 *   - {{firstName|there}} → {{#if contactFirstName}}{{contactFirstName}}{{else}}there{{/if}}
 *
 * SES uses Handlebars syntax for conditionals.
 */
export function transformVariablesForSes(html: string): string {
  // A hand-scan with exactly the old regex's matches and output:
  //   /\{\{\s*([a-zA-Z0-9_.]+)(?:\s*\|\s*([^}]{0,256}))?\s*\}\}/g
  // with the fallback trimmed. That regex was quadratic: its unbounded `\s*`
  // runs overlap `[^}]{0,256}`, so `{{a|` and 20k spaces took over a minute
  // (088's finding). The fallback region ends at the first `}`, which must
  // start `}}`; it matched when the region, trimmed, is 256 characters at
  // most. Every run scanned here is scanned once (087).
  const firstBrace = braceFinder(html);
  const out: string[] = [];
  let copied = 0;
  let at = html.indexOf("{{");
  while (at !== -1) {
    const m = mustacheAt(html, at, firstBrace);
    if (m === null) {
      at = html.indexOf("{{", at + 1);
      continue;
    }
    out.push(html.slice(copied, at));
    const sesName = toSesVariableName(m.name);
    out.push(
      m.fallback === undefined
        ? `{{${sesName}}}`
        : `{{#if ${sesName}}}{{${sesName}}}{{else}}${m.fallback}{{/if}}`
    );
    copied = m.end;
    at = html.indexOf("{{", m.end);
  }
  out.push(html.slice(copied));
  return out.join("");
}

/** The `{{name}}` or `{{name|fallback}}` tag at `start`, or null. */
function mustacheAt(
  html: string,
  start: number,
  firstBrace: ReturnType<typeof braceFinder>
): { name: string; fallback: string | undefined; end: number } | null {
  let p = start + 2;
  while (isWs(html[p])) {
    p += 1;
  }
  const nameStart = p;
  while (isNameChar(html[p])) {
    p += 1;
  }
  if (p === nameStart) {
    return null;
  }
  const name = html.slice(nameStart, p);
  while (isWs(html[p])) {
    p += 1;
  }
  if (html.startsWith("}}", p)) {
    return { name, fallback: undefined, end: p + 2 };
  }
  if (html[p] !== "|") {
    return null;
  }
  const from = p + 1;
  // `from` strictly increases from call to call, as braceFinder requires:
  // the next `{{` is searched at or after this `|` (after a match, after
  // its `}}`; after a failure, from start + 1, and a start that reaches a
  // `|` has its name and `|` after it). Never rewind the scan past `p`.
  const brace = firstBrace(from);
  if (brace.at === -1 || html[brace.at + 1] !== "}") {
    return null;
  }
  const length = brace.at - from;
  let leading = 0;
  while (leading < length && isWs(html[from + leading])) {
    leading += 1;
  }
  // All whitespace: the fallback is empty. Otherwise the run before the `}`
  // lies inside the region.
  const trailing = leading === length ? 0 : brace.trailing;
  const fallback = html.slice(from + leading, brace.at - trailing);
  if (fallback.length > 256) {
    return null;
  }
  return { name, fallback, end: brace.at + 2 };
}

/**
 * Build the data dict a `transformVariablesForSes`-transformed template needs.
 *
 * The transform rewrites `{{contact.firstName}}` to `{{contactFirstName}}`, so
 * the data has to carry that key shape or the variable renders empty. Callers
 * hand us three different shapes — nested objects (the broadcast preview, via
 * `nestKeys`), flat dotted keys (the test-send modal and template `testData`
 * exports), and already-flat camelCase — so all three are normalized and
 * merged. The caller's own keys win over anything derived.
 */
export function buildSesRenderData(
  data: Record<string, unknown>
): Record<string, unknown> {
  const fromDottedKeys: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    fromDottedKeys[toSesVariableName(key)] = value;
  }
  return { ...flattenVariablesForSes(data), ...fromDottedKeys, ...data };
}

/**
 * Build SES template data object with flattened variable names
 * Input: { contact: { email: "foo@bar.com", firstName: "John" }, unsubscribeUrl: "..." }
 * Output: { contactEmail: "foo@bar.com", contactFirstName: "John", unsubscribeUrl: "..." }
 */
export function flattenVariablesForSes(
  data: Record<string, unknown>
): Record<string, string> {
  const result: Record<string, string> = {};

  function flatten(obj: Record<string, unknown>, prefix = "") {
    for (const [key, value] of Object.entries(obj)) {
      const newKey = prefix
        ? `${prefix}${key.charAt(0).toUpperCase()}${key.slice(1)}`
        : key;

      if (value && typeof value === "object" && !Array.isArray(value)) {
        flatten(value as Record<string, unknown>, newKey);
      } else {
        // SES requires string values
        result[newKey] = value != null ? String(value) : "";
      }
    }
  }

  flatten(data);
  return result;
}
