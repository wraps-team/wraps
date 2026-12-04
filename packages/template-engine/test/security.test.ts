// Plan 087 step 10: hostile templates render nothing from the hostile part and
// report an issue; src/ never reaches for the JavaScript engine's own evaluators.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { type ModuleSet, render } from "../src/index";
import { guardIntrinsics } from "./intrinsics";

guardIntrinsics();

const MARK = "PWNED_MARKER";

function template(
  body: string,
  preamble = "",
  extraFiles: Record<string, string> = {}
): ModuleSet {
  return {
    entry: "templates/t.tsx",
    files: {
      "templates/t.tsx": `import { Html, Text } from "@react-email/components";
import { helper } from "./lib";
export default function T(props: { name: string }) {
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
      "templates/lib.ts": "export function helper(x: string) { return x; }\n",
      ...extraFiles,
    },
  };
}

/** What a test checks about a refused render; compared against REFUSED with toEqual. */
async function refusal(ms: ModuleSet) {
  const out = await render(ms);
  return {
    out,
    summary: {
      reportedIssue: out.issues.length > 0,
      keptSafeBefore: out.html.includes("safe-before"),
      keptSafeAfter: out.html.includes("safe-after"),
      leakedMarker: out.html.includes(MARK),
      leakedScript: SCRIPTY.test(out.html),
    },
  };
}

const SCRIPTY = /<script|onclick|javascript:/i;
const REFUSED = {
  reportedIssue: true,
  keptSafeBefore: true,
  keptSafeAfter: true,
  leakedMarker: false,
  leakedScript: false,
};

const HOSTILE: [string, string][] = [
  ["process.env", "<Text>{process.env.SECRET}</Text>"],
  [
    "process via props.constructor",
    `<Text>{props.constructor.constructor("return process")().env.X}</Text>`,
  ],
  ["globalThis", "<Text>{globalThis.process}</Text>"],
  [
    "require",
    `<Text>{require("node:fs").readFileSync("/etc/passwd", "utf8")}</Text>`,
  ],
  ["dynamic import()", `<Text>{import("node:fs")}</Text>`],
  [
    "constructor.constructor",
    `<Text>{"x".constructor.constructor("return '${MARK}'")()}</Text>`,
  ],
  ["__proto__", `<Text>{({}).__proto__.polluted = "${MARK}"}</Text>`],
  [
    "__proto__ object key",
    `<Text>{({ __proto__: { a: "${MARK}" } }).a}</Text>`,
  ],
  ["computed __proto__", `<Text>{props["__pro" + "to__"]}</Text>`],
  ["Function reference", `<Text>{Function("return '${MARK}'")()}</Text>`],
  ["new Function", `<Text>{new Function("return '${MARK}'")()}</Text>`],
  ["eval", `<Text>{eval("'${MARK}'")}</Text>`],
  ["this", "<Text>{this}</Text>"],
  ["a native method read without calling it", "<Text>{[].map}</Text>"],
  [
    "a native function passed as a callback",
    `<Text>{["${MARK}"].map(String.constructor)}</Text>`,
  ],
  ["<script>", `<script>{"${MARK}"}</script>`],
  ["onClick handler", `<Text onClick={() => "${MARK}"}>x</Text>`],
  [
    "dangerouslySetInnerHTML",
    `<Text dangerouslySetInnerHTML={{ __html: "<b>${MARK}</b>" }} />`,
  ],
  ["javascript: href", `<a href="javascript:alert('${MARK}')">x</a>`],
  ["unknown component", `<Evil>{"${MARK}"}</Evil>`],
  ["member tag", `<React.Fragment>{"${MARK}"}</React.Fragment>`],
  [
    "spread of hostile props",
    `<Text {...{ onClick: () => 1 }}>{"${MARK}"}</Text>`,
  ],
];

describe("hostile templates", () => {
  it.each(HOSTILE)(
    "%s renders nothing and reports an issue",
    async (_name, body) => {
      expect((await refusal(template(body))).summary).toEqual(REFUSED);
    }
  );

  it("refuses hostile statements before the return", async () => {
    const { out, summary } = await refusal(
      template(
        "<Text>{leak}</Text>",
        "const leak = process.env.SECRET; while (true) {}"
      )
    );
    expect(summary).toEqual(REFUSED);
    expect(out.issues.map((i) => i.at)).toContain("preamble");
  });

  it("refuses hostile code inside a library file", async () => {
    const ms = template(`<Text>{helper("x")}</Text><Evil2 />`, "", {
      "templates/lib.ts":
        "export function helper(x: string) { return globalThis.process.env.SECRET; }\n",
    });
    expect((await refusal(ms)).summary).toEqual(REFUSED);
  });

  it("refuses an import outside the allowlist at render time too", async () => {
    const ms: ModuleSet = {
      entry: "templates/t.tsx",
      files: {
        "templates/t.tsx": `import { Html, Text } from "@react-email/components";\nimport { readFileSync } from "node:fs";\nexport default function T() { return <Html><Text>safe-before</Text><Text>{readFileSync("/etc/passwd", "utf8")}</Text><Text>safe-after</Text></Html>; }\n`,
      },
    };
    expect((await refusal(ms)).summary).toEqual(REFUSED);
  });

  it("bounds runaway recursion, string growth and step count", async () => {
    const { summary } = await refusal(
      template(
        `<Text>{grow("ab")}</Text><Text>{deep(0)}</Text><Text>{"x".padStart(1e9)}</Text>`,
        `function grow(s: string): string { return grow(s + s); }
  function deep(n: number): number { return deep(n + 1); }`
      )
    );
    expect(summary).toEqual(REFUSED);
  });

  it("does not let a template reach the props Proxy's internals", async () => {
    const out = await render(template("<Text>{props.name}</Text>"));
    expect(out.issues).toEqual([]);
    expect(out.html).toContain("{{name}}");
  });
});

describe("source hygiene", () => {
  const SRC = resolve(import.meta.dirname, "../src");
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter(
    (f) => f.endsWith(".ts")
  );

  it("finds the source files", () => {
    expect(files.length).toBeGreaterThan(5);
  });

  it.each([
    ["eval(", /\beval\s*\(/],
    ["new Function", /\bnew\s+Function\b/],
    ["Function(", /\bFunction\s*\(/],
    ["dynamic import(", /\bimport\s*\(/],
    ["require(", /\brequire\s*\(/],
  ])("src/ never uses %s", (_name, pattern) => {
    for (const f of files) {
      const text = readFileSync(join(SRC, f), "utf8");
      expect(text, `${f} matches ${pattern}`).not.toMatch(pattern);
    }
  });
});

describe("@react-email packages (087 review 8)", () => {
  const PKG = resolve(import.meta.dirname, "..");
  const readJson = (path: string) =>
    JSON.parse(readFileSync(path, "utf8")) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
  const engine = readJson(join(PKG, "package.json"));
  // The barrel's exports map only ".", so read its package.json from disk.
  const barrel = readJson(
    join(PKG, "node_modules/@react-email/components/package.json")
  );
  // render follows the workspace catalog, not the barrel.
  const pinned = Object.entries(engine.dependencies).filter(
    ([name]) =>
      name.startsWith("@react-email/") && name !== "@react-email/render"
  );

  it("pins each allowlisted component, plus what Tailwind imports", () => {
    expect(
      pinned.map(([name]) => name.slice("@react-email/".length)).sort()
    ).toEqual(
      [
        "body",
        "button",
        "code-block",
        "code-inline",
        "column",
        "container",
        "head",
        "heading",
        "hr",
        "html",
        "img",
        "link",
        "preview",
        "row",
        "section",
        "tailwind",
        "text",
      ].sort()
    );
  });

  it.each(pinned)("pins %s at the barrel's version", (name, version) => {
    expect(version).toBe(barrel.dependencies[name]);
  });

  it("keeps the barrel a devDependency", () => {
    expect(engine.dependencies["@react-email/components"]).toBeUndefined();
    expect(engine.devDependencies["@react-email/components"]).toBeDefined();
  });

  const SRC = resolve(PKG, "src");
  const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts"))
    .map((f) => [f, readFileSync(join(SRC, f), "utf8")] as const);
  // Import and re-export statements, static or type-only; apply.ts writes the
  // barrel's name into template source, which is not an import of src/.
  const FROM =
    /^\s*(?:import|export)\b[^;]*?\bfrom\s+["'](@react-email\/[^"']+)["']/gm;

  it("finds src/'s @react-email imports", () => {
    const found = sources.flatMap(([, text]) =>
      [...text.matchAll(FROM)].map((m) => m[1])
    );
    expect(found).toContain("@react-email/tailwind");
  });

  it("src/ imports only pinned packages, never the barrel", () => {
    const allowed = new Set([
      ...pinned.map(([name]) => name),
      "@react-email/render",
    ]);
    for (const [f, text] of sources) {
      for (const m of text.matchAll(FROM)) {
        expect(m[1], `${f} imports ${m[1]}`).not.toBe(
          "@react-email/components"
        );
        expect(allowed.has(m[1] as string), `${f} imports ${m[1]}`).toBe(true);
      }
    }
  });
});
