"use client";

// The four grips on the selected block. Dragging one sets that side's padding.
// They are drawn in the dashboard, over the frame, so every write starts from a
// press here; the frame only says what the block measures. A pointer's gesture
// only: the inspector's fields are the keyboard's way.

import { type PointerEvent, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { type CanvasTree, pathOf } from "./canvas-api";
import type { BlockPad, BlockRect } from "./canvas-frame";
import { Placed, PointerLabel, useArmed, useGripDrag } from "./grip-drag";
import { nodeById } from "./insert-items";
import {
  draggableSides,
  draggedPadding,
  MAX_DRAG_PX,
  type Side,
  sideEdit,
} from "./padding-drag";
import type { EditBuilder } from "./use-canvas-editor";

/** A grip's hit area, across the edge it sits on and along it at most. */
const DEPTH = 8;
const LENGTH = 32;
/** A block narrower than this has no top or bottom grip, and shorter than that no left or right one. */
const MIN_WIDTH = 48;
const MIN_HEIGHT = 32;

const KEYS = {
  Top: "top",
  Right: "right",
  Bottom: "bottom",
  Left: "left",
} as const;

const acrossOf = (side: Side) => side === "Top" || side === "Bottom";

type Box = BlockRect;

/** A grip centred on the middle of the block's side, or null for a side too short for one. */
function gripBox(side: Side, block: BlockRect): Box | null {
  const across = acrossOf(side);
  const along = across ? block.width : block.height;
  if (along < (across ? MIN_WIDTH : MIN_HEIGHT)) {
    return null;
  }
  const length = Math.min(LENGTH, along / 3);
  const x =
    block.x + block.width * { Top: 0.5, Right: 1, Bottom: 0.5, Left: 0 }[side];
  const y =
    block.y + block.height * { Top: 0, Right: 0.5, Bottom: 1, Left: 0.5 }[side];
  return across
    ? { x: x - length / 2, y: y - DEPTH / 2, width: length, height: DEPTH }
    : { x: x - DEPTH / 2, y: y - length / 2, width: DEPTH, height: length };
}

type Drag = {
  side: Side;
  /** The block's path: the drag is for that block alone. */
  path: string;
  /** The side's padding at the press, and what a release now would write. */
  start: number;
  px: number;
  /** Where the pointer is, from the frame's corner. */
  at: { x: number; y: number };
};

/**
 * The four padding bands, the dragged one at its new size. The bottom one grows
 * down from where the content ends, as the block will.
 */
function bandsOf(pad: BlockPad, drag: Drag | null): [Side, Box][] {
  const size = { ...pad, ...(drag && { [KEYS[drag.side]]: drag.px }) };
  const { x, y, width, height } = pad.rect;
  const middle = Math.max(0, height - size.top - size.bottom);
  const side = { y: y + size.top, height: middle };
  return [
    ["Top", { x, y, width, height: size.top }],
    ["Right", { x: x + width - size.right, width: size.right, ...side }],
    ["Bottom", { x, y: y + height - pad.bottom, width, height: size.bottom }],
    ["Left", { x, width: size.left, ...side }],
  ];
}

/** The line on the dragged band's moving edge. */
const EDGE_LINE: Record<Side, string> = {
  Top: "border-b",
  Right: "border-l",
  Bottom: "border-b",
  Left: "border-r",
};

/** The padding as tinted bands, and while dragging the number of pixels. Clipped to the frame. */
function Guides({ pad, drag }: { pad: BlockPad; drag: Drag | null }) {
  return (
    <div className="absolute inset-0 overflow-hidden">
      {bandsOf(pad, drag).map(([side, box]) => (
        <Placed
          box={box}
          className={cn(
            "border-brand",
            drag?.side === side
              ? cn("bg-brand/30", EDGE_LINE[side])
              : "bg-brand/15"
          )}
          data-side={KEYS[side]}
          data-slot="padding-band"
          key={side}
        />
      ))}
      {drag ? (
        <PointerLabel
          at={drag.at}
          className="left-[max(0px,min(var(--x),calc(100%-3.5rem)))]"
          data-slot="padding-value"
        >
          {drag.px}px
        </PointerLabel>
      ) : null}
    </div>
  );
}

type PaddingHandlesProps = {
  /** The selected block's place in the frame, while it is known. */
  block: BlockRect | null;
  /** Its padding, null unless it is current. */
  pad: BlockPad | null;
  tree: CanvasTree;
  selectedId: string | null;
  edit: (build: EditBuilder) => Promise<boolean>;
  /** A text edit, the insert menu, a structural edit or an edit still out has the block. */
  hidden: boolean;
  focusFrame: () => void;
  onDragging?: (dragging: boolean) => void;
};

/** One drag is one write, on release. `useGripDrag` ends one without a write. */
export function PaddingHandles({
  block,
  pad,
  tree,
  selectedId,
  edit,
  hidden,
  focusFrame,
  onDragging,
}: PaddingHandlesProps) {
  const layer = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState(false);

  const node = nodeById(tree, selectedId);
  const path = selectedId === null ? null : pathOf(selectedId);
  const grips =
    block && pad && node && !hidden
      ? draggableSides(node).flatMap((side) => {
          const box =
            pad[KEYS[side]] <= MAX_DRAG_PX ? gripBox(side, block) : null;
          return box ? [{ side, box }] : [];
        })
      : [];

  const place =
    grips
      .map(({ side, box }) => `${side} ${box.x} ${box.y} ${box.width}`)
      .join() || null;
  const armed = useArmed(place);
  useLayoutEffect(() => {
    if (place === null) {
      setHovered(false);
    }
  }, [place]);

  const { drag, gripProps } = useGripDrag<Drag>({
    /** Whether the dragged side of the dragged block still has its grip. */
    holds: (of) =>
      of.path === path && grips.some((grip) => grip.side === of.side),
    moved: (last, e: PointerEvent) => {
      const frame = layer.current?.getBoundingClientRect();
      return {
        ...last,
        px: draggedPadding(
          last.side,
          last.start,
          e.clientX - last.x,
          e.clientY - last.y
        ),
        at: {
          x: e.clientX - (frame?.x ?? 0),
          y: e.clientY - (frame?.y ?? 0),
        },
      };
    },
    release: (last) => {
      if (last.px !== last.start) {
        edit(sideEdit(last.side, last.px));
      }
    },
    focusFrame,
    onDragging,
  });

  if (grips.length === 0 || !pad) {
    return null;
  }

  const from = (side: Side) => () => {
    if (path === null) {
      return null;
    }
    const start = pad[KEYS[side]];
    return { side, path, start, px: start, at: { x: 0, y: 0 } };
  };

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-5"
      data-slot="padding-handles"
      ref={layer}
    >
      {hovered || drag ? <Guides drag={drag} pad={pad} /> : null}
      {grips.map(({ side, box }) => (
        <Placed
          {...gripProps(from(side))}
          box={box}
          className={cn(
            "flex touch-none select-none items-center justify-center",
            acrossOf(side) ? "cursor-ns-resize" : "cursor-ew-resize",
            (drag || armed) && "pointer-events-auto"
          )}
          data-side={KEYS[side]}
          data-slot="padding-grip"
          key={side}
          onPointerEnter={() => setHovered(true)}
          onPointerLeave={() => setHovered(false)}
        >
          <span
            className={cn(
              "rounded-full bg-brand ring-1 ring-background",
              acrossOf(side) ? "h-1 w-full" : "h-full w-1"
            )}
          />
        </Placed>
      ))}
    </div>
  );
}
