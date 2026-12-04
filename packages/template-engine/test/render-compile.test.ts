import { describe, expect, it } from "vitest";
import { compile, type ModuleSet, parse, render } from "../src/index";
import { LIMITS } from "../src/values";
import { FIXTURES, loadFiles } from "./helpers";

const small: ModuleSet = {
  entry: "templates/sample.tsx",
  files: loadFiles(`${FIXTURES}/small`),
};

function solo(source: string): ModuleSet {
  return {
    entry: "templates/solo.tsx",
    files: { "templates/solo.tsx": source },
  };
}

describe("render", () => {
  it("renders placeholders for props by default", async () => {
    const out = await render(small);
    expect(out.issues).toEqual([]);
    expect(out.html).toContain("{{firstName}}");
    expect(out.variables).toContain("firstName");
  });

  it("renders provided props instead of placeholders", async () => {
    const ms = solo(
      `import { Html, Text } from "@react-email/components";\nexport default function T({ firstName }: { firstName: string }) { return <Html><Text>Hi {firstName}</Text></Html>; }\n`
    );
    expect((await render(ms)).html).toContain("{{firstName}}");
    const out = await render(ms, { props: { firstName: "Ada" } });
    expect(out.issues).toEqual([]);
    expect(out.html).toContain("Ada");
    expect(out.html).not.toContain("{{firstName}}");
  });

  it("reports a syntax error as an issue instead of throwing", async () => {
    const out = await render(
      solo("export default function T() { return <Html>; }\n")
    );
    expect(out.html).toBe("");
    expect(out.issues).toHaveLength(1);
    expect(out.issues[0]?.at).toBe("module");
  });

  it("reports a missing default export as an issue", async () => {
    const out = await render(solo("export const subject = 'x';\n"));
    expect(out.issues.length).toBeGreaterThan(0);
  });
});

describe("compile", () => {
  const meta = `import { Html, Text } from "@react-email/components";
export const subject = "Hi {{firstName|there}}";
export const previewText = "Preview";
export const emailType = "transactional";
export const testData = { firstName: "Ada", nested: { n: 1 } };
export default function T({ firstName }: { firstName: string }) {
  return <Html><Text>Hello {firstName}</Text></Html>;
}
`;

  it("reads the module exports and transforms variables for SES", async () => {
    const out = await compile(solo(meta));
    expect(out.issues).toEqual([]);
    expect(out.codeOnly).toBe(false);
    // The CLI's transformVariablesForSes turns a `|fallback` into an #if block.
    expect(out.subject).toBe(
      "Hi {{#if firstName}}{{firstName}}{{else}}there{{/if}}"
    );
    expect(out.previewText).toBe("Preview");
    expect(out.emailType).toBe("transactional");
    expect(out.testData).toEqual({ firstName: "Ada", nested: { n: 1 } });
    expect(out.variables.map((v) => v.name)).toContain("firstName");
    expect(out.compiledHtml).toContain("{{firstName}}");
  });

  it("defaults subject to the slug and emailType to marketing", async () => {
    const out = await compile(
      solo(
        `import { Html } from "@react-email/components";\nexport default function T() { return <Html>x</Html>; }\n`
      )
    );
    expect(out.subject).toBe("solo");
    expect(out.emailType).toBe("marketing");
    expect(out.previewText).toBeUndefined();
    expect(out.testData).toEqual({});
  });

  it("reports testData that is not a JSON object", async () => {
    const out = await compile(
      solo(
        meta.replace(
          /export const testData = .*;/,
          "export const testData = [1, 2];"
        )
      )
    );
    expect(out.issues.map((i) => i.at)).toContain("export testData");
    expect(out.testData).toEqual({});
  });

  it("flags a template importing outside the allowlist as codeOnly with partial output", async () => {
    const ms = solo(`import { Html, Text } from "@react-email/components";
import { format } from "date-fns";
export default function T() { return <Html><Text>kept</Text><Text>{format(new Date(), "yyyy")}</Text></Html>; }
`);
    const out = await compile(ms);
    expect(out.codeOnly).toBe(true);
    expect(parse(ms).codeOnlyReasons.join(" ")).toContain("date-fns");
    expect(out.compiledHtml).toContain("kept");
  });

  it("returns an issue, not a throw, for a syntax error", async () => {
    const out = await compile(solo("export default ("));
    expect(out.issues).toHaveLength(1);
    expect(out.compiledHtml).toBe("");
  });
});

describe("parse cost", () => {
  it("handles a long run of spaces inside JSX text in linear time", async () => {
    const spaces = " ".repeat(300_000);
    const ms = solo(
      `import { Html, Text } from "@react-email/components";\nexport default function T() { return <Html><Text>\n  a${spaces}b\n  c\n</Text></Html>; }\n`
    );
    const started = Date.now();
    const doc = parse(ms);
    const out = await render(ms);
    expect(doc.issues).toEqual([]);
    expect(out.html).toContain("c");
    // Quadratic backtracking on 300k spaces takes minutes; linear takes
    // milliseconds. 20 s leaves room for a loaded CI runner (087 review 4).
    expect(Date.now() - started).toBeLessThan(20_000);
  });
});

describe("source size and never throwing (087 review 2)", () => {
  const big = () =>
    solo(
      `import { Html, Text } from "@react-email/components";\n// ${"x".repeat(LIMITS.sourceBytes)}\nexport default function T() { return <Html><Text>hi</Text></Html>; }\n`
    );

  it("checks the source size before parsing, in parse, render and compile", async () => {
    expect(() => parse(big())).toThrow(/limit is/);
    const r = await render(big());
    expect(r.issues[0]?.message).toMatch(/limit is/);
    const c = await compile(big());
    expect(c.issues[0]?.message).toMatch(/limit is/);
    expect(c.compiledHtml).toBe("");
  });

  it("compile never throws, even for a module set with no entry", async () => {
    const c = await compile({ entry: "templates/missing.tsx", files: {} });
    expect(c.issues.length).toBeGreaterThan(0);
    expect(c.compiledHtml).toBe("");
  });
});
