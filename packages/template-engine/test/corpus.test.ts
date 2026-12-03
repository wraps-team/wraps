// Corpus gate (plan 087 step 8): every repo template renders byte-identical
// to the CLI's esbuild + @react-email/render path, and a no-op apply changes
// nothing. Port of plans/template-editor/spike/run.mjs.
import { transformVariablesForSes } from "@wraps/template-render";
import { afterAll, describe, expect, it } from "vitest";
import { compile, parse, render } from "../src/index";
import {
  CORPUS,
  corpusTemplates,
  esbuildReference,
  loadFiles,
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

afterAll(() => {
  if (process.env.CORPUS_TABLE) {
    console.log(JSON.stringify(table));
  }
});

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
});
