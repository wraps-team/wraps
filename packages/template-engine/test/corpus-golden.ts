// The frozen corpus golden (plan 099c1). `buildCorpusGolden` runs today's
// `compile` and `render` over every corpus template and collects the fields
// the symbolic-mode work must not change. Only
// `test/scripts/freeze-corpus-goldens.ts` writes the JSON file; the test in
// `corpus.test.ts` reads it back with `toEqual`.
import { join } from "node:path";
import { compile, render, type VariableSchemaEntry } from "../src/index";
import { CORPUS, corpusTemplates, loadFiles } from "./helpers";

export const GOLDEN_PATH = join(
  import.meta.dirname,
  "__snapshots__",
  "corpus-compiled.json"
);

/** Every template's variable schema in symbolic mode. Only the freeze script writes it, with `--symbolic`. */
export const SYMBOLIC_SCHEMA_PATH = join(
  import.meta.dirname,
  "__snapshots__",
  "corpus-variable-schema-symbolic.json"
);

export type CorpusGoldenEntry = {
  compiledHtml: string;
  compiledText: string;
  variables: unknown;
  variableSchema: unknown;
  subject: string;
  previewText: string | null;
  emailType: string;
  testData: unknown;
  issues: unknown;
  codeOnly: boolean;
  /** `render({ props: testData })`: the canvas baseline. */
  renderHtml: string;
  renderText: string;
  renderIssues: unknown;
};

export type CorpusGolden = Record<string, CorpusGoldenEntry>;

/** Today's output for one corpus template, in JSON form (no `undefined`). */
export async function corpusGoldenEntry(
  entry: string,
  files: Record<string, string>
): Promise<CorpusGoldenEntry> {
  const moduleSet = { entry, files };
  const compiled = await compile(moduleSet);
  const rendered = await render(moduleSet, { props: compiled.testData });
  return JSON.parse(
    JSON.stringify({
      compiledHtml: compiled.compiledHtml,
      compiledText: compiled.compiledText,
      variables: compiled.variables,
      variableSchema: compiled.variableSchema,
      subject: compiled.subject,
      previewText: compiled.previewText ?? null,
      emailType: compiled.emailType,
      testData: compiled.testData,
      issues: compiled.issues,
      codeOnly: compiled.codeOnly,
      renderHtml: rendered.html,
      renderText: rendered.text,
      renderIssues: rendered.issues,
    })
  ) as CorpusGoldenEntry;
}

/** Today's output for every corpus template. */
export async function buildCorpusGolden(): Promise<CorpusGolden> {
  const files = loadFiles(CORPUS);
  const out: CorpusGolden = {};
  for (const entry of corpusTemplates()) {
    out[entry] = await corpusGoldenEntry(entry, files);
  }
  return out;
}

/** Every corpus template's variable schema in symbolic mode. Throws on any issue. */
export async function corpusSymbolicSchemas(): Promise<
  Record<string, VariableSchemaEntry[]>
> {
  const files = loadFiles(CORPUS);
  const out: Record<string, VariableSchemaEntry[]> = {};
  for (const entry of corpusTemplates()) {
    const r = await compile({ entry, files }, { symbolic: true });
    if (r.issues.length > 0) {
      throw new Error(`${entry}: ${JSON.stringify(r.issues)}`);
    }
    out[entry] = r.variableSchema;
  }
  return out;
}
