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

const symbolic = (ms: ModuleSet) => compile(ms, { symbolic: true });

/** The compiled HTML between `<html …>` and `</html>`, with no issues. */
async function emitted(ms: ModuleSet): Promise<string> {
  const out = await symbolic(ms);
  expect(out.issues).toEqual([]);
  return out.compiledHtml
    .replace(/^.*?<html[^>]*>/s, "")
    .replace("</html>", "");
}

describe("a variable on its own", () => {
  // Default mode already writes the placeholder at these sites, so the two
  // modes agree byte for byte.
  it.each([
    ["a child", "<Text>Hi {x}, {y}.</Text>"],
    ["an attribute", "<Img alt={x} src={y} />"],
    ["a URL attribute", "<Link href={x}>go</Link>"],
    ["a style value", "<p style={{ color: x, margin: 0 }}>a</p>"],
    ["a style value of a component", "<Text style={{ color: x }}>a</Text>"],
    ["a template literal", "<Text title={`Hi ${x}`}>{`${x}-${y}`}</Text>"],
    ["string concatenation", '<Text>{"Hi " + x + "!"}</Text>'],
    ["an array of children", "<Text>{[x, ' ', y]}</Text>"],
    ["a joined array", '<Text>{[x, y].join(" ")}</Text>'],
    ["String()", "<Text>{String(x)}</Text>"],
  ])("compiles as in default mode: %s", async (_name, body) => {
    const ms = entry(body);
    const base = await compile(ms);
    expect(base.issues).toEqual([]);
    expect(await symbolic(ms)).toEqual(base);
  });

  it("reaches a library component as a value it can place", async () => {
    const ms = entry("<Card title={x}>{y}</Card>", {
      top: `function Card({ title, children }: { title: string; children: string }) {
  return <Section><Heading as="h2">{title}</Heading><Text>{children}</Text></Section>;
}`,
    });
    const base = await compile(ms);
    expect(base.issues).toEqual([]);
    expect(await symbolic(ms)).toEqual(base);
  });

  it("never takes a destructuring default, as in default mode", async () => {
    const ms = entry("<Text>Hi {name}</Text>", {
      props: '{ name = "there" }: { name?: string }',
    });
    expect(await emitted(ms)).toContain("Hi <!-- -->{{name}}");
    expect(await symbolic(ms)).toEqual(await compile(ms));
  });

  it("leaves the shared style record it came from alone", async () => {
    const ms = entry("<p style={base(x)}>a</p><p style={base(x)}>b</p>", {
      top: "const cache = { margin: 0 };\nconst base = (c: string) => ({ ...cache, color: c });",
    });
    expect(await symbolic(ms)).toEqual(await compile(ms));
  });
});

describe("a dotted read", () => {
  const contact = {
    props: "{ contact }: { contact: { firstName: string } }",
  };

  it.each([
    ["a member", "<Text>{contact.firstName}</Text>", ""],
    ["an optional member", "<Text>{contact?.firstName}</Text>", ""],
    [
      "a destructured member",
      "<Text>{f}</Text>",
      "const { firstName: f } = contact;",
    ],
    [
      "a destructured member with a default",
      "<Text>{firstName}</Text>",
      'const { firstName = "x" } = contact;',
    ],
  ])("emits the dotted name: %s", async (_name, body, preamble) => {
    const out = await symbolic(entry(body, { ...contact, preamble }));
    expect(out.issues).toEqual([]);
    // The SES transform flattens a dotted name into its data key.
    expect(out.compiledHtml).toContain("{{contactFirstName}}");
  });
});
