// biome-ignore-all lint/suspicious/noMisplacedAssertion: the helpers are only called inside tests.
// `migrateVariables` over the 46 corpus templates, in memory, against two
// baselines: what may be written (`engineOnly: false`) must compile in default
// mode to the frozen golden, and the full rewrite must compile in symbolic
// mode as the original does. The fixtures themselves are never rewritten.
import { readFileSync } from "node:fs";
import {
  normalizePlainTextMustaches,
  transformVariablesForSes,
} from "@wraps/template-render";
import { describe, expect, it } from "vitest";
import {
  type CompileResult,
  compile,
  type MigrationResult,
  migrateVariables,
  parse,
  type VariableSchemaEntry,
} from "../src/index";
import { type CorpusGolden, GOLDEN_PATH } from "./corpus-golden";
import {
  CORPUS,
  corpusTemplates,
  esbuildReference,
  loadFiles,
  writeReport,
} from "./helpers";

const files = loadFiles(CORPUS);
const templates = corpusTemplates();
const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as CorpusGolden;

type Schema = VariableSchemaEntry[];
/** The golden's entry, typed as the compile it froze. */
const goldenOf = (entry: string) =>
  golden[entry] as unknown as Pick<
    CompileResult,
    | "compiledHtml"
    | "compiledText"
    | "variables"
    | "variableSchema"
    | "subject"
    | "previewText"
    | "emailType"
    | "testData"
    | "codeOnly"
  >;

const source = (entry: string) => files[entry] as string;
const withSource = (entry: string, text: string) => ({
  entry,
  files: { ...files, [entry]: text },
});

/** The names the default export's destructure binds. */
function destructured(text: string): string[] {
  const m = /export default function \w+\(\{([^}]*)\}/.exec(text);
  return (m?.[1] ?? "")
    .split(",")
    .map((n) => n.trim())
    .filter(Boolean);
}

/**
 * How `after`'s schema differs from `before`'s, one line each. A difference
 * not about a name the codemod destructured, or in anything but what an added
 * prop explains, fails.
 */
function schemaDiff(
  before: Schema,
  after: Schema,
  added: ReadonlySet<string>
): string[] {
  const byName = (s: Schema) => new Map(s.map((e) => [e.name, e]));
  const [a, b] = [byName(before), byName(after)];
  const lines: string[] = [];
  for (const name of new Set([...a.keys(), ...b.keys()])) {
    const [was, is] = [a.get(name), b.get(name)];
    const root = name.split(".")[0] as string;
    if (!(was && is)) {
      expect(added, `${name} appeared or went`).toContain(root);
      lines.push(was ? `- ${name}` : `+ ${name}`);
      continue;
    }
    for (const key of new Set([...Object.keys(was), ...Object.keys(is)])) {
      const k = key as keyof VariableSchemaEntry;
      if (was[k] !== is[k]) {
        expect(["type", "fallback"], `${name}.${k}`).toContain(k);
        expect(added, `${name}.${k}`).toContain(root);
        lines.push(`${name}.${k}: ${was[k]} -> ${is[k]}`);
      }
    }
  }
  return lines;
}

const required = (s: Schema) =>
  s
    .filter((e) => e.required)
    .map((e) => e.name)
    .sort();

/** Compile output against a baseline; returns the reviewed schema diff. */
function sameAs(
  out: CompileResult,
  base: Pick<
    CompileResult,
    "compiledHtml" | "compiledText" | "variables" | "variableSchema"
  >,
  entry: string,
  added: ReadonlySet<string>
): string[] {
  const want = goldenOf(entry);
  expect(out.issues).toEqual([]);
  expect(out.compiledHtml).toBe(base.compiledHtml);
  expect(out.compiledText).toBe(base.compiledText);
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
  const names = (s: { name: string }[]) => s.map((v) => v.name);
  // Nothing appears, goes or moves: the names, in order, are the baseline's.
  expect(names(out.variables)).toEqual(names(base.variables));
  expect(names(out.variableSchema)).toEqual(names(base.variableSchema));
  expect(required(out.variableSchema)).toEqual(required(base.variableSchema));
  return schemaDiff(base.variableSchema, out.variableSchema, added);
}

const count = (r: MigrationResult, kind: "bare" | "engine-only") =>
  r.migrated.filter((m) => m.kind === kind).length;

type Row = {
  bare: number;
  engineOnly: number;
  skipped: string[];
  writeDiff: string[];
  fullDiff: string[];
};
const table: Record<string, Row> = {};

describe("migrateVariables over the corpus", () => {
  it.each(templates)("%s", async (entry) => {
    const original = source(entry);
    const before = new Set(destructured(original));
    const added = (text: string) =>
      new Set(destructured(text).filter((n) => !before.has(n)));

    const full = migrateVariables(original, { path: entry });
    const writable = migrateVariables(original, {
      path: entry,
      engineOnly: false,
    });
    expect(count(writable, "engine-only")).toBe(0);
    expect(count(writable, "bare")).toBe(count(full, "bare"));
    for (const [result, text] of [
      [full, full.source],
      [writable, writable.source],
    ] as const) {
      if (result.migrated.length === 0) {
        expect(text).toBe(original);
      }
    }

    // What may be written, against the golden.
    const written = await compile(withSource(entry, writable.source));
    const writeDiff = sameAs(
      written,
      goldenOf(entry),
      entry,
      added(writable.source)
    );

    // The full rewrite, against the symbolic compile of the original.
    const s0 = await compile({ entry, files }, { symbolic: true });
    const symbolic = await compile(withSource(entry, full.source), {
      symbolic: true,
    });
    const fullDiff = sameAs(symbolic, s0, entry, added(full.source));

    if (full.migrated.length > 0 || full.skipped.length > 0) {
      table[entry] = {
        bare: count(full, "bare"),
        engineOnly: count(full, "engine-only"),
        skipped: writable.skipped
          .map((s) => s.reason)
          .filter((r) => r !== "engine-only"),
        writeDiff,
        fullDiff,
      };
    }
  });

  // The CLI's push pipeline over what may be written, restated as in
  // corpus.test.ts: a written template must push to what is published today.
  it.each(templates)("%s pushes to the golden once written", async (entry) => {
    const writable = migrateVariables(source(entry), {
      path: entry,
      engineOnly: false,
    });
    const ref = await esbuildReference(
      withSource(entry, writable.source),
      CORPUS
    );
    const cliVars = new Set<string>(ref.accessed);
    for (const m of ref.html.matchAll(
      /\{\{([a-zA-Z0-9_.]+)(?:\|[^}]*)?\}\}/g
    )) {
      cliVars.add(m[1] as string);
    }
    expect(transformVariablesForSes(ref.html)).toBe(
      golden[entry]?.compiledHtml
    );
    expect(
      transformVariablesForSes(normalizePlainTextMustaches(ref.text, cliVars))
    ).toBe(golden[entry]?.compiledText);
  });

  it("leaves the sites it must, on the real templates", () => {
    const left = (name: string) =>
      migrateVariables(source(`templates/${name}.tsx`), {
        path: `templates/${name}.tsx`,
        engineOnly: false,
      }).source;
    expect(left("kitchen-sink")).toContain(
      '{"{{contact.firstName}} at {{organization.name}}"}'
    );
    expect(left("team-invitation")).toContain('{"{{{workspaceItemsHtml}}}"}');
    expect(left("payment-failure")).toContain('{"{{#if invoiceUrl}}"}');
    for (const entry of templates) {
      expect(
        parse(withSource(entry, left(entry.slice(10, -4)))).issues
      ).toEqual([]);
    }
    writeReport("migrate-variables", table);
    // An identity codemod would pass every equality above.
    const total = (key: "bare" | "engineOnly") =>
      Object.values(table).reduce((sum, row) => sum + row[key], 0);
    expect([total("bare"), total("engineOnly")]).toEqual([10, 44]);
  });
});
