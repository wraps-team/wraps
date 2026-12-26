"use client";

// What the grips drawn over the frame share: the life of one drag, the guard on
// grips that have just moved, and the boxes they and their guides are placed in.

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
import type { BlockRect } from "./canvas-frame";

/** Grips take no pointer this long after they appear or move, so a double-click on the block gets through. */
const GUARD_MS = 300;

/** A `div` at a box's place in the frame's wrapper. */
export function Placed({
  box,
  className,
  ...props
}: ComponentProps<"div"> & { box: BlockRect }) {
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

/**
 * A number beside the pointer at `at`, from the frame's corner. Kept inside the
 * frame's top and bottom here; `className` keeps it inside the left and right,
 * by the number's own width.
 */
export function PointerLabel({
  at,
  className,
  ...props
}: ComponentProps<"div"> & { at: { x: number; y: number } }) {
  return (
    <div
      {...props}
      className={cn(
        "absolute top-[max(0px,min(var(--y),calc(100%-1.5rem)))] rounded bg-foreground px-1.5 py-0.5 font-mono text-background text-xs",
        className
      )}
      style={
        {
          "--x": `${at.x + 12}px`,
          "--y": `${at.y + 12}px`,
        } as CSSProperties
      }
    />
  );
}

/** Whether grips at `place` may take the pointer yet; null is no grips. */
export function useArmed(place: string | null): boolean {
  const [armed, setArmed] = useState<string | null>(null);
  useLayoutEffect(() => {
    setArmed(null);
    if (place === null) {
      return;
    }
    const timer = window.setTimeout(() => setArmed(place), GUARD_MS);
    return () => window.clearTimeout(timer);
  }, [place]);
  return armed === place;
}

/** What every drag keeps of its press. */
type Press = {
  pointerId: number;
  /** Where the press was, in the page. */
  x: number;
  y: number;
  /** The frame had focus at the press. */
  fromFrame: boolean;
};

export type GripDrag<T> = T & Press;

type GripDragOptions<T> = {
  /** Whether the dragged grip is still drawn. */
  holds: (of: GripDrag<T>) => boolean;
  /** The drag as this event leaves it. */
  moved: (last: GripDrag<T>, e: PointerEvent) => GripDrag<T>;
  /** The release, with the grip still drawn: the write, unless nothing changed. */
  release: (last: GripDrag<T>) => void;
  focusFrame: () => void;
  /** Told when a drag starts and when it is over. */
  onDragging?: (dragging: boolean) => void;
};

/**
 * One drag at a time, by the primary button. It ends without a write on Escape,
 * a cancelled or lost pointer, a release that never came, the window losing
 * focus, or anything that would have taken the dragged grip away.
 */
export function useGripDrag<T extends object>({
  holds,
  moved,
  release,
  focusFrame,
  onDragging,
}: GripDragOptions<T>) {
  const [drag, setDrag] = useState<GripDrag<T> | null>(null);
  /** The drag as the last event left it: events come faster than renders. */
  const current = useRef<GripDrag<T> | null>(null);

  const update = (next: GripDrag<T> | null) => {
    current.current = next;
    setDrag(next);
  };

  const held = drag !== null && holds(drag);

  const end = (write: boolean) => {
    const last = current.current;
    if (!last) {
      return;
    }
    update(null);
    if (write) {
      release(last);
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
  const report = useRef(onDragging);
  report.current = onDragging;
  // Over also when the grips are gone with the drag still on.
  useLayoutEffect(() => {
    if (!dragging) {
      return;
    }
    report.current?.(true);
    return () => report.current?.(false);
  }, [dragging]);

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

  const ours = (e: PointerEvent) =>
    current.current?.pointerId === e.pointerId ? current.current : null;

  /** A grip's handlers; `start` is what its drag begins with, read at the press. */
  const gripProps = (start: () => T | null) => ({
    // No `preventDefault` on the press: a field being typed in has to blur, and commit.
    onPointerDown: (e: PointerEvent<HTMLDivElement>) => {
      // Control makes a primary press open the context menu on a Mac.
      if (e.button !== 0 || e.ctrlKey || current.current) {
        return;
      }
      const from = start();
      if (!from) {
        return;
      }
      e.currentTarget.setPointerCapture(e.pointerId);
      // Out of the frame, so that Escape and the window's blur are heard here.
      const active = document.activeElement;
      const fromFrame = active instanceof HTMLIFrameElement;
      if (fromFrame) {
        active.blur();
      }
      const { clientX: x, clientY: y, pointerId } = e;
      update(moved({ ...from, pointerId, x, y, fromFrame }, e));
    },
    onPointerMove: (e: PointerEvent) => {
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
    },
    onPointerUp: (e: PointerEvent) => {
      const last = ours(e);
      if (last) {
        current.current = moved(last, e);
        end(holds(last));
      }
    },
    onPointerCancel: (e: PointerEvent) => {
      if (ours(e)) {
        end(false);
      }
    },
    onLostPointerCapture: (e: PointerEvent) => {
      // Also after every release, by when the drag is over.
      if (ours(e)) {
        end(false);
      }
    },
  });

  return { drag, gripProps };
}
