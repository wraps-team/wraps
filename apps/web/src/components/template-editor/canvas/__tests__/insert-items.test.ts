/**
 * @vitest-environment node
 */

import type { ModuleSet } from "@wraps/template-engine";
import { readStyle } from "@wraps/template-engine/style-read";
import { describe, expect, it } from "vitest";
import { type CanvasNode, pathOf } from "../canvas-api";
import { INSERT_ITEMS, insertBelowEdit } from "../insert-items";
import { applyTo, byTag, canvasTree, template } from "./engine-tree";

const TEMPLATE = template(
  `<Text>first</Text>
<Row>
<Column><Text>left</Text></Column>
<Column><Text>right</Text></Column>
</Row>
<Text>last</Text>`
);

/** Insert a palette Text from `selected`, and the node the edit selects in the new tree. */
function insert(ms: ModuleSet, selected: CanvasNode) {
  const tree = canvasTree(ms);
  const edit = insertBelowEdit({ palette: "Text" })({
    targetId: selected.id,
    tree,
  });
  if (!edit) {
    throw new Error("no edit");
  }
  const result = applyTo(ms, edit.ops);
  const next = canvasTree(result.moduleSet);
  const select = edit.select;
  const landed =
    select?.kind === "path"
      ? next.nodes.find((n) => pathOf(n.id) === select.path)
      : undefined;
  return { ms: result.moduleSet, tree: next, landed };
}

const childrenOf = (tree: ReturnType<typeof canvasTree>, node: CanvasNode) =>
  node.childIds.map((id) => tree.nodes.find((n) => n.id === id));

describe("insertBelowEdit", () => {
  it("lists the six blocks and the column counts", () => {
    expect(INSERT_ITEMS.map((i) => i.label)).toEqual([
      "Text",
      "Heading",
      "Button",
      "Image",
      "Divider",
      "Section",
      "2 columns",
      "3 columns",
      "4 columns",
    ]);
    expect(new Set(INSERT_ITEMS.map((i) => i.value)).size).toBe(9);
    expect(INSERT_ITEMS.at(-1)?.node).toEqual({ palette: "Columns", count: 4 });
  });

  it("inserts right after the selected block and selects it", () => {
    const { tree, landed } = insert(
      TEMPLATE,
      byTag(canvasTree(TEMPLATE), "Text", 0)
    );
    const siblings = childrenOf(tree, byTag(tree, "Container"));
    expect(siblings.map((n) => n?.tag)).toEqual([
      "Text",
      "Text",
      "Row",
      "Text",
    ]);
    expect(landed?.id).toBe(siblings[1]?.id);
  });

  it("inserts inside a selected Column, last, and the Row still takes setColumns", () => {
    const { ms, tree, landed } = insert(
      TEMPLATE,
      byTag(canvasTree(TEMPLATE), "Column", 0)
    );
    const column = byTag(tree, "Column", 0);
    expect(column.childIds).toHaveLength(2);
    expect(landed?.id).toBe(column.childIds[1]);
    expect(landed?.tag).toBe("Text");
    const columns = applyTo(ms, [
      { op: "setColumns", id: byTag(tree, "Row").id, widths: [60, 40] },
    ]);
    const resized = canvasTree(columns.moduleSet);
    expect(
      [0, 1].map((nth) =>
        readStyle(byTag(resized, "Column", nth).props ?? [], "width")
      )
    ).toMatchObject([{ value: "60%" }, { value: "40%" }]);
  });

  it("inserts inside a selected Body, last", () => {
    const { tree, landed } = insert(
      TEMPLATE,
      byTag(canvasTree(TEMPLATE), "Body")
    );
    const body = byTag(tree, "Body");
    expect(childrenOf(tree, body).map((n) => n?.tag)).toEqual([
      "Container",
      "Text",
    ]);
    expect(landed?.id).toBe(body.childIds.at(-1));
  });
});
