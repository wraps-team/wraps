import {
  normalizePlainTextMustaches,
  transformVariablesForSes,
} from "@wraps/template-render";
import { issueMessage } from "./interpreter";
import { parseEntry } from "./parse";
import { evaluate, renderEvaluated } from "./render";
import type { Issue, ModuleSet } from "./types";
import { BudgetExceeded } from "./values";

export type TemplateVariable = { name: string; fallback?: string };

const HTML_VAR = /\{\{([a-zA-Z0-9_.]+)(?:\|[^}]*)?\}\}/g;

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
};

const VARIABLE = /\{\{([a-zA-Z0-9_.]+)(?:\|([^}]*))?\}\}/g;

/** The CLI's `extractVariables` + `mergeVariables` (packages/cli push.ts). */
function mergeVariables(html: string, accessed: string[]): TemplateVariable[] {
  const vars: TemplateVariable[] = [];
  const seen = new Set<string>();
  for (const m of html.matchAll(VARIABLE)) {
    const name = m[1] as string;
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
  return vars;
}

function slugOf(entry: string): string {
  const base = entry.slice(entry.lastIndexOf("/") + 1);
  return base.replace(/\.(tsx|ts|jsx|js)$/, "");
}

function isJsonObject(v: unknown): v is Record<string, unknown> {
  if (v === null || typeof v !== "object" || Array.isArray(v)) {
    return false;
  }
  try {
    JSON.stringify(v);
    return true;
  } catch {
    // Not serialisable (a cycle): reported by the caller as an issue.
    return false;
  }
}

/**
 * Compile a template the way the CLI's push does (render with placeholder
 * props, read the module exports, transform for SES), without executing any
 * template code. Never throws for template problems.
 */
export async function compile(moduleSet: ModuleSet): Promise<CompileResult> {
  const slug = slugOf(moduleSet.entry);
  let parsed: ReturnType<typeof parseEntry>;
  try {
    parsed = parseEntry(moduleSet);
  } catch (err) {
    return {
      compiledHtml: "",
      compiledText: "",
      variables: [],
      subject: slug,
      previewText: undefined,
      emailType: "marketing",
      testData: {},
      issues: [
        {
          at: "module",
          message: err instanceof Error ? err.message : String(err),
        },
      ],
      codeOnly: false,
    };
  }
  const ev = evaluate(moduleSet, {}, parsed);
  const rendered = await renderEvaluated(ev);
  const issues = rendered.issues;

  const readExport = (name: string): unknown => {
    try {
      if (!ev.runtime.hasExport(moduleSet.entry, name)) {
        return;
      }
      return ev.runtime.exported(moduleSet.entry, name);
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
  if (isJsonObject(testDataExport)) {
    testData = JSON.parse(JSON.stringify(testDataExport)) as Record<
      string,
      unknown
    >;
  } else if (testDataExport !== undefined) {
    issues.push({
      at: "export testData",
      message: "testData is not a JSON object",
    });
  }

  const html = rendered.html;
  const text = normalizePlainTextMustaches(
    rendered.text,
    cliCanonicalVars(html, ev.accessed)
  );
  return {
    compiledHtml: transformVariablesForSes(html),
    compiledText: transformVariablesForSes(text),
    variables: mergeVariables(html, rendered.variables),
    subject: transformVariablesForSes(subject),
    previewText,
    emailType,
    testData,
    issues,
    codeOnly: parsed.closure.codeOnlyReasons.length > 0,
  };
}
