/**
 * @vitest-environment node
 */

// What the alignment control shows and writes, over real templates.
import type { ModuleSet } from "@wraps/template-engine";
import { describe, expect, it } from "vitest";
import { alignEdit, alignHint, alignRead } from "../alignment";
import { type CanvasNode, type CanvasTree, pathOf } from "../canvas-api";
import { applyTo, byTag, canvasTree, template } from "./engine-tree";

const SRC = 'alt="" src="https://a.test/i.png" width="100"';
const BUTTON = '<Button href="https://a.test">Go</Button>';

/** The read of the first `tag` in this template. */
function read(jsx: string, tag: string, tailwind = true) {
  const tree = canvasTree(template(jsx, tailwind));
  return alignRead(tree, byTag(tree, tag));
}

const img = (attrs: string) => `<Img ${SRC} ${attrs} />`;
const margins = (left: string, right: string) =>
  img(`style={{ marginLeft: "${left}", marginRight: "${right}" }}`);

describe("alignRead", () => {
  it.each([
    ["a text-center class", '<Text className="text-center">a</Text>', "center"],
    [
      "an inline textAlign",
      '<Text style={{ textAlign: "right" }}>a</Text>',
      "right",
    ],
    ["justify", '<Text style={{ textAlign: "justify" }}>a</Text>', ""],
    ["nothing", "<Text>a</Text>", ""],
  ])("a Text with %s", (_name, jsx, pressed) => {
    expect(read(jsx, "Text")).toEqual({ pressed, disabled: false });
  });

  it("a Column reads its align prop", () => {
    expect(
      read('<Row><Column align="center">a</Column></Row>', "Column")
    ).toEqual({ pressed: "center", disabled: false });
    expect(read("<Row><Column>a</Column></Row>", "Column")).toEqual({
      pressed: "",
      disabled: false,
    });
  });

  it.each([
    ["auto and auto", margins("auto", "auto"), "center"],
    ["0 and auto", margins("0", "auto"), "left"],
    ["auto and 0px", margins("auto", "0px"), "right"],
    ["ml-[auto] mr-[auto]", img('className="ml-[auto] mr-[auto]"'), "center"],
    ["ml-auto mr-auto", img('className="ml-auto mr-auto"'), "center"],
    ["ml-0 mr-auto", img('className="ml-0 mr-auto"'), "left"],
    ["mx-auto", img('className="mx-auto"'), ""],
    ["auto and 10px", margins("auto", "10px"), ""],
    ["nothing", img(""), ""],
  ])("an Img with %s", (_name, jsx, pressed) => {
    expect(read(jsx, "Img")).toEqual({ pressed, disabled: false });
  });

  it.each([
    ["a text-center class", 'className="text-center"', "center"],
    ["an inline textAlign", 'style={{ textAlign: "left" }}', "left"],
  ])("a Button reads its parent: %s", (_name, attrs, pressed) => {
    expect(read(`<Section ${attrs}>${BUTTON}</Section>`, "Button")).toEqual({
      pressed,
      disabled: false,
    });
  });

  it.each([
    [
      "a Button whose parent's style is code",
      "Button",
      `<Section style={s}>${BUTTON}</Section>`,
    ],
    ["a Text whose style is code", "Text", "<Text style={s}>a</Text>"],
    ["an Img whose style is code", "Img", img("style={s}")],
    [
      "a Column whose align is code",
      "Column",
      '<Row><Column align={x ? "left" : "right"}>a</Column></Row>',
    ],
  ])("%s is disabled and says it is set in code", (_name, tag, jsx) => {
    const tree = canvasTree(template(jsx));
    expect(alignRead(tree, byTag(tree, tag)).disabled).toBe(true);
    expect(alignHint(tree, byTag(tree, tag))).toBe("Set in code");
  });

  it.each([
    ["a fragment", template(`<>${BUTTON}</>`)],
    ["Tailwind", template(`<Tailwind>${BUTTON}</Tailwind>`)],
    [
      "a library component",
      template(
        `<Shell>${BUTTON}</Shell>`,
        true,
        "function Shell({ children }) { return <Section>{children}</Section>; }\n"
      ),
    ],
  ])("a Button in %s can't be aligned there", (_name, ms) => {
    const tree = canvasTree(ms);
    const button = byTag(tree, "Button");
    expect(alignRead(tree, button)).toEqual({ pressed: "", disabled: true });
    expect(alignHint(tree, button)).toBe(
      "This button's container can't be aligned here."
    );
    expect(alignEdit("center")(button, tree)).toBeNull();
  });
});

describe("alignHint", () => {
  it.each([
    ["column", `<Row><Column>${BUTTON}</Column></Row>`],
    ["section", `<Section>${BUTTON}</Section>`],
    ["container", BUTTON],
  ])("says a Button aligns everything in its %s", (parent, jsx) => {
    const tree = canvasTree(template(jsx));
    expect(alignHint(tree, byTag(tree, "Button"))).toBe(
      `Aligns everything in this ${parent}.`
    );
  });

  it("says nothing for a Text", () => {
    const tree = canvasTree(template("<Text>a</Text>"));
    expect(alignHint(tree, byTag(tree, "Text"))).toBeNull();
  });
});

const at = (tree: CanvasTree, node: CanvasNode) =>
  tree.nodes.find((n) => pathOf(n.id) === pathOf(node.id)) as CanvasNode;

/** Press `value` on the first `tag`, then the read of the same block. */
function press(ms: ModuleSet, tag: string, value: "left" | "center" | "right") {
  const tree = canvasTree(ms);
  const node = byTag(tree, tag);
  const edit = alignEdit(value)(node, tree);
  if (!edit) {
    throw new Error("no edit");
  }
  const next = canvasTree(applyTo(ms, edit.ops).moduleSet);
  return alignRead(next, at(next, node));
}

describe.each([true, false])("read after write (Tailwind: %s)", (tailwind) => {
  it.each([
    ["Text", "Text", '<Text className="text-left">a</Text>'],
    ["Heading", "Heading", "<Heading>a</Heading>"],
    ["Link", "Link", '<Link href="https://a.test">a</Link>'],
    ["Column", "Column", "<Row><Column>a</Column></Row>"],
    ["Img", "Img", img("")],
    ["Img in a Column", "Img", `<Row><Column>${img("")}</Column></Row>`],
    ["Img with mx-auto", "Img", img('className="mx-auto"')],
    ["Button", "Button", BUTTON],
    ["Section", "Section", "<Section>a</Section>"],
    ["Row", "Row", "<Row><Column>a</Column></Row>"],
    ["Container", "Container", "<Text>a</Text>"],
  ])("%s shows what was pressed", (_name, tag, jsx) => {
    const ms = template(jsx, tailwind);
    for (const value of ["left", "center", "right"] as const) {
      expect(press(ms, tag, value)).toEqual({
        pressed: value,
        disabled: false,
      });
    }
  });
});
