"use client";

// The grips on the edges between the selected Row's columns. Dragging one sets
// their widths. They are drawn in the dashboard, over the frame, so every write
// starts from a press here; the frame only says where the cells are. A
// pointer's gesture only: the inspector's width fields are the keyboard's way.

import { type PointerEvent, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { type CanvasTree, pathOf } from "./canvas-api";
import type { BlockRect } from "./canvas-frame";
import {
  type ColumnTravel,
  columnsEdit,
  dragEdge,
  draggableColumns,
  drawnLeftToRight,
  type PressedRow,
  startWidths,
} from "./column-drag";
import { Placed, PointerLabel, useArmed, useGripDrag } from "./grip-drag";
import { nodeById } from "./insert-items";
import type { EditBuilder, EditOptions } from "./use-canvas-editor";

/** A grip's hit area across the edge it sits on. */
const DEPTH = 8;
/** Cells shorter than this have no grip. */
const MIN_HEIGHT = 16;
const LINE = 2;

type Edge = {
  /** Between columns `index` and `index + 1`. */
  index: number;
  /** Where the line between the two cells is, and how far down it runs. */
  x: number;
  y: number;
  height: number;
};

type Drag = {
  edge: Edge;
  /** The selected block's path: the drag is for that block alone. */
  selected: string;
  pressed: PressedRow;
  /** The widths at the press, in percent of the cells' summed width. */
  start: number[];
  across: number;
  /** What a release now would do. */
  travel: ColumnTravel;
  /** Where the pointer is, from the frame's corner. */
  at: { x: number; y: number };
};

/** The line between cells `index` and `index + 1`, or null when it gets no grip. */
function edgeAt(
  cells: BlockRect[],
  index: number,
  box: { width: number; height: number }
): Edge | null {
  const before = cells[index];
  const after = cells[index + 1];
  const x = (before.x + before.width + after.x) / 2;
  const y = Math.min(before.y, after.y);
  const height = Math.max(before.y + before.height, after.y + after.height) - y;
  const inFrame = x >= 0 && x <= box.width && y < box.height && y + height > 0;
  return height >= MIN_HEIGHT && inFrame ? { index, x, y, height } : null;
}

const across = (edge: Edge, width: number): BlockRect => ({
  x: edge.x - width / 2,
  y: edge.y,
  width,
  height: edge.height,
});

type ColumnHandlesProps = {
  /** The cells of the selected block's row as measured, null unless current. */
  cells: BlockRect[] | null;
  /** The frame's size: nothing is drawn outside it. */
  box: { width: number; height: number };
  tree: CanvasTree;
  selectedId: string | null;
  edit: (build: EditBuilder, options?: EditOptions) => Promise<boolean>;
  /** Something else has the block: see the padding grips, and one of their drags. */
  hidden: boolean;
  focusFrame: () => void;
  onDragging?: (dragging: boolean) => void;
};

/** One drag is one write, on release. `useGripDrag` ends one without a write. */
export function ColumnHandles({
  cells,
  box,
  tree,
  selectedId,
  edit,
  hidden,
  focusFrame,
  onDragging,
}: ColumnHandlesProps) {
  const layer = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState<number | null>(null);

  const node = nodeById(tree, selectedId);
  const path = selectedId === null ? null : pathOf(selectedId);
  const found = node && !hidden ? draggableColumns(tree, node) : null;
  // The frame says where the cells are: trusted only as the Row's Columns.
  const measured =
    found &&
    cells?.length === found.columns.length &&
    drawnLeftToRight(cells) &&
    // A Column with content and no width holds what this width hides.
    cells.every(
      (cell, i) => cell.width > 0 || found.columns[i]?.childIds.length === 0
    )
      ? cells
      : null;
  const widths = measured?.map((cell) => cell.width) ?? [];
  const summed = widths.reduce((sum, width) => sum + width, 0);
  const edges =
    found && measured && summed > 0
      ? found.edges.flatMap((index) => edgeAt(measured, index, box) ?? [])
      : [];

  const place =
    edges.map((e) => `${e.index} ${e.x} ${e.y} ${e.height}`).join() || null;
  const armed = useArmed(place);
  useLayoutEffect(() => {
    if (place === null) {
      setHovered(null);
    }
  }, [place]);

  const { drag, gripProps } = useGripDrag<Drag>({
    /** Whether the dragged edge of the pressed block still has its grip. */
    holds: (of) =>
      of.selected === path && edges.some((e) => e.index === of.edge.index),
    moved: (last, e: PointerEvent) => {
      const frame = layer.current?.getBoundingClientRect();
      return {
        ...last,
        travel: dragEdge(
          last.start,
          last.edge.index,
          e.clientX - last.x,
          last.across
        ),
        at: {
          x: e.clientX - (frame?.x ?? 0),
          y: e.clientY - (frame?.y ?? 0),
        },
      };
    },
    release: ({ pressed, travel }) => {
      if (travel.writes) {
        edit(columnsEdit(pressed, travel.widths), { structural: true });
      }
    },
    focusFrame,
    onDragging,
  });

  if (!found || edges.length === 0) {
    return null;
  }

  const from = (edge: Edge) => () => {
    if (path === null) {
      return null;
    }
    const start = startWidths(found.declared, widths);
    return {
      edge,
      selected: path,
      pressed: { path: pathOf(found.row.id), declared: found.declared },
      start,
      across: summed,
      travel: dragEdge(start, edge.index, 0, summed),
      at: { x: 0, y: 0 },
    };
  };

  const over = edges.find((e) => e.index === hovered);
  const line = drag ? { ...drag.edge, x: drag.edge.x + drag.travel.px } : over;

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-5 overflow-hidden"
      data-slot="column-handles"
      ref={layer}
    >
      {line ? (
        <Placed
          box={across(line, LINE)}
          className="bg-brand"
          data-slot="column-line"
        />
      ) : null}
      {edges.map((edge) => (
        <Placed
          {...gripProps(from(edge))}
          box={across(edge, DEPTH)}
          className={cn(
            "cursor-col-resize touch-none select-none",
            (drag || armed) && "pointer-events-auto"
          )}
          data-edge={edge.index}
          data-slot="column-grip"
          key={edge.index}
          onPointerEnter={() => setHovered(edge.index)}
          onPointerLeave={() => setHovered(null)}
        />
      ))}
      {drag ? (
        <PointerLabel
          at={drag.at}
          className="left-[max(0px,min(var(--x),calc(100%-6rem)))] whitespace-nowrap"
          data-slot="column-value"
        >
          {drag.travel.widths[drag.edge.index]}% /{" "}
          {drag.travel.widths[drag.edge.index + 1]}%
        </PointerLabel>
      ) : null}
    </div>
  );
}
