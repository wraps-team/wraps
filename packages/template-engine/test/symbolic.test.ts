// Symbolic mode (`compile(moduleSet, { symbolic: true })`): every prop read
// is a variable the engine emits itself, so a conditional on a prop compiles
// to a handlebars block instead of keeping one branch.
import { describe, expect, it } from "vitest";
import {
  type CompileOptions,
  compile,
  type ModuleSet,
  render,
} from "../src/index";
import { guardIntrinsics } from "./intrinsics";

guardIntrinsics();

/** An entry whose component takes `props` and returns `<Html>{body}</Html>`. */
function entry(
  body: string,
  {
    props = "{ x, y }: { x: string; y: string }",
    preamble = "",
    top = "",
  }: { props?: string; preamble?: string; top?: string } = {}
): ModuleSet {
  return {
    entry: "templates/t.tsx",
    files: {
      "templates/t.tsx": `import { Button, Heading, Html, Img, Link, Preview, Section, Text } from "@react-email/components";
${top}
export default function T(${props}) {
  ${preamble}
  return <Html>${body}</Html>;
}
`,
    },
  };
}

describe("the symbolic option", () => {
  const ms = entry("<Text>Hi {x}</Text>");

  it("is off by default", async () => {
    const options: CompileOptions = {};
    const base = await compile(ms);
    expect(base.compiledHtml).toContain("{{x}}");
    expect(await compile(ms, options)).toEqual(base);
    expect(await compile(ms, { symbolic: false })).toEqual(base);
  });

  it("is ignored by render, with and without test data", async () => {
    const conditional = entry("<Text>{x ? 'set' : 'unset'}</Text>");
    const options = { symbolic: true } as object;
    expect(await render(conditional, options)).toEqual(
      await render(conditional)
    );
    const out = await render(conditional, { ...options, props: { x: "" } });
    expect(out.issues).toEqual([]);
    expect(out.html).toContain("unset");
    expect(out.html).not.toContain("{{");
  });
});
