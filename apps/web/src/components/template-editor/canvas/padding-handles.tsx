"use client";

// The four grips on the selected block. Dragging one sets that side's padding.
// They are drawn in the dashboard, over the frame, so every write starts from a
// press here; the frame only says what the block measures. A pointer's gesture
// only: the inspector's fields are the keyboard's way.

import {
  type ComponentProps,
  type CSSProperties,
  type PointerEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { cn } from "@/lib/utils";
import { type CanvasTree, pathOf } from "./canvas-api";
import type { BlockPad, BlockRect } from "./canvas-frame";
import { nodeById } from "./insert-items";
import {
  draggableSides,
  draggedPadding,
  MAX_DRAG_PX,
  type Side,
  sideEdit,
} from "./padding-drag";
import type { EditBuilder } from "./use-canvas-editor";

/** Grips take no pointer this long after they appear or move, so a double-click on the block gets through. */
const GUARD_MS = 300;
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

/** A `div` at a box's place in the frame's wrapper. */
function Placed({
  box,
  className,
  ...props
}: ComponentProps<"div"> & { box: Box }) {
  return (
    <div
      {...props}
      className={cn("absolute top-(--y) left-(--x) h-(--h) w-(--w)", className)}
      style={
        {
          "--x": `${box.x}px`,
          "--y": `${box.y}px`,
          "--w": `${box.width}px`,
          "--h": `${box.height}px`,
        } as CSSProperties
      }
    />
  );
}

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
  pointerId: number;
  /** Where the press was, in the page. */
  x: number;
  y: number;
  /** The side's padding at the press, and what a release now would write. */
  start: number;
  px: number;
  /** Where the pointer is, from the frame's corner. */
  at: { x: number; y: number };
  /** The frame had focus at the press. */
  fromFrame: boolean;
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
        <div
          className="absolute top-[max(0px,min(var(--y),calc(100%-1.5rem)))] left-[max(0px,min(var(--x),calc(100%-3.5rem)))] rounded bg-foreground px-1.5 py-0.5 font-mono text-background text-xs"
          data-slot="padding-value"
          style={
            {
              "--x": `${drag.at.x + 12}px`,
              "--y": `${drag.at.y + 12}px`,
            } as CSSProperties
          }
        >
          {drag.px}px
        </div>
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
};

/**
 * One drag is one write, on release. It ends without one on Escape, a cancelled
 * or lost pointer, the window losing focus, or anything that would have taken
 * the grips away.
 */
export function PaddingHandles({
  block,
  pad,
  tree,
  selectedId,
  edit,
  hidden,
  focusFrame,
}: PaddingHandlesProps) {
  const layer = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  /** The drag as the last event left it: events come faster than renders. */
  const current = useRef<Drag | null>(null);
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
  const [armed, setArmed] = useState<string | null>(null);
  useLayoutEffect(() => {
    setArmed(null);
    if (place === null) {
      setHovered(false);
      return;
    }
    const timer = window.setTimeout(() => setArmed(place), GUARD_MS);
    return () => window.clearTimeout(timer);
  }, [place]);

  const update = (next: Drag | null) => {
    current.current = next;
    setDrag(next);
  };

  /** Whether the dragged side of the dragged block still has its grip. */
  const holds = (of: Drag) =>
    of.path === path && grips.some((grip) => grip.side === of.side);
  const held = drag !== null && holds(drag);

  const end = (write: boolean) => {
    const last = current.current;
    if (!last) {
      return;
    }
    update(null);
    if (write && last.px !== last.start) {
      edit(sideEdit(last.side, last.px));
    }
    if (last.fromFrame) {
      // Deferred: Firefox ignores `focus()` on a frame while a key is being handled.
      window.setTimeout(() => {
        const now = document.activeElement;
        if (!now || now === document.body) {
          focusFrame();
        }
      });
    }
  };
  const latestEnd = useRef(end);
  latestEnd.current = end;

  useLayoutEffect(() => {
    if (drag && !held) {
      latestEnd.current(false);
    }
  }, [drag, held]);

  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) {
      return;
    }
    // Ahead of everything else: Escape here only ends the drag.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        latestEnd.current(false);
      }
    };
    const onBlur = () => latestEnd.current(false);
    // The press keeps its default, so a travel would select the page's text.
    // WebKit then drags that selection at the next press, and hears no Escape.
    const refuse = (e: Event) => e.preventDefault();
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("selectstart", refuse, true);
    window.addEventListener("dragstart", refuse, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("selectstart", refuse, true);
      window.removeEventListener("dragstart", refuse, true);
    };
  }, [dragging]);

  if (grips.length === 0 || !pad) {
    return null;
  }

  /** The drag as this event leaves it. */
  const moved = (last: Drag, e: PointerEvent): Drag => {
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
  };
  const ours = (e: PointerEvent) =>
    current.current?.pointerId === e.pointerId ? current.current : null;

  // No `preventDefault` on the press: a field being typed in has to blur, and commit.
  const press = (side: Side) => (e: PointerEvent<HTMLDivElement>) => {
    // Control makes a primary press open the context menu on a Mac.
    if (e.button !== 0 || e.ctrlKey || current.current || path === null) {
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    // Out of the frame, so that Escape and the window's blur are heard here.
    const active = document.activeElement;
    const fromFrame = active instanceof HTMLIFrameElement;
    if (fromFrame) {
      active.blur();
    }
    const start = pad[KEYS[side]];
    const { clientX: x, clientY: y, pointerId } = e;
    const last = { side, path, pointerId, x, y, start, fromFrame };
    update(moved({ ...last, px: start, at: { x: 0, y: 0 } }, e));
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
          box={box}
          className={cn(
            "flex touch-none select-none items-center justify-center",
            acrossOf(side) ? "cursor-ns-resize" : "cursor-ew-resize",
            (dragging || armed === place) && "pointer-events-auto"
          )}
          data-side={KEYS[side]}
          data-slot="padding-grip"
          key={side}
          onLostPointerCapture={(e) => {
            // Also after every release, by when the drag is over.
            if (ours(e)) {
              end(false);
            }
          }}
          onPointerCancel={(e) => {
            if (ours(e)) {
              end(false);
            }
          }}
          onPointerDown={press(side)}
          onPointerEnter={() => setHovered(true)}
          onPointerLeave={() => setHovered(false)}
          onPointerMove={(e) => {
            const last = ours(e);
            if (!last) {
              return;
            }
            // The primary button is up and no release came.
            // biome-ignore lint/suspicious/noBitwiseOperators: `buttons` is a bit field
            if ((e.buttons & 1) === 0) {
              end(false);
              return;
            }
            update(moved(last, e));
          }}
          onPointerUp={(e) => {
            const last = ours(e);
            if (last) {
              current.current = moved(last, e);
              end(holds(last));
            }
          }}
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
