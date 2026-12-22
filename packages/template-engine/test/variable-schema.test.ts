import { readFileSync } from "node:fs";
import { toSesVariableName } from "@wraps/template-render";
import { describe, expect, it } from "vitest";
import { compileParts } from "../src/compile";
import {
  compile,
  deriveVariableSchema,
  isSenderSupplied,
  type ModuleSet,
  type VariableSchemaEntry,
} from "../src/index";
import {
  type CorpusGolden,
  corpusSymbolicSchemas,
  GOLDEN_PATH,
  SYMBOLIC_SCHEMA_PATH,
} from "./corpus-golden";
import { CORPUS, corpusTemplates, loadFiles } from "./helpers";

const HEAD = `import { Html, Text } from "@react-email/components";\n`;

function solo(source: string, extra: Record<string, string> = {}): ModuleSet {
  return {
    entry: "templates/solo.tsx",
    files: { "templates/solo.tsx": source, ...extra },
  };
}

/** A template whose component takes `params` and renders `body` in a <Text>. */
function tpl(params: string, body: string, before = ""): ModuleSet {
  return solo(
    `${HEAD}${before}export default function T(${params}) {\n  return <Html><Text>${body}</Text></Html>;\n}\n`
  );
}

/** The schema derived from the real compile's parts (what `compile` returns). */
async function schemaOf(ms: ModuleSet): Promise<VariableSchemaEntry[]> {
  const { result, parsed, fallbackSesNames } = await compileParts(ms);
  // biome-ignore lint/suspicious/noMisplacedAssertion: only called inside tests
  expect(result.issues).toEqual([]);
  if (parsed === null) {
    throw new Error("no parsed entry");
  }
  return deriveVariableSchema(
    parsed,
    result.variables,
    result.compiledHtml,
    result.testData,
    fallbackSesNames
  );
}

function byName(
  schema: VariableSchemaEntry[]
): Record<string, VariableSchemaEntry> {
  return Object.fromEntries(schema.map((e) => [e.name, e]));
}

describe("deriveVariableSchema: required", () => {
  it("a member used only inside {{#if}} on its own name is not required", async () => {
    const s = byName(
      await schemaOf(
        tpl(
          "{ firstName }: { firstName: string }",
          `{"{{#if firstName}}Hi {{firstName}}{{/if}}"}`
        )
      )
    );
    expect(s.firstName).toEqual({
      name: "firstName",
      sesName: "firstName",
      type: "string",
      required: false,
    });
  });

  it("a non-optional member rendered bare is required", async () => {
    const s = await schemaOf(
      tpl("{ orderId }: { orderId: string }", "Order {orderId}")
    );
    expect(s).toEqual([
      { name: "orderId", sesName: "orderId", type: "string", required: true },
    ]);
  });

  it("an optional member, or one that admits undefined or null, is not required", async () => {
    const s = byName(
      await schemaOf(
        tpl(
          "{ orderId, x, y }: { orderId?: string; x: string | undefined; y: number | null }",
          "{orderId} {x} {y}"
        )
      )
    );
    expect(s.orderId?.required).toBe(false);
    expect(s.orderId?.type).toBe("string");
    expect(s.x?.required).toBe(false);
    expect(s.y?.required).toBe(false);
  });

  it("a |fallback at any occurrence makes it not required", async () => {
    const s = byName(
      await schemaOf(
        tpl(
          "{ name, a }: { name: string; a: string }",
          `{"Hi {{name|there}} {{a}} {{a|x}}"}`
        )
      )
    );
    expect(s.name).toEqual({
      name: "name",
      sesName: "name",
      type: "string",
      required: false,
      fallback: "there",
    });
    expect(s.a?.required).toBe(false);
    // The first occurrence's fallback, the one the CLI stores: none here.
    expect(s.a?.fallback).toBeUndefined();
  });

  it("{{{name}}} counts as bare", async () => {
    const s = await schemaOf(
      tpl("{ name }: { name: string }", `{"{{{name}}}"}`)
    );
    expect(s[0]?.required).toBe(true);
  });

  it("a name in the {{else}} branch of its own #if is required", async () => {
    const s = await schemaOf(
      tpl("{ a }: { a: string }", `{"{{#if a}}yes{{else}}{{a}}{{/if}}"}`)
    );
    // `{{else}}` is a variable too, as in the CLI's push: unknown, never required.
    expect(s).toEqual([
      { name: "else", sesName: "else", type: "unknown", required: false },
      { name: "a", sesName: "a", type: "string", required: true },
    ]);
  });

  it("nested #if blocks guard by name, and only until they close", async () => {
    const s = byName(
      await schemaOf(
        tpl(
          "{ a, b, c }: { a: string; b: string; c: string }",
          `{"{{#if a}}{{#if b}}{{a}}{{b}}{{/if}}{{/if}} {{#if c}}{{#if a}}{{/if}}{{c}}{{/if}}"}`
        )
      )
    );
    expect(s.a?.required).toBe(false);
    expect(s.b?.required).toBe(false);
    expect(s.c?.required).toBe(false);

    const t = byName(
      await schemaOf(
        tpl(
          "{ a, b }: { a: string; b: string }",
          `{"{{#if b}}{{#if a}}{{/if}}{{a}}{{/if}}{{#if b}}x{{/if}}{{b}}"}`
        )
      )
    );
    expect(t.a?.required).toBe(true);
    expect(t.b?.required).toBe(true);
  });

  it("sender-supplied names are never required, matched on the SES name", async () => {
    const s = byName(
      await schemaOf(
        tpl(
          "{ unsubscribeUrl, organizationName }: { unsubscribeUrl: string; organizationName: string }",
          `{unsubscribeUrl} {organizationName} {"{{contact.firstName}} {{organization.name}}"}`
        )
      )
    );
    expect(s.unsubscribeUrl).toEqual({
      name: "unsubscribeUrl",
      sesName: "unsubscribeUrl",
      type: "string",
      required: false,
    });
    expect(s.organizationName?.required).toBe(false);
    expect(s["contact.firstName"]?.sesName).toBe("contactFirstName");
    expect(s["organization.name"]?.sesName).toBe("organizationName");
    for (const name of ["contact.firstName", "organization.name"]) {
      const e = s[name] as VariableSchemaEntry;
      expect(isSenderSupplied(e.sesName)).toBe(true);
      expect(e).toMatchObject({ type: "unknown", required: false });
    }
  });

  it("reads the HTML only: a bare use in the subject alone doesn't make a member required", async () => {
    const s = await schemaOf(
      tpl(
        "{ orderId }: { orderId: string }",
        `{"{{#if orderId}}Order {{orderId}}{{/if}}"}`,
        `export const subject = "Order {{orderId}}";\n`
      )
    );
    expect(s).toEqual([
      { name: "orderId", sesName: "orderId", type: "string", required: false },
    ]);
  });
});

describe("deriveVariableSchema: the props type", () => {
  const body = "{a} {n} {b} {o}";
  const members = "a: string; n: number; b: boolean; o: string[]";
  const expected = [
    { name: "a", sesName: "a", type: "string", required: true },
    { name: "n", sesName: "n", type: "number", required: true },
    { name: "b", sesName: "b", type: "boolean", required: true },
    { name: "o", sesName: "o", type: "unknown", required: true },
  ];

  it.each([
    ["an inline type literal", "", `{ a, n, b, o }: { ${members} }`],
    ["type Props", `type Props = { ${members} };\n`, "{ a, n, b, o }: Props"],
    [
      "export type Props",
      `export type Props = { ${members} };\n`,
      "{ a, n, b, o }: Props",
    ],
    [
      "interface Props",
      `interface Props { ${members} }\n`,
      "{ a, n, b, o }: Props",
    ],
    [
      "export interface Props",
      `export interface Props { ${members} }\n`,
      "{ a, n, b, o }: Props",
    ],
    ["a props identifier", `interface Props { ${members} }\n`, "props: Props"],
    [
      "a default value",
      `interface Props { ${members} }\n`,
      "{ a, n, b, o }: Props = {} as Props",
    ],
  ])("resolves %s", async (_label, before, params) => {
    const usesProps = params.startsWith("props");
    const s = await schemaOf(
      tpl(
        params,
        usesProps ? "{props.a} {props.n} {props.b} {props.o}" : body,
        before
      )
    );
    expect(s).toEqual(expected);
  });

  const unknown = (names: string[]) =>
    names.map((name) => ({
      name,
      sesName: name,
      type: "unknown",
      required: false,
    }));

  it.each([
    ["no annotation", "", "{ a, n, b, o }"],
    [
      "Readonly<…>",
      `type Props = { ${members} };\n`,
      "{ a, n, b, o }: Readonly<Props>",
    ],
    ["an intersection", "", `{ a, n, b, o }: { a: string } & { ${members} }`],
    [
      "a generic",
      "type Props<T> = { a: T; n: number; b: boolean; o: string[] };\n",
      "{ a, n, b, o }: Props<string>",
    ],
    [
      "a generic declaration used bare",
      "interface Props<T = string> { a: T; n: number; b: boolean; o: string[] }\n",
      "{ a, n, b, o }: Props",
    ],
    [
      "an alias chain",
      `type Inner = { ${members} };\ntype Props = Inner;\n`,
      "{ a, n, b, o }: Props",
    ],
    ["an undeclared name", "", "{ a, n, b, o }: Missing"],
  ])("treats %s as no Props", async (_label, before, params) => {
    expect(await schemaOf(tpl(params, body, before))).toEqual(
      unknown(["a", "n", "b", "o"])
    );
  });

  it("treats an imported type as no Props", async () => {
    const ms = solo(
      `${HEAD}import type { Props } from "./types";\nexport default function T({ a }: Props) {\n  return <Html><Text>{a}</Text></Html>;\n}\n`,
      { "templates/types.ts": "export type Props = { a: string };\n" }
    );
    const { result, parsed, fallbackSesNames } = await compileParts(ms);
    expect(parsed).not.toBeNull();
    expect(
      deriveVariableSchema(
        parsed as NonNullable<typeof parsed>,
        result.variables,
        result.compiledHtml,
        result.testData,
        fallbackSesNames
      )
    ).toEqual(unknown(["a"]));
  });

  it("treats a const component typed FC<Props> as no Props", async () => {
    const ms = solo(
      `${HEAD}type Props = { a: string };\nconst T: React.FC<Props> = ({ a }) => <Html><Text>{a}</Text></Html>;\nexport default T;\n`
    );
    expect(await schemaOf(ms)).toEqual(unknown(["a"]));
  });

  it("reads string-literal keys and ignores everything that isn't a property signature", async () => {
    const s = byName(
      await schemaOf(
        tpl(
          "props: Props",
          "{props.quoted} {props.f} {props.c}",
          `interface Props { "quoted": string; f(): string; [k: string]: string }\n`
        )
      )
    );
    expect(s.quoted).toMatchObject({ type: "string", required: true });
    expect(s.f).toMatchObject({ type: "unknown", required: false });
    expect(s.c).toMatchObject({ type: "unknown", required: false });
  });
});

describe("deriveVariableSchema: examples and order", () => {
  it("takes short strings, finite numbers and booleans from testData, by name then SES name", async () => {
    const long = "x".repeat(1025);
    const max = "y".repeat(1024);
    const s = byName(
      await schemaOf(
        tpl(
          "{ s, n, b, l, m, o }: { s: string; n: number; b: boolean; l: string; m: string; o: string }",
          `{s}{n}{b}{l}{m}{o}{"{{contact.plan}}"}`,
          `export const testData = { s: "Ada", n: 3, b: false, l: "${long}", m: "${max}", o: { x: 1 }, contactPlan: "pro" };\n`
        )
      )
    );
    expect(s.s?.example).toBe("Ada");
    expect(s.n?.example).toBe(3);
    expect(s.b?.example).toBe(false);
    expect(s.l && "example" in s.l).toBe(false);
    expect(s.m?.example).toBe(max);
    expect(s.o && "example" in s.o).toBe(false);
    expect(s["contact.plan"]?.example).toBe("pro");
  });

  it("never takes an inherited property as an example", async () => {
    const s = await schemaOf(
      tpl("", `{"{{constructor}} {{toString}} {{hasOwnProperty}}"}`)
    );
    expect(s).toHaveLength(3);
    for (const e of s) {
      expect("example" in e).toBe(false);
    }
  });

  it("has the same names in the same order as variables", async () => {
    const ms = tpl(
      "{ z, a, m }: { z: string; a: string; m: string }",
      `{"{{m}}"} {z}`,
      "const unused = (p: { a: string }) => p.a;\n"
    );
    const { result } = await compileParts(ms);
    const s = await schemaOf(ms);
    expect(s.map((e) => e.name)).toEqual(result.variables.map((v) => v.name));
  });
});

describe("compile emits variableSchema (plan 099a step 7)", () => {
  it("returns the derived schema, in the order of variables", async () => {
    const ms = tpl(
      "{ orderId, note }: { orderId: string; note?: string }",
      `{orderId} {note} {"{{extra|fallback}}"}`
    );
    const good = await compile(ms);
    expect(good.issues).toEqual([]);
    expect(good.variableSchema).toEqual(await schemaOf(ms));
    expect(good.variableSchema.map((e) => e.name)).toEqual(
      good.variables.map((v) => v.name)
    );
    expect(byName(good.variableSchema).orderId?.required).toBe(true);
  });

  it("returns [] for a failed compile", async () => {
    const bad = await compile(solo("export default function T( {\n"));
    expect(bad.issues.length).toBeGreaterThan(0);
    expect(bad.variableSchema).toEqual([]);
  });
});

// apps/api's renderer adapter nulls a schema unless each entry's name is the
// variable's (in order), its sesName is toSesVariableName(name) and its
// fallback is the variable's. Step 7's emit must pass, or every schema with a
// dotted name or a fallback would be stored as null.
describe("the derived schema meets the renderer adapter's checks", () => {
  /** The adapter checks `ms` fails (none when it passes), and its fallback count. */
  async function violations(
    ms: ModuleSet
  ): Promise<{ failed: string[]; withFallback: number }> {
    const { result } = await compileParts(ms);
    const schema = await schemaOf(ms);
    const failed: string[] = [];
    if (schema.length !== result.variables.length) {
      failed.push(`${ms.entry}: length`);
    }
    for (const [i, e] of schema.entries()) {
      const v = result.variables[i];
      if (e.name !== v?.name) {
        failed.push(`${ms.entry}: name at ${i}`);
      }
      if (e.sesName !== toSesVariableName(e.name)) {
        failed.push(`${ms.entry}: sesName at ${i}`);
      }
      if (e.fallback !== v?.fallback) {
        failed.push(`${ms.entry}: fallback at ${i}`);
      }
    }
    const withFallback = result.variables.filter(
      (v) => v.fallback !== undefined
    ).length;
    return { failed, withFallback };
  }

  it("for dotted names with fallbacks, one HTML-escaped", async () => {
    const r = await violations(
      tpl(
        "{ orderId }: { orderId: string }",
        `{"{{contact.firstName|there}} {{contact.company|A & B}} {{orderId}}"}`
      )
    );
    expect(r).toEqual({ failed: [], withFallback: 2 });
  });

  it("for every corpus template", async () => {
    const files = loadFiles(CORPUS);
    const failed: string[] = [];
    let withFallback = 0;
    for (const entry of corpusTemplates()) {
      const r = await violations({ entry, files });
      failed.push(...r.failed);
      withFallback += r.withFallback;
    }
    expect(failed).toEqual([]);
    expect(withFallback).toBeGreaterThan(0);
  }, 120_000);
});

// The (template, required name) pairs the 46 corpus templates derive: plan
// 099a step 7, re-derived with `required` read from the HTML only.
const EXPECTED_REQUIRED: [string, string][] = [
  ["email-verification", "verificationUrl"],
  ["kitchen-sink", "heading"],
  ["kitchen-sink", "content"],
  ["kitchen-sink", "bodyHtml"],
  ["kitchen-sink", "legalName"],
  ["kitchen-sink", "firstName"],
  ["kitchen-sink", "lastName"],
  ["kitchen-sink", "company"],
  ["kitchen-sink", "jobTitle"],
  ["kitchen-sink", "ctaLabel"],
  ["kitchen-sink", "ctaUrl"],
  ["member-welcome", "inviterName"],
  ["mobile-rescue", "orgName"],
  ["mobile-rescue", "dashboardUrl"],
  ["password-reset", "resetPasswordUrl"],
  ["password-reset", "privacyUrl"],
  ["payment-failure", "amount"],
  ["payment-failure", "billingUrl"],
  ["team-invitation", "inviterName"],
  ["team-invitation", "role"],
  ["team-invitation", "roleArticle"],
  ["team-invitation", "inviteLink"],
  ["team-invitation", "declineLink"],
];

describe("the corpus's variable schemas", () => {
  async function corpusSchemas(): Promise<
    Record<string, VariableSchemaEntry[]>
  > {
    const files = loadFiles(CORPUS);
    const out: Record<string, VariableSchemaEntry[]> = {};
    for (const entry of corpusTemplates()) {
      const r = await compile({ entry, files });
      // biome-ignore lint/suspicious/noMisplacedAssertion: only called inside tests
      expect(r.issues, entry).toEqual([]);
      out[entry] = r.variableSchema;
    }
    return out;
  }

  const requiredPairs = (schemas: Record<string, VariableSchemaEntry[]>) =>
    Object.entries(schemas)
      .flatMap(([entry, schema]) =>
        schema
          .filter((e) => e.required)
          .map((e): [string, string] => [
            entry.replace(/^templates\//, "").replace(/\.tsx$/, ""),
            e.name,
          ])
      )
      .map((p) => p.join("\t"))
      .sort();

  it("requires exactly the 23 (template, name) pairs in the plan", async () => {
    const schemas = await corpusSchemas();
    expect(Object.keys(schemas)).toHaveLength(46);
    expect(EXPECTED_REQUIRED).toHaveLength(23);
    expect(requiredPairs(schemas)).toEqual(
      EXPECTED_REQUIRED.map((p) => p.join("\t")).sort()
    );
  }, 120_000);

  it("requires the same pairs in symbolic mode, whose schemas are frozen", async () => {
    const schemas = await corpusSymbolicSchemas();
    expect(requiredPairs(schemas)).toEqual(
      EXPECTED_REQUIRED.map((p) => p.join("\t")).sort()
    );
    // Read from disk, so `vitest -u` can't rewrite it.
    expect(schemas).toEqual(
      JSON.parse(readFileSync(SYMBOLIC_SCHEMA_PATH, "utf8"))
    );
  }, 120_000);

  it("differs in symbolic mode only by the 35 `else` entries default mode lists", () => {
    const golden = JSON.parse(
      readFileSync(GOLDEN_PATH, "utf8")
    ) as CorpusGolden;
    const symbolic = JSON.parse(readFileSync(SYMBOLIC_SCHEMA_PATH, "utf8"));
    let dropped = 0;
    for (const [entry, { variableSchema }] of Object.entries(golden)) {
      const schema = variableSchema as VariableSchemaEntry[];
      const kept = schema.filter((e) => e.name !== "else");
      dropped += schema.length - kept.length;
      expect(symbolic[entry], entry).toEqual(kept);
    }
    expect(Object.keys(symbolic)).toEqual(Object.keys(golden));
    expect(dropped).toBe(35);
  });

  it("matches the committed snapshot (update with vitest -u after a deliberate change)", async () => {
    const schemas = await corpusSchemas();
    await expect(`${JSON.stringify(schemas, null, 2)}\n`).toMatchFileSnapshot(
      "./__snapshots__/corpus-variable-schema.json"
    );
  }, 120_000);
});
