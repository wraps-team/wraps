// The edits of the selected block that the inspector, toolbar and grips make.

import type { CanvasNode, CanvasTree } from "./canvas-api";
import { nodeById, placementOf } from "./insert-items";
import { pinned } from "./outline-model";
import type { CanvasEdit, EditBuilder } from "./use-canvas-editor";

/** An edit of one block, built against the block and its tree. */
type BlockEdit = (node: CanvasNode, tree: CanvasTree) => CanvasEdit | null;

export const SIDES = ["Top", "Right", "Bottom", "Left"] as const;

/** One style write on a block. */
export const styleOp = (id: string, key: string, value: string) => ({
  op: "setStyle",
  id,
  key,
  value,
});

/** `edit` of the block selected when it was made, built when the queue reaches it. */
export function selectedEdit(edit: BlockEdit): EditBuilder {
  return ({ targetId, tree }) => {
    const node = nodeById(tree, targetId);
    return node ? edit(node, tree) : null;
  };
}

/** Whether the block has a sibling on that side to swap with. */
export function canMove(
  tree: CanvasTree,
  node: CanvasNode,
  delta: -1 | 1
): boolean {
  const at = placementOf(tree, node.id);
  if (!at) {
    return false;
  }
  const index = at.index + delta;
  return index >= 0 && index < at.parent.childIds.length;
}

/**
 * Whether a copy can go after the block. Not after a direct child of a `<Row>`:
 * it would change the Row's widths, which the column control owns.
 */
export function canDuplicate(tree: CanvasTree, node: CanvasNode): boolean {
  const at = placementOf(tree, node.id);
  return !!at && at.parent.tag !== "Row" && !pinned(tree, node.id);
}

/** Moves the block past one sibling; the selection goes with it. */
export function moveEdit(delta: -1 | 1): BlockEdit {
  return (node, tree) => {
    const at = placementOf(tree, node.id);
    if (!(at && canMove(tree, node, delta))) {
      return null;
    }
    const index = at.index + delta;
    return {
      ops: [{ op: "move", id: node.id, parentId: at.parent.id, index }],
      select: { kind: "path", path: `${at.parentPath}.${index}` },
    };
  };
}

export function removeEdit(): BlockEdit {
  return (node) => ({
    ops: [{ op: "remove", id: node.id }],
    select: { kind: "clear" },
  });
}

/** Puts a copy of the block after it, and selects the copy. */
export function duplicateEdit(): BlockEdit {
  return (node, tree) => {
    const at = placementOf(tree, node.id);
    if (!(at && canDuplicate(tree, node))) {
      return null;
    }
    const index = at.index + 1;
    return {
      ops: [
        {
          op: "insert",
          parentId: at.parent.id,
          index,
          node: { cloneOf: node.id },
        },
      ],
      select: { kind: "path", path: `${at.parentPath}.${index}` },
    };
  };
}
