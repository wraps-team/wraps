// Corpus gate (plan 087 step 8): every repo template renders byte-identical
// to the CLI's esbuild + @react-email/render path (the no-op apply and the
// op round-trips are in corpus-ops.test.ts). Port of the spike's run.mjs.
import { readFileSync } from "node:fs";
import {
  extractCanonicalVars,
  normalizePlainTextMustaches,
  transformVariablesForSes,
} from "@wraps/template-render";
import { describe, expect, it } from "vitest";
import {
  compile,
  parse,
  render,
  type VariableSchemaEntry,
  verifyHtml,
} from "../src/index";
import {
  type CorpusGolden,
  corpusGoldenEntry,
  GOLDEN_PATH,
} from "./corpus-golden";
import {
  frozenExtractCanonicalVars,
  frozenTransformVariablesForSes,
} from "./frozen-mustache-case";
import {
  CORPUS,
  corpusTemplates,
  esbuildReference,
  loadFiles,
  writeReport,
} from "./helpers";

const files = loadFiles(CORPUS);
const templates = corpusTemplates();
const table: Array<{
  template: string;
  html: boolean;
  text: boolean;
  vars: boolean;
  issues: number;
  nodes: number;
  code: number;
}> = [];

describe("corpus", () => {
  it("has the 46 repo templates", () => {
    expect(templates).toHaveLength(46);
  });

  it.each(templates)(
    "%s renders byte-identical to the esbuild reference",
    async (entry) => {
      const moduleSet = { entry, files };
      const ref = await esbuildReference(moduleSet, CORPUS);
      const out = await render(moduleSet);
      const doc = parse(moduleSet);
      const refVars = [...ref.accessed]
        .filter((v) => /^[a-zA-Z]/.test(v))
        .sort();
      table.push({
        template: entry,
        html: out.html === ref.html,
        text: out.text === ref.text,
        vars:
          JSON.stringify([...out.variables].sort()) === JSON.stringify(refVars),
        issues: out.issues.length,
        nodes: doc.nodes.size,
        code: doc.codeNodes.length,
      });
      expect(out.issues).toEqual([]);
      expect(doc.codeOnly).toBe(false);
      expect(out.html).toBe(ref.html);
      expect(out.text).toBe(ref.text);
      expect([...out.variables].sort()).toEqual(refVars);

      const compiled = await compile(moduleSet);
      expect(compiled.issues).toEqual([]);
      // The CLI push pipeline, restated from
      // packages/cli/src/utils/email/template-render.ts and push.ts.
      const cliVars = new Set<string>(ref.accessed);
      for (const m of ref.html.matchAll(
        /\{\{([a-zA-Z0-9_.]+)(?:\|[^}]*)?\}\}/g
      )) {
        cliVars.add(m[1] as string);
      }
      expect(compiled.compiledHtml).toBe(transformVariablesForSes(ref.html));
      // What 097's adapter re-checks on the trusted side: the stored HTML.
      expect(verifyHtml(compiled.compiledHtml)).toEqual([]);
      // Every send path evaluates transformVariablesForSes(compiledHtml):
      // it must be compiledHtml itself (087 review 5).
      expect(transformVariablesForSes(compiled.compiledHtml)).toBe(
        compiled.compiledHtml
      );
      // The hand-scans in mustache-case.ts give the frozen regexes' output,
      // byte for byte, on every input the corpus produces (087).
      for (const input of [ref.html, ref.text, compiled.compiledHtml]) {
        expect(transformVariablesForSes(input)).toBe(
          frozenTransformVariablesForSes(input)
        );
        expect([...extractCanonicalVars(input)]).toEqual([
          ...frozenExtractCanonicalVars(input),
        ]);
      }
      expect(compiled.compiledText).toBe(
        transformVariablesForSes(normalizePlainTextMustaches(ref.text, cliVars))
      );
      expect(compiled.subject.length).toBeGreaterThan(0);
      const refSubject =
        typeof ref.exports.subject === "string"
          ? ref.exports.subject
          : undefined;
      if (refSubject) {
        expect(compiled.subject).toBe(transformVariablesForSes(refSubject));
      }
      expect(compiled.emailType).toBe(ref.exports.emailType ?? "marketing");
      expect(compiled.previewText).toBe(ref.exports.previewText);
      expect(compiled.testData).toEqual(ref.exports.testData ?? {});
    }
  );

  it("matched every template (CORPUS_TABLE=1 writes the table)", () => {
    expect(table).toHaveLength(templates.length);
    writeReport("corpus", table);
  });
});

// Plan 099c1: today's compile and render output, frozen. The golden is read
// from disk and compared with toEqual, never toMatchFileSnapshot, so
// `vitest -u` cannot rewrite it; only test/scripts/freeze-corpus-goldens.ts
// writes it, and only from unmigrated fixtures.
describe("corpus golden", () => {
  const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as CorpusGolden;

  it("has exactly the corpus templates", () => {
    expect(Object.keys(golden).sort()).toEqual(templates);
  });

  it.each(templates)("%s compiles and renders as the golden", async (entry) => {
    expect(await corpusGoldenEntry(entry, files)).toEqual(golden[entry]);
  });
});

/**
 * The templates whose symbolic output may differ from the golden: they pass
 * `preferencesUrl` to site-kit's `Shell`, which shows its link only when the
 * prop is set. Default mode keeps the link; symbolic mode writes the
 * condition. The list is closed: any other difference is a bug.
 */
const PROP_CONDITIONAL_TEMPLATES = new Set(
  [
    "2026-08-update",
    "2026-09-update",
    "2026-10-update",
    "2026-11-update",
    "welcome-series-aws-setup",
    "welcome-series-last-call",
    "welcome-series-mobile-rescue",
    "welcome-series-product-updates",
    "welcome-series-quickstart",
    "welcome-series-reactivate",
    "welcome-series-tips",
    "welcome-series-welcome",
  ].map((name) => `templates/${name}.tsx`)
);

const OPEN = "{{#if preferencesUrl}}";
const CLOSE = "{{/if}}";
const SEPARATOR = "<!-- -->";

/**
 * `text` without its one `{{#if preferencesUrl}}` block's tags, and without
 * the separator React wrote right after each. Everything else stays, so any
 * other difference still shows.
 */
function withoutPreferencesBlock(text: string): string {
  const parts = text.split(OPEN);
  if (parts.length !== 2) {
    throw new Error(`${parts.length - 1} preferencesUrl blocks, expected 1`);
  }
  const [before, rest] = parts as [string, string];
  const end = rest.indexOf(CLOSE);
  const unseparated = (s: string) =>
    s.startsWith(SEPARATOR) ? s.slice(SEPARATOR.length) : s;
  return (
    before +
    unseparated(rest.slice(0, end)) +
    unseparated(rest.slice(end + CLOSE.length))
  );
}

describe("corpus in symbolic mode", () => {
  const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as CorpusGolden;
  const KEYWORDS = new Set(["else", "if", "this", "each"]);

  it("lists exactly the templates that pass preferencesUrl to Shell", () => {
    const passes = templates.filter((entry) =>
      /<Shell\b[^>]*\spreferencesUrl=/.test(files[entry] as string)
    );
    expect(passes).toEqual([...PROP_CONDITIONAL_TEMPLATES]);
  });

  it.each(templates)("%s", async (entry) => {
    const want = golden[entry];
    if (want === undefined) {
      throw new Error("not in the golden");
    }
    const out = await compile({ entry, files }, { symbolic: true });
    const listed = PROP_CONDITIONAL_TEMPLATES.has(entry);
    const same = listed ? withoutPreferencesBlock : (s: string) => s;
    expect(out.issues).toEqual([]);
    expect(same(out.compiledHtml)).toBe(want.compiledHtml);
    expect(same(out.compiledText)).toBe(want.compiledText);
    expect(verifyHtml(out.compiledHtml)).toEqual([]);

    const real = (entries: unknown) =>
      (entries as Array<{ name: string }>).filter((v) => !KEYWORDS.has(v.name));
    expect(out.variables).toEqual(real(want.variables));
    expect(out.variableSchema).toEqual(
      real(want.variableSchema) as VariableSchemaEntry[]
    );
    expect({
      subject: out.subject,
      previewText: out.previewText ?? null,
      emailType: out.emailType,
      testData: out.testData,
      codeOnly: out.codeOnly,
    }).toEqual({
      subject: want.subject,
      previewText: want.previewText,
      emailType: want.emailType,
      testData: want.testData,
      codeOnly: want.codeOnly,
    });
  });
});
