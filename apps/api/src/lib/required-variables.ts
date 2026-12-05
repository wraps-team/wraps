// The send-time required-variable check (plan 099b). A broadcast or workflow
// send through an SES template skips a recipient whose render data lacks a
// variable the template's HTML can't render without, instead of padding it
// with "".
//
// The worker never loads the engine's index: the handlebars rule's subpath
// has no imports.
import type { TemplateVariableSchemaEntry } from "@wraps/db";
import { bareUnguardedNames } from "@wraps/template-engine/handlebars-rule";
import { isSenderSupplied } from "@wraps/template-render";

export type SendTemplate = {
  variableSchema: TemplateVariableSchemaEntry[] | null;
  bundleHash: string | null;
  publishedBundleHash: string | null;
  compiledHtml: string | null;
};

/** At most this many names go into the error and the skip result. */
export const MISSING_LIST_CAP = 20;

const MISSING_PREFIX = "Missing required template variables: ";

/**
 * The SES names a send must have a value for, or `null` when the check is
 * off for this template: no schema, no bundleHash, or SES holds a publish of
 * a different source. Compute it once per chunk or step.
 *
 * The schema comes from the renderer, which runs without tenant isolation,
 * so its `required` is a claim. A name counts only when the trusted side
 * agrees: it is bare and unguarded in the row's own HTML, scanned here, and
 * the sender doesn't fill it. A forged schema can only make fewer names
 * required.
 */
export function requiredSesNames(tmpl: SendTemplate): Set<string> | null {
  if (
    !Array.isArray(tmpl.variableSchema) ||
    tmpl.bundleHash == null ||
    tmpl.bundleHash !== tmpl.publishedBundleHash
  ) {
    return null;
  }
  const required = new Set<string>();
  if (!tmpl.compiledHtml) {
    return required;
  }
  const bare = bareUnguardedNames(tmpl.compiledHtml);
  for (const entry of tmpl.variableSchema) {
    if (
      entry !== null &&
      typeof entry === "object" &&
      entry.required === true &&
      entry.fallback == null &&
      typeof entry.sesName === "string" &&
      bare.has(entry.sesName) &&
      !isSenderSupplied(entry.sesName)
    ) {
      required.add(entry.sesName);
    }
  }
  return required;
}

/**
 * The required names `data` has no value for, sorted, at most
 * `MISSING_LIST_CAP`. Absent, `undefined`, `null` and `""` are missing;
 * `0` and `false` are values. Run it on the final render data: after
 * variable mappings, before the `""` padding.
 */
export function missingFrom(
  required: Set<string>,
  data: Record<string, unknown>
): string[] {
  const missing: string[] = [];
  for (const name of required) {
    const value = Object.hasOwn(data, name) ? data[name] : undefined;
    if (value === undefined || value === null || value === "") {
      missing.push(name);
    }
  }
  return missing.sort().slice(0, MISSING_LIST_CAP);
}

/** The `message_send.error` of a skipped row. */
export function missingVariablesError(missing: readonly string[]): string {
  return `${MISSING_PREFIX}${missing.join(", ")}`;
}

/** The names back out of a skipped row's `error`; `[]` when it has another shape. */
export function parseMissingVariablesError(error: string | null): string[] {
  if (!error?.startsWith(MISSING_PREFIX)) {
    return [];
  }
  return error
    .slice(MISSING_PREFIX.length)
    .split(", ")
    .filter((name) => name.length > 0);
}
