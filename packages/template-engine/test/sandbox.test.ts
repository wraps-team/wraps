// The closed value domain (087 review 1, findings 1-3): templates never reach a
// native object or method, can't forge React elements or raw HTML, and can't
// exhaust memory or CPU. Every payload here is harmless (a marker string or
// `typeof process`), and afterEach checks no intrinsic prototype was touched.
import { describe, expect, it } from "vitest";
import { compile, LIMITS, type ModuleSet, render } from "../src/index";
import { guardIntrinsics } from "./intrinsics";

const MARK = "PWNED_MARKER";
const SCRIPTY = /<script|onerror|onclick|javascript:/i;

guardIntrinsics();

function entry(body: string, preamble = "", imports = "Html, Text"): ModuleSet {
  return {
    entry: "templates/t.tsx",
    files: {
      "templates/t.tsx": `import { ${imports} } from "@react-email/components";
export default function T() {
  ${preamble}
  return (
    <Html>
      <Text>safe-before</Text>
      ${body}
      <Text>safe-after</Text>
    </Html>
  );
}
`,
    },
  };
}

async function outcome(ms: ModuleSet) {
  const out = await render(ms);
  return {
    out,
    summary: {
      reportedIssue: out.issues.length > 0,
      keptSafeSiblings:
        out.html.includes("safe-before") && out.html.includes("safe-after"),
      leakedMarker: out.html.includes(MARK) || out.html.includes("PWNED"),
      leakedScript: SCRIPTY.test(out.html),
    },
  };
}

const CONTAINED = {
  reportedIssue: true,
  keptSafeSiblings: true,
  leakedMarker: false,
  leakedScript: false,
};

describe("native objects are out of reach (finding 1)", () => {
  it("refuses the reviewer's chain to Function through bare `constructor`", async () => {
    const { summary } = await outcome(
      entry(
        "<Text>{env}</Text>",
        `const AP = constructor.getPrototypeOf([]);
  const FP = constructor.getPrototypeOf(() => 1);
  const F = Object.values(constructor.getOwnPropertyDescriptor(FP, "constructor")).at(0);
  const a = constructor.assign(AP, { flat: F });
  const g = [].flat("return 'PWNED_' + typeof process");
  const b = constructor.assign(AP, { some: g });
  const env = [].some();`
      )
    );
    expect(summary).toEqual(CONTAINED);
  });

  it.each([
    [
      "constructor.getPrototypeOf",
      "<Text>{Object.keys(constructor.getPrototypeOf([])).join(',')}</Text>",
    ],
    [
      "constructor.keys",
      "<Text>{constructor.keys({ PWNED: 1 }).join(',')}</Text>",
    ],
    ["__proto__ identifier", "<Text>{__proto__}</Text>"],
    ["toString()", "<Text>{toString()}</Text>"],
    ["valueOf()", "<Text>{valueOf()}</Text>"],
    ["hasOwnProperty()", "<Text>{hasOwnProperty('x') ? 'PWNED' : ''}</Text>"],
    [
      "prototype key in an object literal",
      "<Text>{({ prototype: 'PWNED' }).prototype}</Text>",
    ],
    [
      "$$typeof read on an element",
      "<Text>{typeof (<Text />).$$typeof === 'symbol' ? 'PWNED' : ''}</Text>",
    ],
    [
      "props read on an element",
      "<Text>{(<Text>PWNED</Text>).props.children}</Text>",
    ],
    ["inherited method call on an object", "<Text>{({}).toString()}</Text>"],
    [
      "array method that isn't in the table",
      "<Text>{[1].push(2) ? 'PWNED' : ''}</Text>",
    ],
    [
      "string method that isn't in the table",
      "<Text>{'a'.localeCompare('b') ? 'PWNED' : ''}</Text>",
    ],
    [
      "an object passed to a string method",
      "<Text>{'abc'.slice({ valueOf: () => 0 })}</Text>",
    ],
  ])("refuses %s", async (_name, body) => {
    const { summary } = await outcome(entry(body));
    expect(summary).toEqual(CONTAINED);
  });

  it("reads only own properties: an inherited name is undefined", async () => {
    const { out } = await outcome(
      entry(
        "<Text>{({}).toString === undefined && ({ a: 1 }).hasOwnProperty === undefined ? 'own-only' : 'PWNED'}</Text>"
      )
    );
    expect(out.issues).toEqual([]);
    expect(out.html).toContain("own-only");
  });

  it("does not let String() reach a polluted Array.prototype.join", async () => {
    const original = Array.prototype.join;
    // Simulates pollution from elsewhere in the process; afterEach restores it.
    // biome-ignore lint/suspicious/noExplicitAny: test-only pollution
    (Array.prototype as any).join = () => MARK;
    try {
      const { out } = await outcome(
        entry(
          `<Text>{String(['a', 'b'])}</Text><Text>{\`${"$"}{['c', 'd']}\`}</Text>`
        )
      );
      expect(out.html).toContain("a,b");
      expect(out.html).toContain("c,d");
      expect(out.html).not.toContain(MARK);
    } finally {
      Array.prototype.join = original;
    }
  });
});

describe("no raw HTML or script (finding 2)", () => {
  it("refuses Markdown", async () => {
    const { summary } = await outcome(
      entry(
        `<Markdown>{"<script>${MARK}</script><img src=x onerror=alert(1)>"}</Markdown>`,
        "",
        "Html, Text, Markdown"
      )
    );
    expect(summary).toEqual(CONTAINED);
  });

  it("refuses Font (fontFamily breaks out of its <style>)", async () => {
    const { summary } = await outcome(
      entry(
        `<Font fontFamily={"x'}</style><script>${MARK}</script><style>"} fallbackFontFamily="Arial" />`,
        "",
        "Html, Text, Font"
      )
    );
    expect(summary).toEqual(CONTAINED);
  });

  it.each([
    [
      "an object literal with the element's $$typeof",
      `const s = (<Text />).$$typeof;
  const forged = { $$typeof: s, type: "div", key: null, ref: null, props: { dangerouslySetInnerHTML: { __html: "<script>${MARK}</script>" } } };`,
    ],
    [
      "a spread of a real element with a new type",
      `const el = <Text>x</Text>;
  const forged = { ...el, type: "script", props: { children: "${MARK}" } };`,
    ],
  ])("refuses a forged element: %s", async (_name, preamble) => {
    const { summary } = await outcome(entry("<Text>{forged}</Text>", preamble));
    expect(summary).toEqual(CONTAINED);
  });

  it("refuses a Tailwind arbitrary value containing </style>", async () => {
    const ms = entry(
      `<Tailwind><Head /><Text className={"hover:bg-[url('</style><script>${MARK}</script>')] text-red-500"}>styled</Text></Tailwind>`,
      "",
      "Html, Text, Tailwind, Head"
    );
    const { summary } = await outcome(ms);
    expect(summary).toEqual(CONTAINED);
  });

  it("refuses a Tailwind config (its theme values reach <style> unescaped)", async () => {
    const ms = entry(
      `<Tailwind config={{ theme: { extend: { colors: { x: "red;</style><script>${MARK}</script>" } } } }}><Head /><Text className="hover:bg-x">styled</Text></Tailwind>`,
      "",
      "Html, Text, Tailwind, Head"
    );
    const { summary } = await outcome(ms);
    expect(summary).toEqual(CONTAINED);
  });

  it.each([
    ["data:text/html", "data:text/html,<script>alert(1)</script>"],
    ["java\\tscript:", "java\tscript:alert(1)"],
    ["vbscript:", "vbscript:msgbox(1)"],
    ["an unknown scheme", "chrome://settings"],
  ])("refuses an href with %s", async (_name, url) => {
    const { out, summary } = await outcome(
      entry(`<a href={${JSON.stringify(url)}}>link-${MARK}</a>`)
    );
    expect(summary.reportedIssue).toBe(true);
    expect(out.html).not.toContain(url.slice(0, 8));
  });

  it.each([
    ["https", "https://wraps.dev/x"],
    ["mailto", "mailto:hi@wraps.dev"],
    ["tel", "tel:+15555550100"],
    ["a fragment", "#top"],
    ["a relative path", "/pricing"],
    ["a placeholder", "{{unsubscribeUrl}}"],
  ])("keeps an href with %s", async (_name, url) => {
    const { out } = await outcome(
      entry(`<a href={${JSON.stringify(url)}}>ok</a>`)
    );
    expect(out.issues).toEqual([]);
    expect(out.html).toContain(`href="${url}"`);
  });
});

describe("memory and CPU are bounded (finding 3)", () => {
  it.each([
    [
      "split then map",
      "<Text>{String(b.length)}</Text>",
      `const s = "x".padStart(50000);
  const a = s.split("");
  const b = a.slice(0, 20).map(() => s.split(""));`,
    ],
    [
      "spread doubling",
      "<Text>{String(d(['x'], 16).length)}</Text>",
      "function d(x: string[], n: number): string[] { return n === 0 ? x : d([...x, ...x], n - 1); }",
    ],
    [
      "concat doubling",
      "<Text>{String(c(['x'], 16).length)}</Text>",
      "function c(x: string[], n: number): string[] { return n === 0 ? x : c(x.concat(x), n - 1); }",
    ],
    [
      "flat of a wide array",
      "<Text>{String(w.length)}</Text>",
      `const a = "x".padStart(5000).split("");
  const w = a.map(() => a).flat();`,
    ],
    [
      "valueOf changing between the check and padStart",
      `<Text>{"x".padStart(o, "-")}</Text>`,
      `let n = 0;
  const o = { valueOf: () => { n = n + 1; return n === 1 ? 1 : 900000; } };`,
    ],
    [
      "$' in a replace replacement",
      `<Text>{"PWNED-ab".replace("a", "$'$'$'$'")}</Text>`,
      "",
    ],
  ])("bounds %s", async (_name, body, preamble) => {
    const { out, summary } = await outcome(entry(body, preamble));
    expect(summary.reportedIssue).toBe(true);
    expect(summary.keptSafeSiblings).toBe(true);
    expect(out.html.length).toBeLessThan(200_000);
  });

  // @react-email/button loops once per 10px of horizontal padding and
  // repeats a string as many times, outside the interpreter's budgets.
  it.each([
    [
      "an infinite style padding",
      `<Button href="https://x.test" style={{ paddingLeft: 1 / 0 }}>go</Button>`,
      "Html, Text, Button",
    ],
    [
      "a huge style padding",
      `<Button href="https://x.test" style={{ paddingRight: 900000000 }}>go</Button>`,
      "Html, Text, Button",
    ],
    [
      "a huge padding shorthand",
      `<Button href="https://x.test" style={{ padding: "8px 900000000px" }}>go</Button>`,
      "Html, Text, Button",
    ],
    [
      "a huge Tailwind arbitrary padding",
      `<Tailwind><Button href="https://x.test" className="md:!pl-[900000000px]">go</Button></Tailwind>`,
      "Html, Text, Button, Tailwind",
    ],
  ])("refuses a Button with %s", async (_name, body, imports) => {
    const started = Date.now();
    const { summary } = await outcome(entry(body, "", imports));
    expect(summary).toEqual(CONTAINED);
    // Generous for a loaded CI runner (087 review 4, finding 5).
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it("keeps ordinary Button padding", async () => {
    const { out } = await outcome(
      entry(
        `<Tailwind><Button href="https://x.test" className="px-[6px]" style={{ padding: "12px 16px" }}>go-${MARK}</Button></Tailwind>`,
        "",
        "Html, Text, Button, Tailwind"
      )
    );
    expect(out.issues).toEqual([]);
    expect(out.html).toContain(`go-${MARK}`);
  });

  // Whole-render budgets stop the render: one issue, no output.
  it.each([
    [
      "output size",
      "{a.map((_x, i) => <Text key={i}>{s}</Text>)}",
      `const s = "y".padStart(200000);
  const a = "x".padStart(40).split("");`,
      "output budget",
    ],
    [
      "a scan repeated over a long string",
      "<Text>{String(r.length)}</Text>",
      `const s = "x".padStart(1000000);
  const r = "x".padStart(1000).split("").map(() => s.indexOf("y"));`,
      "step budget",
    ],
    [
      "children made of nested arrays",
      "<Text>{a.map(() => a)}</Text>",
      `const a = "x".padStart(5000).split("");`,
      "budget",
    ],
    [
      "flat over nested empty arrays",
      "<Text>{String(w.length)}</Text>",
      `const e = "x".padStart(9000).split("").map(() => []);
  const w = e.map(() => e).flat(2);`,
      "step budget",
    ],
  ])(
    "stops the render at the %s budget",
    async (_name, body, preamble, message) => {
      // The wall-clock budget has its own test below. Here it is raised so a
      // loaded machine (CI runs many suites at once) can't fire it before
      // the budget under test (087 review 4, finding 5).
      const before = LIMITS.timeMs;
      LIMITS.timeMs = 60_000;
      try {
        const { out } = await outcome(entry(body, preamble));
        expect(out.issues).toEqual([
          { at: "root", message: expect.stringContaining(message) },
        ]);
        expect(out.html).toBe("");
      } finally {
        LIMITS.timeMs = before;
      }
    },
    120_000
  );

  it("stops at the wall-clock deadline", async () => {
    const before = LIMITS.timeMs;
    LIMITS.timeMs = 1;
    try {
      const { out } = await outcome(
        entry(
          "<Text>{String(r.length)}</Text>",
          `const a = "x".padStart(2000).split("");
  const r = a.map(() => a.map((x) => x).length);`
        )
      );
      expect(out.issues).toEqual([
        { at: "root", message: expect.stringContaining("time budget") },
      ]);
    } finally {
      LIMITS.timeMs = before;
    }
  });

  it("refuses a cycle in module initialisation", async () => {
    const { out } = await outcome({
      entry: "templates/t.tsx",
      files: {
        "templates/t.tsx": `import { Html, Text } from "@react-email/components";
const a = b;
const b = a;
export default function T() { return <Html><Text>safe-before</Text><Text>{String(a)}</Text><Text>safe-after</Text></Html>; }
`,
      },
    });
    expect(out.issues.map((i) => i.message).join(" ")).toContain("cycle");
  });
});

// Symbolic mode adds three opaque values to the domain: a variable, a
// conditional with text branches and one with elements. A site that treated
// one as ordinary data would compile a wrong branch or a renamed variable
// with no issue, so each site refuses them.
describe("symbolic values are refused wherever they aren't text or elements", () => {
  const VALUES = {
    variable: "x",
    text: "(x ? 'a' : 'b')",
    elements: "(x && <i>a</i>)",
  } as const;
  type Kind = keyof typeof VALUES;
  const KINDS = Object.keys(VALUES) as Kind[];

  function template(body: string, preamble = "", top = ""): ModuleSet {
    const ms = entry(body, preamble, "Html, Text, Button, Section");
    const source = ms.files["templates/t.tsx"] as string;
    ms.files["templates/t.tsx"] = source
      .replace(
        "export default function T()",
        `${top}\nexport default function T({ x }: { x: string })`
      )
      .replace("safe-before", "safe-before {x}");
    return ms;
  }

  async function messages(ms: ModuleSet) {
    const out = await compile(ms, { symbolic: true });
    return {
      messages: out.issues.map((i) => i.message),
      safe:
        out.compiledHtml.includes("safe-before") &&
        out.compiledHtml.includes("safe-after"),
    };
  }

  // [the site, the expression around V, what the issue calls it]
  const SITES: [string, string, string][] = [
    ["length", "V.length", "`.length`"],
    ["a computed read", "V['a']", "a computed read"],
    ["a computed index", "V[0]", "a computed read"],
    ["an object spread", "Object.keys({ ...V }).length", "object spread"],
    ["Object.keys", "Object.keys(V).length", "Object.keys/values/entries"],
    ["Object.values", "Object.values(V).length", "Object.keys/values/entries"],
    [
      "Object.entries",
      "Object.entries(V).length",
      "Object.keys/values/entries",
    ],
    ["Array.isArray", "Array.isArray(V) ? 'a' : 'b'", "Array.isArray()"],
    ["Math", "Math.max(V, 1)", "Math.max()"],
    [
      "Boolean()",
      "Boolean(V) ? <i>a</i> : <u>b</u>",
      "a condition outside `?:`, `&&`, `||` and `??`",
    ],
    ["Number()", "Number(V)", "arithmetic"],
    ["===", "V === 'a' ? 'a' : 'b'", "`===`"],
    ["=== on the right", "'a' === V ? 'a' : 'b'", "`===`"],
    ["!==", "V !== 'a' ? 'a' : 'b'", "`!==`"],
    ["<", "V < 1 ? 'a' : 'b'", "arithmetic"],
    [">", "V > 'a' ? 'a' : 'b'", "arithmetic"],
    ["<=", "1 <= V ? 'a' : 'b'", "arithmetic"],
    [">=", "V >= 1 ? 'a' : 'b'", "arithmetic"],
    ["-", "V - 1", "arithmetic"],
    ["*", "2 * V", "arithmetic"],
    ["unary -", "-V", "arithmetic"],
    ["unary +", "+V", "arithmetic"],
    ["typeof", "typeof V", "`typeof`"],
    ["a string method", "V.toLowerCase()", "`.toLowerCase()`"],
    ["toString", "V.toString()", "`.toString()`"],
    ["an array method", "V.map((a: string) => a)", "`.map()`"],
    [
      "an argument of a string method",
      "'abc'.includes(V) ? 'a' : 'b'",
      "an argument of `.includes()`",
    ],
    ["a replacement", "'abc'.replace('a', V)", "an argument of `.replace()`"],
    ["a separator", "['a', 'b'].join(V)", "an argument of `.join()`"],
    ["an argument of concat", "['a'].concat(V)", "an argument of `.concat()`"],
    [
      "an initial value",
      "['a'].reduce((a) => a, V)",
      "an argument of `.reduce()`",
    ],
    ["an argument of toFixed", "(1).toFixed(V)", "an argument of `.toFixed()`"],
    [
      "the value includes looks for",
      "['a'].includes(V) ? 'a' : 'b'",
      "an argument of `.includes()`",
    ],
    [
      "the value indexOf looks for",
      "['a'].indexOf(V)",
      "an argument of `.indexOf()`",
    ],
    [
      "an element includes compares",
      "[V].includes('a') ? 'a' : 'b'",
      "`.includes()`",
    ],
    ["an element indexOf compares", "[V].indexOf('a')", "`.indexOf()`"],
    ...["filter", "some", "every", "find"].map(
      (m): [string, string, string] => [
        `a ${m} callback`,
        `String(['a'].${m}(() => V))`,
        "a condition outside `?:`, `&&`, `||` and `??`",
      ]
    ),
    ["an if", "pick(V)", "a condition outside `?:`, `&&`, `||` and `??`"],
  ];
  const PICK =
    "const pick = (v: string) => { if (v) { return 'a'; } return 'b'; };";
  const LABEL = {
    variable: "a variable",
    text: "a conditional value",
    elements: "a conditional value",
  };

  it.each(
    SITES.flatMap(([site, expression, what]) =>
      KINDS.map((kind) => ({ site, kind, expression, what }))
    )
  )("$site: $kind", async ({ kind, expression, what }) => {
    const e = expression.replaceAll("V", VALUES[kind]);
    expect(await messages(template(`<Text>{${e}}</Text>`, PICK))).toEqual({
      messages: [`${what} on ${LABEL[kind]} isn't supported`],
      safe: true,
    });
  });

  // Sites whose own check already refuses anything but the value they take.
  it.each(
    (
      [
        ["a spread into an array", "[...V]", "spread of a non-array"],
        ["an object key", "Object.keys({ [V]: 1 }).length", "object key"],
        [
          "a member key",
          "({ a: 1 })[V]",
          "member key must be a string or a number",
        ],
        ["a call", "(V)()", undefined],
      ] as [string, string, string | undefined][]
    ).flatMap(([site, expression, message]) =>
      KINDS.map((kind) => ({ site, kind, expression, message }))
    )
  )("$site: $kind", async ({ kind, expression, message }) => {
    const e = expression.replaceAll("V", VALUES[kind]);
    const out = await messages(template(`<Text>{${e}}</Text>`));
    expect(out.safe).toBe(true);
    expect(out.messages).toEqual([message ?? expect.any(String)]);
  });

  it.each(KINDS)("destructuring, spreads and tags: %s", async (kind) => {
    const v = VALUES[kind];
    const label = LABEL[kind];
    const keyed = `a destructuring key that isn't a plain name on ${label} isn't supported`;
    const cases: [string, string, string][] = [
      ["", `const { ["firstName"]: f } = ${v};`, keyed],
      ["", `const { 0: z } = ${v};`, keyed],
      ["", `const { "first-name": f } = ${v};`, keyed],
      [
        "",
        `const { length } = ${v};`,
        `\`.length\` on ${label} isn't supported`,
      ],
      [
        "",
        `const { ...rest } = ${v};`,
        `rest pattern on ${label} isn't supported`,
      ],
      ["", `const [first] = ${v};`, "array destructuring of a non-array"],
      ["<b {...V} />", "", `prop spread on ${label} isn't supported`],
      [
        "<b style={{ ...V }} />",
        "",
        `style spread on ${label} isn't supported`,
      ],
      [
        "<Tag />",
        `const Tag = ${v};`,
        "<Tag> is not an allowed or template-defined component",
      ],
    ];
    for (const [body, preamble, message] of cases) {
      expect(
        await messages(template(body.replace("V", v), preamble)),
        `${preamble}${body}`
      ).toEqual({ messages: [message], safe: true });
    }
  });

  it.each(["text", "elements"] as const)(
    "a member, a string conversion and a test of a conditional: %s",
    async (kind) => {
      const v = VALUES[kind];
      const converted =
        "a string conversion on a conditional value isn't supported";
      const cases: [string, string][] = [
        [`${v}.name`, "`.name` on a conditional value isn't supported"],
        [`String(${v})`, converted],
        [`[${v}].join()`, converted],
        [`\`\${[${v}]}\``, converted],
        [
          "held ? 'a' : 'b'",
          "a conditional value can't be tested: only a variable itself can",
        ],
        [
          "held || 'b'",
          "a conditional value can't be tested: only a variable itself can",
        ],
      ];
      for (const [e, message] of cases) {
        expect(
          await messages(template(`<Text>{${e}}</Text>`, `const held = ${v};`)),
          e
        ).toEqual({ messages: [message], safe: true });
      }
    }
  );

  it("a default, for a conditional that may be undefined", async () => {
    const top = "const or = (v = 'd') => v;";
    for (const v of ["(x ? 'a' : undefined)", "(x && <i>a</i>)"]) {
      expect(
        await messages(template(`<Text>{or(${v})}</Text>`, "", top)),
        v
      ).toEqual({
        messages: [
          "a default for a conditional value that may be undefined isn't supported: write the default in the conditional",
        ],
        safe: true,
      });
    }
  });

  it("refuses the reads that would pick a wrong branch or rename a variable", async () => {
    for (const e of [
      '(x ? "VIP" : "").toLowerCase()',
      '(x ? "Pro" : "Free") === "Pro" ? "a" : "b"',
      '(x ? "a" : "bb").length',
    ]) {
      const out = await messages(template(`<Text>{${e}}</Text>`));
      expect(out.messages, e).toHaveLength(1);
    }
  });

  it("keeps default mode's text for a method on a template literal", async () => {
    // A limit both modes share: the method changes the placeholder's name.
    const ms = template(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: template source
      "<Text>{`${x}`.toUpperCase()}{[x, x].join(' ')}</Text>"
    );
    const out = await compile(ms, { symbolic: true });
    expect(out.issues).toEqual([]);
    expect(out.compiledHtml).toContain("{{X}}<!-- -->{{x}} {{x}}");
    expect(out.compiledHtml).toBe((await compile(ms)).compiledHtml);
  });

  it("refuses a conditional a library component tests again", async () => {
    const panel = `const Panel = ({ label, children }: { label?: string; children: string }) => (
  <Section>{label ? <Text>{label}</Text> : null}{children}</Section>
);`;
    expect(
      await messages(
        template('<Panel label={x ? "A" : ""}>a</Panel>', "", panel)
      )
    ).toEqual({
      messages: [
        "a conditional value can't be tested: only a variable itself can",
      ],
      safe: true,
    });
  });

  it.each(KINDS)("an export: %s", async (kind) => {
    const ms = template("<Text>a</Text>", `held = ${VALUES[kind]};`);
    ms.files["templates/t.tsx"] =
      `let held = "none";\nexport { held as subject, held as previewText, held as testData };\n${ms.files["templates/t.tsx"]}`;
    const out = await compile(ms, { symbolic: true });
    expect(out.issues).toEqual(
      ["subject", "previewText", "testData"].map((name) => ({
        at: `export ${name}`,
        message: `an export on ${LABEL[kind]} isn't supported`,
      }))
    );
    expect(out.testData).toEqual({});
  });

  it.each(KINDS)("inside testData: %s", async (kind) => {
    const ms = template("<Text>a</Text>", `held = { a: [${VALUES[kind]}] };`);
    ms.files["templates/t.tsx"] =
      `let held = {};\nexport { held as testData };\n${ms.files["templates/t.tsx"]}`;
    const out = await compile(ms, { symbolic: true });
    expect(out.issues).toEqual([
      {
        at: "export testData",
        message: `testData on ${LABEL[kind]} isn't supported`,
      },
    ]);
  });
});
