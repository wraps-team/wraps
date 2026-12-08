"use client";

import {
  type CSSProperties,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import { withCanvasScript } from "./canvas-script";

/** Every message the canvas script may send; anything else is dropped. */
const frameMessageSchema = z.discriminatedUnion("type", [
  z
    .object({ type: z.literal("wraps-canvas:select"), id: z.string().max(256) })
    .strict(),
  z
    .object({
      type: z.literal("wraps-canvas:hover"),
      id: z.string().max(256).nullable(),
    })
    .strict(),
  z
    .object({
      type: z.literal("wraps-canvas:height"),
      px: z.number().int().min(0).max(50_000),
    })
    .strict(),
  z.object({ type: z.literal("wraps-canvas:undo") }).strict(),
]);

export const FRAME_SANDBOX = "allow-scripts";

type CanvasFrameProps = {
  /** The render route's html (with `data-node-id`s). Never put in the dashboard's DOM. */
  html: string;
  /**
   * The current tree's id for a node id the frame sent, or null to drop the
   * message (an id that isn't in the tree, and can't be re-mapped to it).
   */
  resolveId: (id: string) => string | null;
  selectedId: string | null;
  width: number;
  onSelect: (id: string) => void;
  onHover?: (id: string | null) => void;
  onUndo: () => void;
};

/**
 * The rendered template in a sandboxed iframe: scripts only,
 * never same-origin, so the frame has an opaque origin and reaches the
 * dashboard only by `postMessage`. A message counts only when it comes from
 * this frame's window, parses, and names a node in the current tree.
 */
export function CanvasFrame({
  html,
  resolveId,
  selectedId,
  width,
  onSelect,
  onHover,
  onUndo,
}: CanvasFrameProps) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(480);
  const srcDoc = useMemo(
    () => withCanvasScript(html, window.location.origin),
    [html]
  );

  const latest = useRef({ resolveId, onSelect, onHover, onUndo });
  latest.current = { resolveId, onSelect, onHover, onUndo };

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current;
      if (!frame || event.source !== frame.contentWindow) {
        return;
      }
      const parsed = frameMessageSchema.safeParse(event.data);
      if (!parsed.success) {
        return;
      }
      const m = parsed.data;
      const cb = latest.current;
      switch (m.type) {
        case "wraps-canvas:select": {
          const id = cb.resolveId(m.id);
          if (id !== null) {
            cb.onSelect(id);
          }
          return;
        }
        case "wraps-canvas:hover": {
          const id = m.id === null ? null : cb.resolveId(m.id);
          if (m.id === null || id !== null) {
            cb.onHover?.(id);
          }
          return;
        }
        case "wraps-canvas:height":
          setHeight(m.px);
          return;
        case "wraps-canvas:undo":
          cb.onUndo();
          return;
        default:
          return m satisfies never;
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // The frame's origin is opaque, so the target can only be "*"; the message
  // carries nothing but a node id.
  const highlight = useCallback(() => {
    frameRef.current?.contentWindow?.postMessage(
      { type: "wraps-canvas:highlight", id: selectedId },
      "*"
    );
  }, [selectedId]);
  // Send it now, and again each time the frame loads a new render.
  useEffect(() => {
    highlight();
    const frame = frameRef.current;
    frame?.addEventListener("load", highlight);
    return () => frame?.removeEventListener("load", highlight);
  }, [highlight]);

  return (
    <div
      className="mx-auto w-(--canvas-w) max-w-full rounded-lg bg-card shadow-sm ring-1 ring-border"
      style={
        {
          "--canvas-w": `${width}px`,
          "--canvas-h": `${height}px`,
        } as CSSProperties
      }
    >
      <iframe
        className="block h-(--canvas-h) w-full border-0"
        ref={frameRef}
        sandbox={FRAME_SANDBOX}
        srcDoc={srcDoc}
        title="Template canvas"
      />
    </div>
  );
}
