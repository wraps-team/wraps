// The writes the dashboard's alignment control sends, through to the HTML.
import { describe, expect, it } from "vitest";
import {
  apply,
  bundleHash,
  type ElementNode,
  type ModuleSet,
  parse,
  render,
} from "../src/index";

const ENTRY = "templates/t.tsx";

const HEAD = `import { Body, Button, Column, Container, Head, Html, Img, Row, Section, Tailwind } from "@react-email/components";
export default function T() {
`;

/** A one-file template whose body is `jsx`, with or without <Tailwind>. */
function tpl(jsx: string, tailwind = true): ModuleSet {
  const inner = `<Body><Container>\n${jsx}\n</Container></Body>`;
  const body = tailwind
    ? `<Tailwind><Head />${inner}</Tailwind>`
    : `<Head />${inner}`;
  return {
    entry: ENTRY,
    files: {
      [ENTRY]: `${HEAD}  return (\n<Html>${body}</Html>\n  );\n}\n`,
    },
  };
}

const find = (ms: ModuleSet, tag: string): ElementNode => {
  const hit = [...parse(ms).nodes.values()].find(
    (n): n is ElementNode => n.kind === "element" && n.tag === tag
  );
  if (!hit) {
    throw new Error(`no <${tag}>`);
  }
  return hit;
};

const src = (ms: ModuleSet) => ms.files[ENTRY] as string;

/** Apply, require a clean render, require the one inverse to restore exact bytes. */
async function roundTrip(ms: ModuleSet, ops: unknown[]) {
  const result = apply(ms, ops, { bundleHash: bundleHash(ms) });
  const rendered = await render(result.moduleSet);
  if (rendered.issues.length > 0) {
    throw new Error(`renders with issues: ${JSON.stringify(rendered.issues)}`);
  }
  const back = apply(result.moduleSet, result.inverse, {
    bundleHash: bundleHash(result.moduleSet),
    allowInternal: true,
  });
  if (JSON.stringify(back.moduleSet.files) !== JSON.stringify(ms.files)) {
    throw new Error("the inverse did not restore the input");
  }
  return { source: src(result.moduleSet), html: rendered.html as string };
}

const margin = (ms: ModuleSet, side: "Left" | "Right", value: string) => ({
  op: "setStyle",
  id: find(ms, "Img").id,
  key: `margin${side}`,
  value,
});

/** The `style` attribute of the rendered `<img>`. */
const imgStyle = (html: string) =>
  /<img[^>]*?style="([^"]*)"/.exec(html)?.[1] ?? "";

const IMG = '<Img alt="" src="https://a.test/i.png" width="100" />';

describe("the alignment writes", () => {
  it("align on a Column reaches its cell", async () => {
    const ms = tpl("<Row><Column>a</Column></Row>");
    const { source, html } = await roundTrip(ms, [
      {
        op: "setProp",
        id: find(ms, "Column").id,
        name: "align",
        value: "center",
      },
    ]);
    expect(source).toContain('<Column align="center">');
    expect(html).toContain('<td align="center"');
  });

  it("auto margins centre an image in a Tailwind template", async () => {
    const ms = tpl(IMG);
    const { html } = await roundTrip(ms, [
      margin(ms, "Left", "auto"),
      margin(ms, "Right", "auto"),
    ]);
    expect(imgStyle(html)).toContain("margin-left:auto");
    expect(imgStyle(html)).toContain("margin-right:auto");
  });

  it("an inline left margin wins over mx-auto", async () => {
    const ms = tpl(
      '<Img alt="" className="mx-auto" src="https://a.test/i.png" />'
    );
    const { html } = await roundTrip(ms, [margin(ms, "Left", "0")]);
    expect(imgStyle(html)).toContain("margin-left:0");
    expect(imgStyle(html)).toContain("margin-right:auto");
  });

  it("textAlign on a Section aligns the table around its Button", async () => {
    const ms = tpl(
      '<Section><Button href="https://a.test">Go</Button></Section>'
    );
    const { source, html } = await roundTrip(ms, [
      {
        op: "setStyle",
        id: find(ms, "Section").id,
        key: "textAlign",
        value: "center",
      },
    ]);
    expect(source).toContain('<Section style={{ textAlign: "center" }}>');
    expect(html).toMatch(/<table[^>]*text-align:center/);
  });

  it("an image's margins and its Column's align go in one apply, undone by one", async () => {
    const ms = tpl(`<Row><Column>${IMG}</Column></Row>`);
    const { source, html } = await roundTrip(ms, [
      margin(ms, "Left", "auto"),
      margin(ms, "Right", "auto"),
      {
        op: "setProp",
        id: find(ms, "Column").id,
        name: "align",
        value: "center",
      },
    ]);
    expect(source).toContain('marginLeft: "auto"');
    expect(source).toContain('marginRight: "auto"');
    expect(source).toContain('<Column align="center">');
    expect(html).toContain('<td align="center"');
  });
});
