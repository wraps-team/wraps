// What the canvas can insert, and where a block sits in its parent.

import { type CanvasNode, type CanvasTree, pathOf } from "./canvas-api";
import type { EditBuilder } from "./use-canvas-editor";

type InsertNode = Record<string, unknown>;

export const INSERT_ITEMS: {
  value: string;
  label: string;
  node: InsertNode;
}[] = [
  { value: "text", label: "Text", node: { palette: "Text" } },
  { value: "heading", label: "Heading", node: { palette: "Heading" } },
  { value: "button", label: "Button", node: { palette: "Button" } },
  { value: "image", label: "Image", node: { palette: "Image" } },
  { value: "divider", label: "Divider", node: { palette: "Divider" } },
  { value: "section", label: "Section", node: { palette: "Section" } },
  ...[2, 3, 4].map((count) => ({
    value: `columns-${count}`,
    label: `${count} columns`,
    node: { palette: "Columns", count },
  })),
];

export function nodeById(tree: CanvasTree, id: string | null) {
  return id === null ? undefined : tree.nodes.find((n) => n.id === id);
}

type Placement = { parent: CanvasNode; index: number; parentPath: string };

export function placementOf(tree: CanvasTree, id: string): Placement | null {
  const parent = tree.nodes.find((n) => n.childIds.includes(id));
  if (!parent) {
    return null;
  }
  return {
    parent,
    index: parent.childIds.indexOf(id),
    parentPath: pathOf(parent.id),
  };
}

/**
 * A block that goes inside these, at the end, instead of below them: below a
 * `<Column>` it would be a non-Column in the `<Row>`, and below `<Body>` it
 * would be outside the body.
 */
const INSERT_INSIDE = new Set(["Column", "Body"]);

/** Inserts `node` below the selected block, or at the end of a `<Column>` or `<Body>`, and selects it. */
export function insertBelowEdit(node: InsertNode): EditBuilder {
  return ({ targetId, tree }) => {
    const selected = nodeById(tree, targetId);
    if (!selected) {
      return null;
    }
    if (selected.kind === "element" && INSERT_INSIDE.has(selected.tag ?? "")) {
      const index = selected.childIds.length;
      return {
        ops: [{ op: "insert", parentId: selected.id, index, node }],
        select: { kind: "path", path: `${pathOf(selected.id)}.${index}` },
      };
    }
    const p = placementOf(tree, selected.id);
    if (!p) {
      return null;
    }
    return {
      ops: [{ op: "insert", parentId: p.parent.id, index: p.index + 1, node }],
      select: { kind: "path", path: `${p.parentPath}.${p.index + 1}` },
    };
  };
}
