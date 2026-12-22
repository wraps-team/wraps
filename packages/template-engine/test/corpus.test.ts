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
import { compile, parse, render, verifyHtml } from "../src/index";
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
