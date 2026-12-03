// The closed value domain (087 review 1, findings 1-3): templates never reach a
// native object or method, can't forge React elements or raw HTML, and can't
// exhaust memory or CPU. Every payload here is harmless (a marker string or
// `typeof process`), and afterEach checks no intrinsic prototype was touched.
import { describe, expect, it } from "vitest";
import { LIMITS, type ModuleSet, render } from "../src/index";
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
