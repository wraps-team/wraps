import {
  normalizePlainTextMustaches,
  toSesVariableName,
  transformVariablesForSes,
} from "@wraps/template-render";
import { issueMessage } from "./interpreter";
import { type ParsedEntry, parseEntry } from "./parse";
import { evaluate, renderEvaluated } from "./render";
import type { Issue, ModuleSet } from "./types";
import {
  BudgetExceeded,
  LIMITS,
  refuseSymbolic,
  toJson,
  Unsupported,
} from "./values";
import {
  deriveVariableSchema,
  type VariableSchemaEntry,
} from "./variable-schema";
import { verifyHtml } from "./verify";

export type TemplateVariable = { name: string; fallback?: string };

// The fallback is bounded: an unbounded `[^}]*` costs O(rest of the text)
// for every `{{a|` with no `}` after it (087 review 2, finding 8).
const HTML_VAR = /\{\{([a-zA-Z0-9_.]+)(?:\|[^}]{0,256})?\}\}/g;

/**
 * The canonical variable set the CLI uses to restore plain-text casing
 * (packages/cli/src/utils/email/template-render.ts): `{{name}}` and
 * `{{name|fallback}}` in the HTML, plus every prop name the template read.
 */
export function cliCanonicalVars(
  html: string,
  accessed: Iterable<string>
): Set<string> {
  const vars = new Set<string>(accessed);
  for (const m of html.matchAll(HTML_VAR)) {
    vars.add(m[1] as string);
  }
  return vars;
}

export type CompileOptions = {
  /**
   * Emit every template variable from the engine: a prop read is a variable,
   * and a conditional on one compiles to an `{{#if}}` block holding both
   * branches. Off by default: a prop is then the string `{{name}}`, always
   * truthy, as in the CLI's push.
   */
  symbolic?: boolean;
};

export type CompileResult = {
  /** SES-ready HTML: rendered with placeholder props, then `transformVariablesForSes`. */
  compiledHtml: string;
  /**
   * SES-ready plain text, normalised as the CLI's push does
   * (`normalizePlainTextMustaches` over the HTML's `{{var}}` names plus every
   * prop the template read), then `transformVariablesForSes`.
   */
  compiledText: string;
  /** Same shape and order as the CLI push: variables in the HTML first, then props read only in code. */
  variables: TemplateVariable[];
  /** The `subject` export (the slug when absent), transformed for SES. */
  subject: string;
  previewText: string | undefined;
  emailType: "marketing" | "transactional";
  testData: Record<string, unknown>;
  issues: Issue[];
  /**
   * The template imports something outside the allowlist (design §1.1). The
   * output is then partial: trust it only when `codeOnly` is false and
   * `issues` is empty.
   */
  codeOnly: boolean;
  /**
   * One entry per variable, in the order of `variables` (plan 099a). Always
   * set by `compile`: `[]` for a failed compile.
   */
  variableSchema: VariableSchemaEntry[];
};

const VARIABLE = /\{\{([a-zA-Z0-9_.]+)(?:\|([^}]{0,256}))?\}\}/g;

/**
 * The CLI's `extractVariables` + `mergeVariables` (packages/cli push.ts),
 * plus the SES name of every variable with a `|fallback` at any occurrence
 * (the variable schema's `required` rule). Names in `skip` aren't reported.
 */
function mergeVariables(
  html: string,
  accessed: string[],
  skip: ReadonlySet<string>
): { vars: TemplateVariable[]; fallbackSesNames: Set<string> } {
  const vars: TemplateVariable[] = [];
  const seen = new Set<string>(skip);
  const fallbackSesNames = new Set<string>();
  for (const m of html.matchAll(VARIABLE)) {
    const name = m[1] as string;
    if (m[2] !== undefined) {
      fallbackSesNames.add(toSesVariableName(name));
    }
    if (!seen.has(name)) {
      seen.add(name);
      const fallback = m[2]?.trim();
      vars.push(fallback === undefined ? { name } : { name, fallback });
    }
  }
  for (const name of accessed) {
    if (!seen.has(name)) {
      seen.add(name);
      vars.push({ name });
    }
  }
  return { vars, fallbackSesNames };
}

const NONE: ReadonlySet<string> = new Set();
/**
 * Handlebars keywords, which `VARIABLE` reads as names (`{{else}}`). Default
 * mode reports them, as the CLI's push does; symbolic mode doesn't.
 */
const KEYWORDS: ReadonlySet<string> = new Set(["else", "if", "this", "each"]);

function slugOf(entry: string): string {
  const base = entry.slice(entry.lastIndexOf("/") + 1);
  return base.replace(/\.(tsx|ts|jsx|js)$/, "");
}

function failed(slug: string, issue: Issue): CompileResult {
  return {
    compiledHtml: "",
    compiledText: "",
    variables: [],
    subject: slug,
    previewText: undefined,
    emailType: "marketing",
    testData: {},
    issues: [issue],
    codeOnly: false,
    variableSchema: [],
  };
}

/**
 * Compile a template the way the CLI's push does (render with placeholder
 * props, read the module exports, transform for SES), without executing any
 * template code. Never throws: anything unexpected becomes an issue.
 */
export async function compile(
  moduleSet: ModuleSet,
  options: CompileOptions = {}
): Promise<CompileResult> {
  return (await compileParts(moduleSet, options)).result;
}

/**
 * `compile`'s result with what deriving the variable schema needs beside it:
 * the parsed entry (null when the compile failed before or outside the
 * parse) and the `|fallback` names. Internal: not exported from the index.
 */
export type CompileParts = {
  result: CompileResult;
  parsed: ParsedEntry | null;
  fallbackSesNames: Set<string>;
};

export async function compileParts(
  moduleSet: ModuleSet,
  options: CompileOptions = {}
): Promise<CompileParts> {
  try {
    return await compileOrThrow(moduleSet, options.symbolic === true);
  } catch (err) {
    return {
      result: failed(slugOf(moduleSet.entry), {
        at: "module",
        message: `compile failed: ${err instanceof Error ? err.message : String(err)}`,
      }),
      parsed: null,
      fallbackSesNames: new Set(),
    };
  }
}

async function compileOrThrow(
  moduleSet: ModuleSet,
  symbolic: boolean
): Promise<CompileParts> {
  const slug = slugOf(moduleSet.entry);
  let parsed: ParsedEntry;
  try {
    parsed = parseEntry(moduleSet);
  } catch (err) {
    return {
      result: failed(slug, {
        at: "module",
        message: err instanceof Error ? err.message : String(err),
      }),
      parsed: null,
      fallbackSesNames: new Set(),
    };
  }
  const ev = evaluate(moduleSet, { symbolic }, parsed);
  const rendered = await renderEvaluated(ev);
  const issues = rendered.issues;

  const readExport = (name: string): unknown => {
    try {
      if (!ev.runtime.hasExport(moduleSet.entry, name)) {
        return;
      }
      // A component can assign a prop to a module-level `let` it exports.
      const value = ev.runtime.exported(moduleSet.entry, name);
      refuseSymbolic(value, "an export");
      return value;
    } catch (err) {
      const message =
        err instanceof BudgetExceeded ? err.message : issueMessage(err);
      if (message === null) {
        throw err;
      }
      issues.push({ at: `export ${name}`, message });
      return;
    }
  };

  const subjectExport = readExport("subject");
  const subject =
    typeof subjectExport === "string" && subjectExport ? subjectExport : slug;
  const emailTypeExport = readExport("emailType");
  const emailType =
    emailTypeExport === "transactional" ? "transactional" : "marketing";
  const previewExport = readExport("previewText");
  const previewText =
    typeof previewExport === "string" ? previewExport : undefined;
  const testDataExport = readExport("testData");
  let testData: Record<string, unknown> = {};
  if (testDataExport !== undefined) {
    // Walked over the domain, never through JSON.stringify: no toJSON call,
    // and the size is charged and capped (087 review 2, finding 7).
    try {
      const json = toJson(testDataExport, ev.runtime);
      if (json === null || typeof json !== "object" || Array.isArray(json)) {
        issues.push({
          at: "export testData",
          message: "testData is not a JSON object",
        });
      } else {
        testData = json as Record<string, unknown>;
      }
    } catch (err) {
      if (!(err instanceof Unsupported || err instanceof BudgetExceeded)) {
        throw err;
      }
      issues.push({ at: "export testData", message: err.message });
    }
  }

  const html = rendered.html;
  const text = normalizePlainTextMustaches(
    rendered.text,
    cliCanonicalVars(html, ev.accessed)
  );
  const merged = mergeVariables(
    html,
    rendered.variables,
    symbolic ? KEYWORDS : NONE
  );
  let variables = merged.vars;
  const longName = variables.find((v) => v.name.length > LIMITS.variableName);
  if (variables.length > LIMITS.variables || longName) {
    issues.push({
      at: "module",
      message: longName
        ? `variable name over ${LIMITS.variableName} characters`
        : `more than ${LIMITS.variables} variables`,
    });
    variables = variables
      .filter((v) => v.name.length <= LIMITS.variableName)
      .slice(0, LIMITS.variables);
  }
  // The string SES, the preview and the test sends evaluate, and 097
  // re-checks: verified after the transform, not only before it (087 review
  // 3, finding 1). A finding drops the output.
  let compiledHtml = transformVariablesForSes(html);
  let compiledText = transformVariablesForSes(text);
  const problems = compiledHtml === "" ? [] : verifyHtml(compiledHtml);
  if (problems.length > 0) {
    issues.push(...problems);
    compiledHtml = "";
    compiledText = "";
  }
  return {
    result: {
      compiledHtml,
      compiledText,
      variables,
      subject: transformVariablesForSes(subject),
      previewText,
      emailType,
      testData,
      issues,
      codeOnly: parsed.closure.codeOnlyReasons.length > 0,
      variableSchema: deriveVariableSchema(
        parsed,
        variables,
        compiledHtml,
        testData,
        merged.fallbackSesNames
      ),
    },
    parsed,
    fallbackSesNames: merged.fallbackSesNames,
  };
}
