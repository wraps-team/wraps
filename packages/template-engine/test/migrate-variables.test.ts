// biome-ignore-all lint/suspicious/noMisplacedAssertion: the helpers are only called inside tests.
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the strings are template source.
// `migrate(source)`: hand-written `{{name}}` strings rewritten as
// JSX over props. A rewrite is only worth anything if it compiles to what the
// original did, so most cases compile both.
import { describe, expect, it } from "vitest";
import table from "../../template-store/src/__tests__/library-paths.json" with {
  type: "json",
};
import {
  compile,
  LIMITS,
  migrateVariables,
  TemplateParseError,
} from "../src/index";
import { CORPUS, esbuildReference, loadFiles } from "./helpers";

const ENTRY = "templates/t.tsx";

function template(
  body: string,
  {
    params = "{ keep }: Props",
    top = "",
    preamble = "",
    props = "keep?: string;",
  } = {}
): string {
  return `import { Html, Link, Preview, Section, Text } from "@react-email/components";
${top}
type Props = {
  ${props}
};

export default function T(${params}) {
  ${preamble}
  return <Html>${body}</Html>;
}
`;
}

const compiled = async (source: string, symbolic = false) => {
  const out = await compile(
    { entry: ENTRY, files: { [ENTRY]: source } },
    { symbolic }
  );
  expect(out.issues).toEqual([]);
  return { html: out.compiledHtml, text: out.compiledText };
};

/** `migrateVariables` on a template entry. */
const migrate = (
  source: string,
  options: { engineOnly?: boolean; path?: string } = {}
) => migrateVariables(source, { path: ENTRY, ...options });

/** What the CLI's push renders for `source`. */
const pushed = async (source: string) => {
  const ref = await esbuildReference(
    { entry: ENTRY, files: { [ENTRY]: source } },
    CORPUS
  );
  return { html: ref.html, text: ref.text };
};

const required = async (source: string, symbolic: boolean) => {
  const out = await compile(
    { entry: ENTRY, files: { [ENTRY]: source } },
    { symbolic }
  );
  return out.variableSchema
    .filter((v) => v.required)
    .map((v) => v.name)
    .sort();
};

/**
 * Migrate `source` and check both proofs: what may be written compiles as the
 * original in default mode, and the full rewrite compiles in symbolic mode as
 * the original does.
 */
async function proven(source: string) {
  const full = migrate(source);
  const writable = migrate(source, { engineOnly: false });
  expect(await compiled(writable.source)).toEqual(await compiled(source));
  expect(await pushed(writable.source)).toEqual(await pushed(source));
  expect(await required(writable.source, false)).toEqual(
    await required(source, false)
  );
  expect(await compiled(full.source, true)).toEqual(
    await compiled(source, true)
  );
  expect(await required(full.source, true)).toEqual(
    await required(source, true)
  );
  return full;
}

const signature = (source: string) =>
  /export default function T\((.*)\) \{/s.exec(source)?.[1];
const reasons = (out: ReturnType<typeof migrate>) =>
  out.skipped.map((s) => s.reason);
const kinds = (out: ReturnType<typeof migrate>) =>
  out.migrated.map((m) => m.kind);

/** Skipped for `reason`, and the source left as it was. */
function skips(source: string, reason: string) {
  const out = migrate(source);
  expect(out.source).toBe(source);
  expect(out.migrated).toEqual([]);
  expect(reasons(out)).toEqual([reason]);
}

describe("bare variables", () => {
  it("rewrites a child, an attribute and a mixed string", async () => {
    const out = await proven(
      template(
        `<Link href="{{url}}">{"{{label}}"}</Link><Text>{"Hi {{name}}!"}</Text>`
      )
    );
    expect(out.source).toContain("<Link href={url}>{label}</Link>");
    expect(out.source).toContain("<Text>{`Hi ${name}!`}</Text>");
    expect(signature(out.source)).toBe("{ keep, url, label, name }: Props");
    expect(out.source).toContain(
      "keep?: string;\n  url?: string;\n  label?: string;\n  name?: string;\n};"
    );
    expect(kinds(out)).toEqual(["bare", "bare", "bare"]);
    expect(out.skipped).toEqual([]);
  });

  it("reports where each site is, and no source text", () => {
    const source = template(`<Text>{"{{name}}"}</Text>`);
    const lines = source.split("\n");
    const line = lines.findIndex((l) => l.includes("{{name}}"));
    expect(migrate(source).migrated).toEqual([
      {
        site: {
          line: line + 1,
          column: (lines[line] as string).indexOf('"{{name}}"') + 1,
        },
        kind: "bare",
      },
    ]);
  });

  it("escapes a backtick, `${`, a backslash and a carriage return", async () => {
    const out = await proven(
      template(`<Text>{"a \` \${b} \\\\ \\r {{x}}"}</Text>`)
    );
    expect(out.source).toContain("`a \\` \\${b} \\\\ \\r ${x}`");
  });

  it("writes an attribute from its decoded value", async () => {
    const out = await proven(template(`<Text title="a &amp; {{x}}">t</Text>`));
    expect(out.source).toContain("title={`a & ${x}`}");
  });

  it("edits no destructure for a name it already binds", async () => {
    const out = await proven(
      template(`<Text>{"{{keep}}"}</Text><Text>{"{{keep}} {{keep}}"}</Text>`)
    );
    expect(signature(out.source)).toBe("{ keep }: Props");
    expect(out.source).toContain("<Text>{keep}</Text>");
  });

  it("leaves a source with no site byte for byte", () => {
    const source = template("<Text>{keep}</Text>");
    expect(migrate(source)).toEqual({
      source,
      migrated: [],
      skipped: [],
    });
  });
});

describe("fallbacks and conditionals", () => {
  it("writes a fallback as ||", async () => {
    const out = await proven(
      template(`<Text>{"Hi {{name|there}}."}</Text><Text>{"{{ n |x}}"}</Text>`)
    );
    expect(out.source).toContain('`Hi ${name || "there"}.`');
    expect(kinds(out)).toEqual(["engine-only"]);
    expect(reasons(out)).toEqual(["not a form the codemod rewrites"]);
  });

  it("trims a fallback, as the send transform does", async () => {
    const out = await proven(template(`<Text>{"{{name| there }}"}</Text>`));
    expect(out.source).toContain('{name || "there"}');
  });

  it("writes one if block as a ternary over strings", async () => {
    const out = await proven(
      template(
        `<Text>{"{{#if name}}Hi {{name}}, we{{else}}We{{/if}}"}</Text><Text>{"{{#if n}}, {{n}}{{/if}}"}</Text><Text>{"{{#if m}}{{else}}none{{/if}}"}</Text>`
      )
    );
    expect(out.source).toContain('{name ? `Hi ${name}, we` : "We"}');
    expect(out.source).toContain('{n ? `, ${n}` : ""}');
    expect(out.source).toContain('{m ? "" : "none"}');
    expect(signature(out.source)).toBe("{ keep, name, n, m }: Props");
    expect(kinds(out)).toEqual(["engine-only", "engine-only", "engine-only"]);
  });

  it("nests blocks, in a template literal and in attributes", async () => {
    await proven(
      template(
        `<Text title="{{#if a}}A{{/if}}">{"x {{#if a}}{{#if b}}{{b}}{{else}}c{{/if}}{{/if}} {{#if d}}{{d}}{{/if}} y"}</Text><Preview>{"{{#if a}}{{a}}{{else}}p{{/if}}"}</Preview>`
      )
    );
  });

  it("parenthesises inside a larger expression", async () => {
    const out = await proven(template(`<Text>{"a " + "{{x|y}}"}</Text>`));
    expect(out.source).toContain('{"a " + (x || "y")}');
  });

  it("writes a block split around elements as one fragment", async () => {
    const out = await proven(
      template(
        `<Text>
      {"{{#if url}}"}
      <Link href="{{url}}">View</Link>
      {" &bull; "}
      {"{{/if}}"}
      <Link href="mailto:a@b.co">Help</Link>
    </Text>`
      )
    );
    expect(out.source).toContain(
      `{url && (<>\n      <Link href={url}>View</Link>\n      {" &bull; "}\n      </>)}`
    );
    expect(kinds(out)).toEqual(["engine-only", "bare"]);
  });

  it("writes a split block with an else, text-only branches included", async () => {
    const out = await proven(
      template(
        `<Text>
      {"{{#if firstName}}"}
      Personalized branch taken.
      {"{{else}}"}
      Fallback branch taken.
      {"{{/if}}"}
    </Text>`
      )
    );
    expect(out.source).toContain("{firstName ? (<>");
    expect(out.source).toContain("</>) : (<>");
  });

  it("uses a ternary for a split block on a number, where && is refused", async () => {
    const out = await proven(
      template(
        `<Section>{"{{#if count}}"}<Text>n</Text>{"{{/if}}"}</Section>`,
        { params: "{ count }: Props", props: "count?: number;" }
      )
    );
    expect(out.source).toContain("{count ? (<><Text>n</Text></>) : null}");
  });

  it("leaves every engine-only site with engineOnly: false", () => {
    const source = template(
      `<Text>{"{{name|x}}"}</Text><Text>{"{{contact.firstName}}"}</Text>
    <Section>{"{{#if u}}"}<Link href="{{u}}">a</Link>{"{{/if}}"}</Section>`
    );
    const out = migrate(source, { engineOnly: false });
    expect(kinds(out)).toEqual(["bare"]);
    expect(reasons(out)).toEqual(["engine-only", "engine-only", "engine-only"]);
    expect(signature(out.source)).toBe("{ keep, u }: Props");
    expect(out.source).toContain('{"{{name|x}}"}');
    expect(out.source).toContain('{"{{contact.firstName}}"}');
    expect(out.source).toContain('{"{{#if u}}"}<Link href={u}>a</Link>');
  });
});

describe("dotted reads", () => {
  it("reads a member, and types the root as an object", async () => {
    const out = await proven(
      template(
        `<Text>{"{{contact.firstName}} {{contact.last}} at {{org.a.b}}"}</Text>`
      )
    );
    expect(out.source).toContain(
      "`${contact.firstName} ${contact.last} at ${org.a.b}`"
    );
    expect(signature(out.source)).toBe("{ keep, contact, org }: Props");
    expect(out.source).toContain(
      "contact?: { firstName?: string; last?: string };"
    );
    expect(out.source).toContain("org?: { a?: { b?: string } };");
    expect(kinds(out)).toEqual(["engine-only"]);
  });

  it("skips a condition on a dotted name", () => {
    skips(
      template(`<Text>{"{{#if a.b}}x{{/if}}"}</Text>`),
      "a condition on a dotted name"
    );
  });
});

describe("the Props type", () => {
  const site = `<Text>{"{{name}} {{keep}}"}</Text>`;

  it("never edits an existing member", () => {
    const out = migrate(
      template(site, { props: "keep?: string;\n  name: number" })
    );
    expect(out.source).toContain("keep?: string;\n  name: number\n};");
  });

  it("adds to an interface, an inline literal and an empty type", () => {
    const body = `return <Html>{"{{b}}"}</Html>;`;
    const head = `import { Html } from "@react-email/components";\n`;
    expect(
      migrate(
        `${head}interface Props { a?: string }\nexport default function T({ a }: Props) { ${body} }`
      ).source
    ).toContain("interface Props { a?: string; b?: string }");
    expect(
      migrate(
        `${head}export default function T({ a }: { a?: string }) { ${body} }`
      ).source
    ).toContain("T({ a, b }: { a?: string; b?: string })");
    expect(
      migrate(
        `${head}type P = {};\nexport default function T({}: P) { ${body} }`
      ).source
    ).toContain(
      "type P = { b?: string };\nexport default function T({ b }: P)"
    );
  });

  it("creates no Props type where there is none", () => {
    const out = migrate(
      `import { Html } from "@react-email/components";
export default function T({ a }) { return <Html>{"{{b}}"}</Html>; }`
    );
    expect(out.source).toContain("T({ a, b }) { return <Html>{b}</Html>; }");
  });

  it("keeps an added member optional, so nothing becomes required", async () => {
    const out = migrate(template(`<Text>{"{{name}}"}</Text>`));
    const result = await compile({
      entry: ENTRY,
      files: { [ENTRY]: out.source },
    });
    expect(result.variableSchema).toContainEqual({
      name: "name",
      sesName: "name",
      type: "string",
      required: false,
    });
  });
});

describe("skipped sites", () => {
  const text = (s: string) => `<Text>{"${s}"}</Text>`;

  it("outside the default-export component: a helper in the file", () => {
    skips(
      template("<Text>t</Text>", {
        top: `function Helper() { return <Text>{"{{x}}"}</Text>; }`,
      }),
      "outside the template's default-export component"
    );
  });

  it("outside the default-export component: a library file, unchanged", () => {
    const footer = loadFiles(CORPUS)["templates/_components/footer.tsx"];
    const source = `${footer as string}
export function Unsubscribe() { return <Link href="{{unsubscribeUrl}}">x</Link>; }
`;
    skips(source, "outside the template's default-export component");
  });

  it("outside the default-export component: a module constant", () => {
    skips(
      template("<Text>{url}</Text>", { top: `const url = "{{x}}";` }),
      "outside the template's default-export component"
    );
  });

  it("a module export", () => {
    skips(
      template("<Text>t</Text>", { top: `export const subject = "{{x}}";` }),
      "module export"
    );
  });

  it("a raw HTML variable", () => {
    skips(template(text("{{{items}}}")), "raw HTML variable");
  });

  it("props that are not destructured", () => {
    skips(
      template(text("{{x}}"), { params: "_props: Props" }),
      "props are not destructured"
    );
    skips(
      template(text("{{x}}"), { params: "" }),
      "props are not destructured"
    );
  });

  it.each(["class", "default", "await", "eval", "arguments", "undefined"])(
    "the reserved word %s",
    (name) => {
      skips(
        template(text(`{{${name}}}`)),
        "the name is a JavaScript reserved word"
      );
    }
  );

  it.each(["constructor", "__proto__", "x.constructor", "x.length"])(
    "the blocked name %s",
    (name) => {
      skips(template(text(`{{${name}}}`)), "the name is not allowed");
    }
  );

  it.each(["this", "each"])("the handlebars keyword %s", (name) => {
    skips(
      template(text(`{{${name}}}`)),
      name === "this"
        ? "the name is a JavaScript reserved word"
        : "not a form the codemod rewrites"
    );
  });

  const shadowed = "name is shadowed at this site";

  it.each([
    ["a module binding", { top: `const x = "m";` }],
    ["an import", { top: `import x from "./x";` }],
    ["an exported constant", { top: `export const x = "m";` }],
    ["a component-level declaration", { preamble: `const x = "c";` }],
    ["a second parameter", { params: "{ keep }: Props, x" }],
    ["a prop bound under it", { params: "{ keep: x }: Props" }],
  ])("shadowed by %s", (_what, options) => {
    skips(template(text("{{x}}"), options), shadowed);
  });

  it("shadowed by a callback's parameter or declaration", () => {
    skips(
      template(`{["a"].map((x) => <Text key={x}>{"{{x}}"}</Text>)}`),
      shadowed
    );
    skips(
      template(
        `{["a"].map((i) => { const x = i; return <Text key={x}>{"{{x}}"}</Text>; })}`
      ),
      shadowed
    );
  });

  it("shadowed: a global the component reads would be rebound", () => {
    skips(
      template(`<Text>{String(1)}</Text><Text>{"{{String}}"}</Text>`),
      shadowed
    );
  });

  it("binds a name that a callback elsewhere uses for something else", async () => {
    const out = await proven(
      template(
        `{["a"].map((x) => <Text key={x}>{x}</Text>)}<Text>{"{{x}}"}</Text>`
      )
    );
    expect(signature(out.source)).toBe("{ keep, x }: Props");
  });

  it("a rest element, only when the destructure would need editing", () => {
    const params = "{ keep, ...rest }: Props";
    skips(
      template(text("{{x}}"), { params }),
      "props destructure has a rest element"
    );
    expect(kinds(migrate(template(text("{{keep}}"), { params })))).toEqual([
      "bare",
    ]);
  });

  it("a parameter default", () => {
    skips(
      template("<Text>{keep}</Text>", { params: `{ keep = "{{x}}" }: Props` }),
      "in a parameter default"
    );
  });

  it.each([
    "{{ x }}",
    "{{#each items}}{{this}}{{/each}}",
    "{{x|}}",
    "{{#if a}}x{{else}}{{/if}}",
    "\\\\{{x}}",
    "{{x}}}",
    "{{! note }}",
  ])("a form it doesn't rewrite: %s", (literal) => {
    const out = migrate(template(text(literal)));
    expect(out.migrated).toEqual([]);
    expect(reasons(out)).toEqual(["not a form the codemod rewrites"]);
  });

  it.each(["a {{#if x}}", "{{/if}} b", "{{#if x}}{{y}}", "a{{else}}b"])(
    "a block tag sharing a string: %s",
    (literal) => {
      skips(
        template(text(literal)),
        "a block tag shares a string with other content"
      );
    }
  );

  it("block tags that aren't matching siblings", () => {
    const out = migrate(
      template(
        `<Section>{"{{#if x}}"}<Text>a</Text></Section><Section>{"{{/if}}"}</Section>`
      )
    );
    expect(out.migrated).toEqual([]);
    expect(reasons(out)).toEqual([
      "block tags aren't matching siblings",
      "block tags aren't matching siblings",
    ]);
  });

  it("a split block around a stray tag", () => {
    const out = migrate(
      template(`<Section>{"{{#if x}}"}{"a {{else}} b"}{"{{/if}}"}</Section>`)
    );
    expect(out.migrated).toEqual([]);
    expect(out.source).toContain('{"{{#if x}}"}');
  });

  it("a conditional in a URL attribute", () => {
    skips(
      template(`<Link href="{{x|https://a.co}}">a</Link>`),
      "a conditional can't go in a URL attribute"
    );
  });

  it("a split block in <Preview>", () => {
    const out = migrate(
      template(`<Preview>{"{{#if x}}"}a{"{{/if}}"}</Preview>`)
    );
    expect(out.migrated).toEqual([]);
    expect(reasons(out)).toContain("a conditional in <Preview> must hold text");
  });

  it("a template literal with expressions", () => {
    skips(
      template("<Text>{`{{x}} ${keep}`}</Text>"),
      "template literal with expressions"
    );
  });

  it("braces written as character references", () => {
    skips(
      template("<Text>&#123;&#123;x&#125;&#125;</Text>"),
      "written with character references"
    );
  });

  it("ignores strings in types and object keys", () => {
    const source = template("<Text>{keep}</Text>", {
      preamble: `const m: Record<"{{t}}", string> = { "{{k}}": "v" };`,
    });
    expect(migrate(source)).toEqual({
      source,
      migrated: [],
      skipped: [],
    });
  });
});

describe("refused sources", () => {
  it("over the size cap, before parsing", () => {
    expect(() => migrate("(".repeat(LIMITS.sourceBytes + 1))).toThrow(
      /characters/
    );
  });

  it("that don't parse, or pass a JSX cap", () => {
    expect(() => migrate("export default (")).toThrow(TemplateParseError);
    const deep = `${"<a>".repeat(200)}${"</a>".repeat(200)}`;
    expect(() => migrate(template(deep))).toThrow(/nests deeper/);
  });
});

describe("which file it is", () => {
  const source = `import { Link, Section } from "@react-email/components";
export default function Footer({ year }: { year: string }) {
  return <Section>{year} <Link href="{{unsubscribeUrl}}">Unsubscribe</Link></Section>;
}
`;
  const scope = "outside the template's default-export component";

  it("skips every site of a library file with a default export", () => {
    const out = migrate(source, { path: "templates/_components/footer.tsx" });
    expect(out.source).toBe(source);
    expect(out.migrated).toEqual([]);
    expect(reasons(out)).toEqual([scope]);
  });

  it("gives that reason for every site, whatever else is wrong with it", () => {
    const out = migrate(
      template(
        `<Text>{"{{{raw}}}"}</Text><Text>{"{{a b}}"}</Text><Section>{"{{/if}}"}</Section><Section>{"{{#if x}}"}<Text>a</Text>{"{{/if}}"}</Section>`
      ),
      { path: "components/footer.tsx" }
    );
    expect(out.migrated).toEqual([]);
    expect(new Set(reasons(out))).toEqual(new Set([scope]));
  });

  const entries = table.invalid.filter((r) => r.rule === "template");

  it.each(entries)("rewrites a template entry: $path", ({ path }) => {
    expect(kinds(migrate(source, { path }))).toEqual(["bare"]);
  });

  it.each([
    ...table.valid,
    { path: "wraps.config.ts" },
    { path: "templates/welcome.d.ts" },
    { path: "wraps/templates/welcome.tsx" },
  ])("leaves a file that isn't one: $path", ({ path }) => {
    const out = migrate(source, { path });
    expect(out.source).toBe(source);
    expect(reasons(out)).toEqual([scope]);
  });
});

describe("a name the component assigns", () => {
  const assigned = "name is shadowed at this site";
  const site = `<Text>{"{{title}}"}</Text>`;

  it.each([
    "title = `${title} | Acme`;",
    'title += "!";',
    "title++;",
    '[title] = ["a"];',
    '({ title } = { title: "a" });',
    '({ a: title = "d" } = {});',
    "title! = 'a';",
    'for (title of ["a"]) {}',
    "for (title in { a: 1 }) {}",
    'if (keep) { title = "a"; }',
    "suffix: { title = `${title} | Acme`; }",
    'outer: for (title of ["a"]) {}',
  ])("%s", (preamble) => {
    skips(
      template(site, { params: "{ keep, title }: Props", preamble }),
      assigned
    );
    skips(template(site, { preamble }), assigned);
  });

  it("in a split block's condition", () => {
    const out = migrate(
      template(
        `<Section>{"{{#if title}}"}<Text>a</Text>{"{{/if}}"}</Section>`,
        {
          params: "{ title }: Props",
          preamble: 'title = "a";',
        }
      )
    );
    expect(out.migrated).toEqual([]);
    expect(reasons(out)).toEqual([assigned]);
  });
});

it("reads a site inside a labeled block", () => {
  const out = migrate(
    template("<Text>t</Text>", { preamble: `done: { f("{{x}}"); }` })
  );
  expect(out.source).toContain("done: { f(x); }");
  expect(out.skipped).toEqual([]);
});

describe("a fallback on a prop that isn't optional", () => {
  it("is skipped, so the prop doesn't become required", async () => {
    const source = template(
      `<Text>{"Hi {{name|there}}"}</Text><Text>{"Account: {{name}}"}</Text>`,
      { params: "{ name }: Props", props: "name: string;" }
    );
    const out = await proven(source);
    expect(reasons(out)).toEqual(["a fallback on a required prop"]);
    expect(out.source).toContain('{"Hi {{name|there}}"}');
    expect(kinds(out)).toEqual(["bare"]);
  });
});

describe("bare only where the value goes straight into the markup", () => {
  const kindsOf = async (source: string) => {
    const out = await proven(source);
    return kinds(out);
  };
  const own = {
    top: `function Panel({ label, children }: { label?: string; children?: unknown }) {
  return <Section title={label}>{children ? <Text>set</Text> : null}</Section>;
}`,
  };

  it.each([
    ["a child", `<Text>{"{{x}}"}</Text>`],
    ["a child of a fragment", `<><>{"{{x}}"}</></>`],
    ["an attribute", `<Text title="{{x}}">t</Text>`],
    ["a braced attribute", `<Text title={"{{x}}"}>t</Text>`],
    ["a style value", `<Text style={{ width: "{{x}}" }}>t</Text>`],
    ["an HTML tag", `<div title="{{x}}">{"{{x}}"}</div>`],
  ])("bare: %s", async (what, body) => {
    expect(await kindsOf(template(body))).toEqual(
      what === "an HTML tag" ? ["bare", "bare"] : ["bare"]
    );
  });

  it.each([
    ["a constant", "<Text>{p}</Text>", { preamble: `const p = "{{x}}";` }],
    [
      "a return value",
      "<Text>{f()}</Text>",
      { preamble: `const f = () => "{{x}}";` },
    ],
    [
      "a function argument",
      `<Text>{[1].map(() => "").concat("{{x}}")}</Text>`,
      {},
    ],
    ["a prop of the template's own component", `<Panel label="{{x}}" />`, own],
    [
      "a child of the template's own component",
      `<Panel>{"{{x}}"}</Panel>`,
      own,
    ],
    ["a part of an expression", `<Text>{"a " + "{{x}}"}</Text>`, {}],
    [
      "a prop's object that isn't a style",
      `<Panel label={{ a: "{{x}}" }.a} />`,
      own,
    ],
  ])("engine-only: %s", async (_what, body, options) => {
    const source = template(body, options);
    expect(kinds(migrate(source))).toEqual(["engine-only"]);
    expect(migrate(source, { engineOnly: false }).source).toBe(source);
  });
});

describe("the output parses", () => {
  it.each([
    [`return"{{x}}"`, "return x"],
    [`switch (keep) { case"{{x}}": break; }`, "case x:"],
    [`"{{x}}"in{};`, "x in{}"],
    [`const y = typeof"{{x}}";`, "typeof x"],
    [`const é = "a"in{}; const z = "{{x}}"as string;`, "x as string"],
  ])("never joins a neighbouring word: %s", (preamble, expected) => {
    const out = migrate(template("<Text>t</Text>", { preamble }));
    expect(out.source).toContain(expected);
  });

  it("gives back the source, every site skipped, when it wouldn't", () => {
    // `delete name` is a syntax error where `delete "…"` isn't.
    const source = template(`<Text>{"{{y}}"}</Text>`, {
      preamble: `delete "{{x}}";`,
    });
    const out = migrate(source);
    expect(out.source).toBe(source);
    expect(out.migrated).toEqual([]);
    expect(reasons(out)).toEqual([
      "the rewrite would not parse",
      "the rewrite would not parse",
    ]);
  });
});

describe("what surrounds a site is kept", () => {
  const head = `import { Html } from "@react-email/components";\n`;
  const body = `return <Html>{"{{b}}"}</Html>;`;

  it("comments in an empty destructure and an empty Props type", async () => {
    const source = `${head}type P = {
  // filled in by marketing
};
export default function T({ /* none yet */ }: P) { ${body} }
`;
    const out = await proven(source);
    expect(out.source).toContain("// filled in by marketing\n};");
    expect(out.source).toContain("/* none yet */");
    expect(kinds(out)).toEqual(["bare"]);
  });

  it("CRLF line endings, added lines included", async () => {
    const source = template(
      `\n      <Text>{"{{x}}"}</Text>\n      <Text title="a\n  {{y}}">t</Text><Text>{"a\\n{{z}}"}</Text>\n    `
    ).replaceAll("\n", "\r\n");
    const out = await proven(source);
    expect(out.source.replaceAll("\r\n", "")).not.toContain("\n");
    expect(out.source).toContain(
      "x?: string;\r\n  y?: string;\r\n  z?: string;\r\n};"
    );
  });

  it("multi-byte characters around a site", async () => {
    const out = await proven(
      template(`<Text title="é 👋 {{x}} 日本">{"👋 {{y}} 👋"}</Text>`)
    );
    expect(out.source).toContain("title={`é 👋 ${x} 日本`}");
    expect(out.source).toContain("{`👋 ${y} 👋`}");
  });

  it("a line break in an attribute", async () => {
    await proven(template(`<Text title="a\n    {{x}}\n\nb">t</Text>`));
  });
});
