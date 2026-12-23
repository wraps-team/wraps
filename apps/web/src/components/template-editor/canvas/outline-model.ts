/**
 * The outline's view of the canvas tree: which nodes are rows, which can be
 * picked up and where they can land, and what `move` op a drop means.
 */

import { type CanvasNode, type CanvasTree, pathOf } from "./canvas-api";
import { nodeById, placementOf } from "./insert-items";

export type OutlineBlock = { id: string; depth: number; label: string };

/** Blocks shown without their children. */
const LEAVES = new Set([
  "Text",
  "Heading",
  "Button",
  "Link",
  "Img",
  "Hr",
  "p",
  "span",
  "a",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "img",
  "hr",
]);
/** Blocks that keep their child rows even when they also hold text. */
const LAYOUT = new Set(["Body", "Container", "Section", "Row", "Column"]);
/** Parts of the page's frame: never picked up. */
const FRAME = new Set(["Html", "Body", "Tailwind", "Preview"]);
/** React Email blocks that take any block but a Column. */
const HOLDS_BLOCKS = new Set(["Body", "Container", "Section", "Column"]);
const LABEL_TEXT = 40;

const isText = (n: CanvasNode) =>
  n.kind === "text" || n.kind === "handlebars" || n.kind === "ref";

/** Whether a row shows no child rows: a leaf block, or any other block holding text. */
function isLeaf(node: CanvasNode, children: CanvasNode[], isRoot: boolean) {
  const tag = node.tag ?? "";
  return (
    LEAVES.has(tag) ||
    (!(LAYOUT.has(tag) || isRoot) &&
      children.some(
        (c) =>
          c.kind === "handlebars" ||
          (c.kind === "text" && (c.value ?? "").trim() !== "")
      ))
  );
}

const codeReason = (tree: CanvasTree, node: CanvasNode): string | null => {
  const listed = tree.codeNodes.find((c) => c.id === node.id);
  return listed || node.kind === "code"
    ? (listed?.reason ?? node.reason ?? "")
    : null;
};

/** The React Email or HTML tag, or undefined for a library component. */
const tagOf = (node: CanvasNode | undefined) =>
  node?.kind === "element" ? node.tag : undefined;

/** The tree's blocks in reading order. `Head`, text and references aren't rows. */
export function outlineRows(tree: CanvasTree): OutlineBlock[] {
  const byId = new Map(tree.nodes.map((n) => [n.id, n]));
  const childrenOf = (node: CanvasNode) =>
    node.childIds.flatMap((id) => byId.get(id) ?? []);
  const textOf = (node: CanvasNode): string => {
    if (node.kind === "ref") {
      return `{${String(node.ref)}}`;
    }
    return isText(node)
      ? (node.value ?? "")
      : childrenOf(node).map(textOf).join("");
  };
  const rows: OutlineBlock[] = [];
  const walk = (node: CanvasNode, depth: number) => {
    if (isText(node) || tagOf(node) === "Head") {
      return;
    }
    const reason = codeReason(tree, node);
    if (reason !== null) {
      rows.push({ id: node.id, depth, label: `Code: ${reason}` });
      return;
    }
    const tag = node.tag || "Fragment";
    const children = childrenOf(node);
    const leaf = isLeaf(node, children, node.id === tree.rootId);
    const text = leaf
      ? textOf(node).replace(/\s+/g, " ").trim().slice(0, LABEL_TEXT)
      : "";
    rows.push({ id: node.id, depth, label: text ? `${tag} ${text}` : tag });
    if (!leaf) {
      for (const child of children) {
        walk(child, depth + 1);
      }
    }
  };
  const root = tree.rootId === null ? undefined : byId.get(tree.rootId);
  if (root) {
    walk(root, 0);
  }
  return rows;
}

/**
 * Whether a row can't be picked up: the root, the page's frame and code. It
 * says nothing about the row's children.
 */
export function pinned(tree: CanvasTree, id: string): boolean {
  const node = nodeById(tree, id);
  return (
    !node ||
    id === tree.rootId ||
    FRAME.has(tagOf(node) ?? "") ||
    codeReason(tree, node) !== null
  );
}

/**
 * Where a block may be dropped. The engine has no such rule, so this is the
 * panel's: any reorder under one parent; else a Column only into a Row, and
 * anything else into a block that holds blocks, or into a library component
 * that is the root (so a block taken out of it can go back).
 */
export function canDrop(
  tree: CanvasTree,
  movedId: string,
  newParentId: string,
  oldParentId: string
): boolean {
  if (newParentId === oldParentId) {
    return true;
  }
  const parent = nodeById(tree, newParentId);
  if (tagOf(nodeById(tree, movedId) ?? undefined) === "Column") {
    return tagOf(parent ?? undefined) === "Row";
  }
  return (
    HOLDS_BLOCKS.has(tagOf(parent ?? undefined) ?? "") ||
    (parent?.kind === "libraryComponent" && parent.id === tree.rootId)
  );
}

export type PlannedMove = {
  /** The new parent's path as the tree is now. */
  parentPath: string;
  /** The engine's index: among the parent's children with the moved one left out. */
  index: number;
  /** The moved block's path once it has moved. */
  newPath: string;
};

/**
 * The `move` a drop in the outline means, or null for one the panel refuses.
 * `rows` are the outline's rows as they read after the drop.
 */
export function moveOp(
  tree: CanvasTree,
  move: {
    key: string;
    parent: string | null;
    rows: { key: string; depth: number }[];
  }
): PlannedMove | null {
  const at = move.rows.findIndex((r) => r.key === move.key);
  const moved = move.rows[at];
  const from = placementOf(tree, move.key);
  const target = nodeById(tree, move.parent);
  if (
    !(
      moved &&
      from &&
      target &&
      canDrop(tree, move.key, target.id, from.parent.id)
    )
  ) {
    return null;
  }
  // The next row at its depth, before the list comes back out to a shallower one.
  const after = move.rows.slice(at + 1).find((r) => r.depth <= moved.depth);
  const sibling = after?.depth === moved.depth ? after.key : null;
  const others = target.childIds.filter((id) => id !== move.key);
  // Before that sibling, so text and code the outline doesn't show stay put.
  const index = sibling === null ? others.length : others.indexOf(sibling);
  if (index === -1) {
    return null;
  }
  const parentPath = pathOf(target.id);
  const segments = parentPath.split(".");
  const left = from.parentPath.split(".");
  const depth = left.length;
  // Taking the block out shifts the path of a later sibling it lands inside.
  if (
    segments.length > depth &&
    left.every((segment, i) => segment === segments[i]) &&
    from.index < Number(segments[depth])
  ) {
    segments[depth] = String(Number(segments[depth]) - 1);
  }
  return { parentPath, index, newPath: [...segments, index].join(".") };
}
