"use client";

import {
  Outline,
  OutlineItem,
  type OutlineMove,
  type OutlineRow,
} from "@wraps/ui/components/ui/outline";
import { cn } from "@wraps/ui/lib/utils";
import { useId, useMemo } from "react";
import { type CanvasTree, pathOf } from "./canvas-api";
import { moveOp, outlineRows, pinned } from "./outline-model";
import type { EditBuilder, EditOptions } from "./use-canvas-editor";

type CanvasOutlineProps = {
  tree: CanvasTree;
  /** Counts the times blocks have moved: a path names one block only within a count. */
  layoutRev: number;
  selectedId: string | null;
  /** Edits are refused now, so a move is too. */
  locked: boolean;
  /** `tree` may no longer be the template: nothing in it is selected or moved. */
  stale: boolean;
  onSelect: (id: string) => void;
  edit: (build: EditBuilder, options?: EditOptions) => Promise<boolean>;
};

/**
 * The template's blocks as a tree: a click or the arrows select one, and a
 * drag or Space and the arrows move it.
 */
export function CanvasOutline({
  tree,
  layoutRev,
  selectedId,
  locked,
  stale,
  onSelect,
  edit,
}: CanvasOutlineProps) {
  const blocks = useMemo(() => outlineRows(tree), [tree]);
  const hintId = useId();
  // A row's key is its block's path, not its id, which an edit of the block
  // changes: a drag or a move still out lasts through such an edit.
  const keyOf = (id: string) => `${layoutRev}/${pathOf(id)}`;
  const byKey = new Map(blocks.map((block) => [keyOf(block.id), block]));
  // The rows are a new array only when the order or a depth changes, since a
  // new array replaces the order of a move still out.
  const order = blocks
    .map((block) => `${block.depth}:${keyOf(block.id)}`)
    .join(" ");
  const rows = useMemo<OutlineRow[]>(
    () =>
      order.split(" ").map((row) => {
        const [depth, key = ""] = row.split(":");
        return { key, depth: Number(depth) };
      }),
    [order]
  );
  const idOf = (key: string) => byKey.get(key)?.id;

  const move = (moved: OutlineMove) => {
    const id = idOf(moved.key);
    if (locked || stale || id === undefined) {
      return false;
    }
    const planned = moveOp(tree, {
      key: id,
      parent: moved.parent === null ? null : (idOf(moved.parent) ?? null),
      rows: moved.rows.map((row) => ({
        key: idOf(row.key) ?? row.key,
        depth: row.depth,
      })),
    });
    if (!planned) {
      return false;
    }
    onSelect(id);
    return edit(
      ({ targetId, tree: now }) => {
        // By path: an edit queued ahead of this one may have changed the id.
        const parent = now.nodes.find(
          (node) => pathOf(node.id) === planned.parentPath
        );
        return targetId !== null && parent
          ? {
              ops: [
                {
                  op: "move",
                  id: targetId,
                  parentId: parent.id,
                  index: planned.index,
                },
              ],
              select: { kind: "path", path: planned.newPath },
            }
          : null;
      },
      { structural: true }
    );
  };

  return (
    <div className={cn("h-full overflow-y-auto p-2", stale && "opacity-50")}>
      <span className="sr-only" id={hintId}>
        Press Space to pick up a block, arrow keys to move it, Space to drop it,
        Escape to cancel.
      </span>
      <Outline
        aria-describedby={hintId}
        aria-disabled={stale || undefined}
        aria-label="Outline"
        labels={Object.fromEntries(
          [...byKey].map(([key, block]) => [key, block.label])
        )}
        onMove={move}
        onValueChange={(key) => {
          const id = idOf(key);
          if (id !== undefined && !stale) {
            onSelect(id);
          }
        }}
        pinned={(key) => {
          const id = idOf(key);
          return id === undefined || pinned(tree, id);
        }}
        rows={rows}
        value={selectedId === null ? null : keyOf(selectedId)}
      >
        {(shown) =>
          shown.map(({ key, depth }) => {
            const block = byKey.get(key);
            return block ? (
              <OutlineItem depth={depth} key={key} value={key}>
                <span className="truncate">{block.label}</span>
              </OutlineItem>
            ) : null;
          })
        }
      </Outline>
    </div>
  );
}
