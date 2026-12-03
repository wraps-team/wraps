// A frozen copy of the regex implementations of `transformVariablesForSes`
// and `extractCanonicalVars` as of 087's ca6e0e7a, before they became
// hand-scans (087, 088's finding: both regexes were quadratic in
// whitespace). The tests compare the scans against these, byte for byte.
// Never edit them; they are the reference.
// (packages/template-render/src/__tests__/frozen-mustache-case.ts is the
// same copy, for its edge cases and random strings.)

function toSesVariableName(name: string): string {
  if (!name.includes(".")) {
    return name;
  }
  return name
    .split(".")
    .map((part, index) =>
      index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)
    )
    .join("");
}

export function frozenTransformVariablesForSes(html: string): string {
  return html.replace(
    /\{\{\s*([a-zA-Z0-9_.]+)(?:\s*\|\s*([^}]{0,256}))?\s*\}\}/g,
    (_match, varName, fallback) => {
      const sesName = toSesVariableName(varName);
      if (fallback !== undefined) {
        const trimmedFallback = fallback.trim();
        return `{{#if ${sesName}}}{{${sesName}}}{{else}}${trimmedFallback}{{/if}}`;
      }
      return `{{${sesName}}}`;
    }
  );
}

export function frozenExtractCanonicalVars(html: string): Set<string> {
  const vars = new Set<string>();
  for (const m of html.matchAll(
    /\{\{([a-zA-Z0-9_.]+)(?:\|[^}]{0,256})?\}\}/g
  )) {
    if (m[1]) {
      vars.add(m[1]);
    }
  }
  for (const m of html.matchAll(
    /\{\{[#/][a-zA-Z]+\s+([a-zA-Z0-9_.\s]{1,256}?)\s*\}\}/g
  )) {
    for (const arg of (m[1] ?? "").split(/\s+/)) {
      if (arg) {
        vars.add(arg);
      }
    }
  }
  return vars;
}
