import { describe, expect, it } from "vitest";
import { canDuplicate, canMove, selectedEdit } from "../block-edits";
import type { CanvasNode, CanvasTree } from "../canvas-api";
import { byTag, canvasTree, template } from "./engine-tree";

const tree = canvasTree(
  template(
    `<Text>first</Text>
<Section><Text>only</Text></Section>
<Row>
<Column><Text>cell</Text></Column>
<Card />
</Row>
{x ? <Text>sometimes</Text> : null}
<Text>last</Text>`,
    true,
    "function Card() {\n  return <Text>card</Text>;\n}\n"
  )
);

const textSaying = (value: string): CanvasNode => {
  const text = tree.nodes.find((n) => n.kind === "text" && n.value === value);
  const block = tree.nodes.find((n) => n.childIds.includes(text?.id ?? ""));
  if (!block) {
    throw new Error(`no block saying ${value}`);
  }
  return block;
};
const found = (node: CanvasNode | undefined): CanvasNode => {
  if (!node) {
    throw new Error("no such node");
  }
  return node;
};
const library = found(tree.nodes.find((n) => n.kind === "libraryComponent"));
const code = found(tree.nodes.find((n) => n.kind === "code"));
const root = found(tree.nodes.find((n) => n.id === tree.rootId));

/** What can be done with a block: move up, move down, duplicate. */
const can = (node: CanvasNode, t: CanvasTree = tree) => [
  canMove(t, node, -1),
  canMove(t, node, 1),
  canDuplicate(t, node),
];

describe("what can be done with a block", () => {
  it.each([
    ["the first child", textSaying("first"), [false, true, true]],
    ["the last child", textSaying("last"), [true, false, true]],
    ["an only child", textSaying("only"), [false, false, true]],
    ["the root", root, [false, false, false]],
    ["a Column", byTag(tree, "Column"), [false, true, false]],
    ["a library component in a Row", library, [true, false, false]],
    ["a code block", code, [true, true, false]],
  ])("%s", (_name, node, expected) => {
    expect(can(node)).toEqual(expected);
  });

  it("copies neither the Body nor the Tailwind wrapper", () => {
    expect(canDuplicate(tree, byTag(tree, "Body"))).toBe(false);
    expect(canDuplicate(tree, byTag(tree, "Tailwind"))).toBe(false);
  });

  it("builds no edit once the block it was made for is gone", () => {
    const build = selectedEdit(() => ({ ops: [] }));
    expect(build({ targetId: null, tree })).toBeNull();
    expect(build({ targetId: "9.9#gone", tree })).toBeNull();
    expect(build({ targetId: root.id, tree })).toEqual({ ops: [] });
  });
});
