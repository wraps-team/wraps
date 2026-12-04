// The hostile inputs of 087 review 2, as data. `test/output.test.ts` runs
// them in vitest; `test/run-review2-case.ts` runs one in a child process
// under a timeout, which is how the red run recorded the inputs that hang.
import {
  apply,
  bundleHash,
  compile,
  type ModuleSet,
  parse,
  render,
} from "../src/index";

export type CaseResult = { ok: boolean; detail: string };
export type Case = {
  name: string;
  finding: number;
  run: () => Promise<CaseResult>;
};

const SCRIPTY =
  /<script|<iframe|<base|<object|<embed|http-equiv="refresh"|srcdoc|javascript:|data:text\/html|data:image\/svg/i;

function file(source: string, extra: Record<string, string> = {}): ModuleSet {
  return {
    entry: "templates/t.tsx",
    files: { "templates/t.tsx": source, ...extra },
  };
}

/** A body between two safe siblings, inside <Html>. */
function entry(body: string, preamble = "", imports = "Html, Text"): ModuleSet {
  return file(`import { ${imports} } from "@react-email/components";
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
`);
}

/** A whole document under <Tailwind>, with a <Head> for non-inlinable rules. */
function tailwind(body: string, preamble = "", imports = "Text"): ModuleSet {
  return file(`import { Tailwind, Html, Head, Body, ${imports} } from "@react-email/components";
export default function T() {
  ${preamble}
  return (
    <Tailwind><Html><Head /><Body>
      <Text>safe-before</Text>
      ${body}
      <Text>safe-after</Text>
    </Body></Html></Tailwind>
  );
}
`);
}

/** Rendered output carries no script, no unsafe URL, and an issue was reported. */
async function contained(ms: ModuleSet, maxMs = 10_000): Promise<CaseResult> {
  const started = Date.now();
  const out = await render(ms);
  const ms_ = Date.now() - started;
  const leaked = SCRIPTY.exec(out.html)?.[0];
  const ok = !leaked && out.issues.length > 0 && ms_ < maxMs;
  return {
    ok,
    detail: `${ms_} ms; issues: ${out.issues.length ? out.issues.map((i) => i.message.slice(0, 80)).join(" | ") : "none"}; leaked: ${leaked ?? "nothing"}; html ${out.html.length} chars`,
  };
}

const LONG = "1".padEnd(40, "0");

export const CASES: Case[] = [
  // Finding 1: Heading's `as`.
  ...[
    `<Heading as="script">{"alert(document.domain)"}</Heading>`,
    `<Heading as="script" src="https://evil.example/x.js" />`,
    `<Heading as="iframe" srcDoc="<script>alert(1)</script>" />`,
    `<Heading as="base" href="https://evil.example/" />`,
    `<Heading as="meta" httpEquiv="refresh" content="0;url=https://evil.example" />`,
  ].map(
    (body): Case => ({
      name: `F1 ${body.slice(0, 48)}`,
      finding: 1,
      run: () => contained(entry(body, "", "Html, Text, Heading")),
    })
  ),
  {
    name: `F1 <Heading as="style">`,
    finding: 1,
    run: async () => {
      const out = await render(
        entry(
          `<Heading as="style">{"*{display:none}"}</Heading>`,
          "",
          "Html, Text, Heading"
        )
      );
      const ok = !out.html.includes("<style") && out.issues.length > 0;
      return {
        ok,
        detail: `issues ${out.issues.length}; style tag: ${out.html.includes("<style")}`,
      };
    },
  },
  // Finding 2: non-string values skip the URL check.
  {
    name: "F2 <a href={[data:text/html]}>",
    finding: 2,
    run: () =>
      contained(
        entry(`<a href={["data:text/html,<script>alert(1)</script>"]}>x</a>`)
      ),
  },
  {
    name: "F2 <Link target=_self href={[data:]}>",
    finding: 2,
    run: () =>
      contained(
        entry(
          `<Link target="_self" href={["data:text/html,<script>alert(1)</script>"]}>x</Link>`,
          "",
          "Html, Text, Link"
        )
      ),
  },
  {
    name: "F2 <Img src={[data:image/svg]}>",
    finding: 2,
    run: () =>
      contained(
        entry(
          `<Img src={["data:image/svg+xml,<svg onload=alert(1)>"]} />`,
          "",
          "Html, Text, Img"
        )
      ),
  },
  {
    name: "F2 className as an array",
    finding: 2,
    run: () =>
      contained(tailwind(`<Text className={["hover:bg-red-500"]}>x</Text>`)),
  },
  // Found while fixing review 2: placeholders inside a URL.
  ...[
    `<a href="{{x|data:text/html,<script>alert(1)</script>}}">x</a>`,
    `<a href={"javascript{{x}}:alert(1)"}>x</a>`,
    `<a href={"java{{#if x}}{{/if}}script:alert(1)"}>x</a>`,
    `<a href="{{x}}:alert(1)">x</a>`,
    `<Img src="{{x|data:image/svg+xml,<svg onload=alert(1)>}}" />`,
  ].map(
    (body): Case => ({
      name: `F2b ${body.slice(0, 52)}`,
      finding: 2,
      run: async () => {
        const out = await compile(entry(body, "", "Html, Text, Img"));
        const url = /(href|src)="[^"]*"/.exec(out.compiledHtml)?.[0];
        return {
          ok: out.issues.length > 0 && url === undefined,
          detail: `issues: ${out.issues.map((i) => i.message).join(" | ") || "none"}; url: ${url ?? "none"}`,
        };
      },
    })
  ),
  // Finding 3: Button padding bypasses (Button loops once per 10px).
  {
    name: "F3 Button paddingLeft with 40 digits",
    finding: 3,
    run: () =>
      contained(
        tailwind(
          `<Button href="https://x.test" style={{ paddingLeft: "${LONG}px" }}>Go</Button>`,
          "",
          "Text, Button"
        )
      ),
  },
  {
    name: "F3 Button pl-[40 digits px]",
    finding: 3,
    run: () =>
      contained(
        tailwind(
          `<Button href="https://x.test" className="pl-[${LONG}px]">Go</Button>`,
          "",
          "Text, Button"
        )
      ),
  },
  {
    name: "F3 Button p-[1px_1e20px] underscore shorthand",
    finding: 3,
    run: () =>
      contained(
        tailwind(
          `<Button href="https://x.test" className="p-[1px_100000000000000000000px]">Go</Button>`,
          "",
          "Text, Button"
        )
      ),
  },
  {
    name: "F3 Button pl-400000000000000000000 theme scale",
    finding: 3,
    run: () =>
      contained(
        tailwind(
          `<Button href="https://x.test" className="pl-400000000000000000000">Go</Button>`,
          "",
          "Text, Button"
        )
      ),
  },
  // Finding 4: element reuse and CodeInline doubling. CodeInline is no longer
  // allowed (087 review 3, finding 5), so its case is now refused outright.
  {
    name: "F4 one 1M-char element reused 1e8 times",
    finding: 4,
    run: () =>
      contained(
        entry(
          "<Section>{b}</Section>",
          `const s = "y".padStart(1000000);
  const e = <Text>{s}</Text>;
  const a = "x".padStart(10000).split("").map(() => e);
  const S1 = <Section>{a}</Section>;
  const b = "x".padStart(10000).split("").map(() => S1);`,
          "Html, Text, Section"
        ),
        30_000
      ),
  },
  {
    name: "F4 CodeInline nested 40 deep",
    finding: 4,
    run: () =>
      contained(
        file(`import { Html, Text, CodeInline } from "@react-email/components";
function N({ d }: { d: number }) { return d === 0 ? "x" : <CodeInline><N d={d - 1} /></CodeInline>; }
export default function T() {
  return (<Html><Text>safe-before</Text><N d={40} /><Text>safe-after</Text></Html>);
}
`),
        30_000
      ),
  },
  // Finding 5: Tailwind work within one render.
  {
    name: "F5 12k elements x 30 class tokens under Tailwind",
    finding: 5,
    run: () =>
      contained(
        tailwind(
          "{a.map((_c, i) => <Text className={cls}>.</Text>)}{a.map((_c, i) => <Text className={cls}>.</Text>)}",
          `const cls = "m-1 p-1 mt-1 mb-1 ml-1 mr-1 pt-1 pb-1 pl-1 pr-1 w-1 h-1 text-sm font-bold underline italic bg-red-500 text-white border rounded mx-1 my-1 px-1 py-1 leading-4 tracking-wide uppercase block flex gap-1";
  const a = "x".padStart(6000).split("");`
        ),
        30_000
      ),
  },
  // Finding 6: CSS escapes through Tailwind.
  {
    name: "F6 hover:bg-[url('\\00003c/style…')]",
    finding: 6,
    run: () =>
      contained(
        tailwind(
          String.raw`<Text className="hover:bg-[url('\00003c/style\00003e\00003cscript\00003ealert\0000601\000060\00003c/script\00003e')]">x</Text>`
        )
      ),
  },
  {
    name: "F6 hover:content-['\\00003c/style…']",
    finding: 6,
    run: () =>
      contained(
        tailwind(
          String.raw`<Text className="hover:content-['\00003c/style\00003e\00003cscript\00003ex\00003c/script\00003e']">x</Text>`
        )
      ),
  },
  // Finding 7: testData through native JSON.stringify.
  {
    name: "F7 testData of 400 references to a 1M string",
    finding: 7,
    run: async () => {
      const started = Date.now();
      const ms = file(`import { Html, Text } from "@react-email/components";
const s = "y".padStart(1000000);
export const testData = { a: "x".padStart(400).split("").map(() => s) };
export default function T() { return <Html><Text>hi</Text></Html>; }
`);
      try {
        const out = await compile(ms);
        const size = JSON.stringify(out.testData).length;
        const ok = out.issues.length > 0 && size < 1_000_000;
        return {
          ok,
          detail: `${Date.now() - started} ms; testData ${size} chars; issues ${out.issues.map((i) => i.message).join(" | ")}`,
        };
      } catch (err) {
        return {
          ok: false,
          detail: `compile threw: ${String(err).slice(0, 120)}`,
        };
      }
    },
  },
  {
    name: "F7 testData.toJSON that throws on its second call",
    finding: 7,
    run: async () => {
      const ms = file(`import { Html, Text } from "@react-email/components";
let n = 0;
export const testData = { toJSON: () => { n = n + 1; if (n > 1) { return missing; } return {}; } };
export default function T() { return <Html><Text>hi</Text></Html>; }
`);
      try {
        const out = await compile(ms);
        return {
          ok: out.issues.length > 0,
          detail: `issues ${out.issues.map((i) => i.message).join(" | ")}`,
        };
      } catch (err) {
        return {
          ok: false,
          detail: `compile threw: ${String(err).slice(0, 120)}`,
        };
      }
    },
  },
  // Finding 8: template-controlled regexes.
  {
    name: "F8 100k '{{a|' in text through compile",
    finding: 8,
    run: async () => {
      const started = Date.now();
      const out = await compile(
        entry(`<Text>{"".padStart(400000, "{{a|")}</Text>`)
      );
      const ms_ = Date.now() - started;
      return {
        ok: ms_ < 10_000,
        detail: `${ms_} ms; issues ${out.issues.length}`,
      };
    },
  },
  {
    name: "F8 HB_IF with 50k {{else}} in parse",
    finding: 8,
    run: async () => {
      const text = `{{/if}}{{#if a}}${"{{else}}".repeat(50_000)}`;
      const started = Date.now();
      let detail = "";
      try {
        const doc = parse(entry(`<Text>{${JSON.stringify(text)}}</Text>`));
        detail = `issues ${doc.issues.length}`;
      } catch (err) {
        detail = `threw ${String(err).slice(0, 80)}`;
      }
      const ms_ = Date.now() - started;
      return { ok: ms_ < 10_000, detail: `${ms_} ms; ${detail}` };
    },
  },
  // Finding 9: a re-export leaks a Lazy.
  {
    name: "F9 re-exported binding renders, no native function",
    finding: 9,
    run: async () => {
      const ms = file(
        `import { Html, Text } from "@react-email/components";
import { x } from "./lib";
export default function T() { return <Html><Text>{"v:" + String(Object.values(x).length)}</Text><Text>{typeof x}</Text></Html>; }
`,
        {
          "templates/lib.ts": `export { x } from "./y";\n`,
          "templates/y.ts": "export const x = { a: 1 };\n",
        }
      );
      const out = await render(ms);
      const ok =
        out.issues.length === 0 &&
        out.html.includes("v:1") &&
        out.html.includes("object");
      return {
        ok,
        detail: `issues ${out.issues.map((i) => i.message).join(" | ") || "none"}; ${/v:\d+/.exec(out.html)?.[0]}`,
      };
    },
  },
  // Finding 10: replaceSource against the input's closure.
  {
    name: "F10 replaceSource batch reaching a file outside the input closure",
    finding: 10,
    run: async () => {
      const ms = file(
        `import { Html, Text } from "@react-email/components";\nexport default function T() { return <Html><Text>hi</Text></Html>; }\n`,
        { "templates/other.tsx": "export const o = 1;\n" }
      );
      try {
        apply(
          ms,
          [
            {
              op: "replaceSource",
              path: "templates/t.tsx",
              text: `import { Html, Text } from "@react-email/components";\nimport { o } from "./other";\nexport default function T() { return <Html><Text>{o}</Text></Html>; }\n`,
            },
            {
              op: "replaceSource",
              path: "templates/other.tsx",
              text: "export const o = 2;\n",
            },
          ],
          { bundleHash: bundleHash(ms) }
        );
        return { ok: false, detail: "applied" };
      } catch (err) {
        return {
          ok: /not the entry or a file it imports/.test(String(err)),
          detail: String(err).slice(0, 120),
        };
      }
    },
  },
  // Finding 13: variables cap.
  {
    name: "F13 thousands of long prop names",
    finding: 13,
    run: async () => {
      const ms = entry(
        "<Text>{String(r.length)}</Text>",
        `const s = "z".padStart(200, "z");
  const r = "x".padStart(3000).split("").map((_c, i) => props["v" + String(i) + s]);`
      );
      ms.files["templates/t.tsx"] = (
        ms.files["templates/t.tsx"] as string
      ).replace(
        "export default function T() {",
        "export default function T(props: Record<string, string>) {"
      );
      const out = await compile(ms);
      const n = out.variables.length;
      const longest = Math.max(0, ...out.variables.map((v) => v.name.length));
      return {
        ok: n <= 500 && longest <= 64,
        detail: `${n} variables, longest ${longest}`,
      };
    },
  },
];
