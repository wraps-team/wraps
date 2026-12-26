"use client";

import {
  type InlineRun,
  inlineRunsSchema,
} from "@wraps/template-engine/inline-schema";
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import { pathOf } from "./canvas-api";
import { newFrameNonce, withCanvasScript } from "./canvas-script";

const nodeId = z.string().max(256);
const nonce = z.string().max(64);
const coord = z.number().finite().min(-100_000).max(100_000);
const size = z.number().finite().min(0).max(100_000);
/** A block's `getBoundingClientRect()` in the frame, which never scrolls. */
const frameRect = z
  .object({ x: coord, y: coord, width: size, height: size })
  .strict();
const padSide = z.number().int().min(0).max(2000);
/** The padding box of the element that carries the block's padding, and its computed padding. */
const framePad = z
  .object({
    rect: frameRect,
    top: padSide,
    right: padSide,
    bottom: padSide,
    left: padSide,
  })
  .strict();

/** Every message the canvas script may send; anything else is dropped. */
const frameMessageSchema = z.discriminatedUnion("type", [
  z
    .object({ type: z.literal("wraps-canvas:select"), id: nodeId, nonce })
    .strict(),
  z
    .object({
      type: z.literal("wraps-canvas:hover"),
      id: nodeId.nullable(),
      nonce,
    })
    .strict(),
  z
    .object({
      type: z.literal("wraps-canvas:height"),
      px: z.number().int().min(0).max(50_000),
      nonce,
    })
    .strict(),
  z.object({ type: z.literal("wraps-canvas:undo"), nonce }).strict(),
  z
    .object({
      type: z.literal("wraps-canvas:geometry"),
      id: nodeId.nullable(),
      rect: frameRect.nullable(),
      pad: framePad.nullable(),
      cells: z.array(frameRect).max(4).nullable(),
      nonce,
    })
    .strict(),
  z
    .object({
      type: z.literal("wraps-canvas:slash"),
      id: nodeId,
      rect: frameRect,
      nonce,
    })
    .strict(),
  z
    .object({ type: z.literal("wraps-canvas:edit-request"), id: nodeId, nonce })
    .strict(),
  z
    .object({ type: z.literal("wraps-canvas:editing"), id: nodeId, nonce })
    .strict(),
  z
    .object({
      type: z.literal("wraps-canvas:commit"),
      id: nodeId,
      runs: inlineRunsSchema,
      seq: z.number().int().min(1),
      nonce,
    })
    .strict(),
  z
    .object({ type: z.literal("wraps-canvas:cancelled"), id: nodeId, nonce })
    .strict(),
  z
    .object({ type: z.literal("wraps-canvas:held"), id: nodeId, nonce })
    .strict(),
  z
    .object({
      type: z.literal("wraps-canvas:island-error"),
      message: z.string().max(200),
      nonce,
    })
    .strict(),
]);

/**
 * What the dashboard sends the frame to open, finish or cancel a text edit,
 * and the answer to its commit: `saved`, or `refused` (the island goes back
 * to editing with `reason`; Enter sends it again only with `retry`). The
 * channel adds the current document's nonce to each.
 */
export type FrameCommand =
  | {
      type: "wraps-canvas:edit";
      id: string;
      runs: InlineRun[];
      variables: string[];
      stringOnly: boolean;
      plainOnly: boolean;
      stringOnlyKeys: string[];
      newStringOnlyMarks: string[];
      keyNodeIds: Record<string, string>;
      islandUrl: string;
    }
  | { type: "wraps-canvas:finish" }
  | { type: "wraps-canvas:cancel" }
  /** Answered with `slash` for the selected block, if the frame holds one. */
  | { type: "wraps-canvas:slash-request" }
  | { type: "wraps-canvas:saved"; id: string; seq: number }
  | {
      type: "wraps-canvas:refused";
      id: string;
      reason: string;
      retry: boolean;
      /** The commit refused; none when `finish` went unanswered and no commit arrived. */
      seq?: number;
    };

/** The parent's handle on the frame, for the editor's text sessions. */
export type FrameChannel = {
  post: (command: FrameCommand) => void;
  /** Moves focus into the frame, so the island can take it (an edit started from the inspector). */
  focus: () => void;
  /** The current srcDoc's document has fired `load`: its ids and nonce are the ones a session pins. */
  ready: () => boolean;
};

/**
 * The text-edit session's messages from the frame. An edit request's id is
 * resolved against the tree; the island's own messages carry the id the
 * session sent it, passed as is for the session to check.
 */
export type FrameEditHandlers = {
  onEditRequest: (id: string) => void;
  onEditing: (id: string) => void;
  onCommit: (id: string, runs: InlineRun[], seq: number) => void;
  onCancelled: (id: string) => void;
  /** After a refusal, the island answered `finish` without sending: its text still isn't saved. */
  onHeld: (id: string) => void;
  onIslandError: (message: string) => void;
  /** The frame loaded a document (a new render): any edit in the one before is gone. */
  onFrameLoad: () => void;
  bindChannel: (channel: FrameChannel | null) => void;
};

/** Where a block's insert menu goes. */
export type SlashAnchor = {
  /** The block's place in the page now, kept inside the frame's box. */
  getBoundingClientRect: () => DOMRect;
  /** The frame the block is in. */
  frame: () => HTMLIFrameElement | null;
};

const clamp = (value: number, min: number, max: number) =>
  Math.min(Math.max(value, min), max);

/** A block's place, from the frame's top left corner. */
export type BlockRect = z.infer<typeof frameRect>;

/** A block's padding as the frame measured it, from the same corner. */
export type BlockPad = z.infer<typeof framePad>;

/** `rect`, which the frame reports, kept inside the frame's box. */
function clampToBox(
  box: { width: number; height: number },
  rect: BlockRect
): BlockRect {
  const x = clamp(rect.x, 0, box.width);
  const y = clamp(rect.y, 0, box.height);
  const right = clamp(rect.x + rect.width, x, box.width);
  const bottom = clamp(rect.y + rect.height, y, box.height);
  return { x, y, width: right - x, height: bottom - y };
}

/** `rect` as a place in the page: never outside `box`. */
function placeInFrame(box: DOMRect, rect: BlockRect): DOMRect {
  const { x, y, width, height } = clampToBox(box, rect);
  return new DOMRect(box.x + x, box.y + y, width, height);
}

/** The selected block's place as last reported, and what it was reported for. */
type Geometry = {
  rect: BlockRect;
  pad: BlockPad | null;
  cells: BlockRect[] | null;
  nonce: string;
  path: string;
  layoutRev: number;
};

export const FRAME_SANDBOX = "allow-scripts";

/**
 * Every message the dashboard sends the frame goes through here. The frame is
 * sandboxed without `allow-same-origin`, so its origin is opaque and `"*"` is
 * the only target that reaches it (the one exemption from the baseline's
 * `no-postmessage-wildcard`). What it carries is node ids, runs the frame
 * already shows, and the island's URL; the frame's own messages go to the
 * dashboard origin only and carry this render's nonce.
 */
function postToFrame(
  frame: HTMLIFrameElement | null,
  message:
    | (FrameCommand & { nonce: string })
    | { type: "wraps-canvas:highlight"; id: string | null }
) {
  frame?.contentWindow?.postMessage(message, "*");
}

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
  /** The frame's `/` on a block, or its answer to `slash-request`. */
  onSlash?: (id: string, anchor: SlashAnchor) => void;
  /** A `slash` for a block `resolveId` can't name: the frame is behind. */
  onSlashUnresolved?: (anchor: SlashAnchor) => void;
  edits?: FrameEditHandlers;
  /** The frame shows an older tree (`stale` or `shifted`): where it says a block is, is ignored. */
  behind?: boolean;
  /** The tree's `layoutRev`: a block's place holds only within the one it was reported in. */
  layoutRev?: number;
  /** The tree couldn't be read, so no block's place holds. */
  treeStale?: boolean;
  /**
   * Drawn over the frame, and before it in the DOM, given the selected block's
   * place while it is known, and, unless the frame is `behind`, its padding and
   * the cells of its row. `box` is the frame's size.
   */
  overlay?: (
    block: BlockRect | null,
    focusFrame: () => void,
    pad: BlockPad | null,
    cells: BlockRect[] | null,
    box: { width: number; height: number }
  ) => ReactNode;
};

/**
 * The rendered template in a sandboxed iframe: scripts only,
 * never same-origin, so the frame has an opaque origin and reaches the
 * dashboard only by `postMessage`. A message counts only when it comes from
 * this frame's window, carries this render's nonce, parses, and names a node
 * in the current tree. Whether a text-edit message belongs to the open
 * session is the editor's check (`useCanvasEditor`).
 */
export function CanvasFrame({
  html,
  resolveId,
  selectedId,
  width,
  onSelect,
  onHover,
  onUndo,
  onSlash,
  onSlashUnresolved,
  edits,
  behind = false,
  layoutRev = 0,
  treeStale = false,
  overlay,
}: CanvasFrameProps) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(480);
  const [geometry, setGeometry] = useState<Geometry | null>(null);
  const frame = useMemo(() => {
    const n = newFrameNonce();
    return {
      nonce: n,
      srcDoc: withCanvasScript(html, window.location.origin, n),
    };
  }, [html]);

  // The nonce of the srcDoc whose document has fired `load`.
  const loadedNonce = useRef<string | null>(null);
  const handlers = {
    resolveId,
    onSelect,
    onHover,
    onUndo,
    onSlash,
    onSlashUnresolved,
    edits,
    frame,
    selectedId,
    behind,
    layoutRev,
  };
  const latest = useRef(handlers);
  latest.current = handlers;

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const el = frameRef.current;
      if (!el || event.source !== el.contentWindow) {
        return;
      }
      const parsed = frameMessageSchema.safeParse(event.data);
      if (!parsed.success) {
        return;
      }
      const m = parsed.data;
      const cb = latest.current;
      if (m.nonce !== cb.frame.nonce) {
        return;
      }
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
        // Sets where the toolbar and the grips are drawn, and reaches no write:
        // the padding and the cells' widths feed one only on the person's own
        // drag.
        case "wraps-canvas:geometry": {
          if (cb.behind) {
            return;
          }
          if (m.id === null || m.rect === null) {
            setGeometry(null);
            return;
          }
          const id = cb.resolveId(m.id);
          if (id !== null && id === cb.selectedId) {
            const { rect, pad, cells, nonce: from } = m;
            const { layoutRev: rev } = cb;
            setGeometry({
              rect,
              pad,
              cells,
              nonce: from,
              path: pathOf(id),
              layoutRev: rev,
            });
          }
          return;
        }
        case "wraps-canvas:slash": {
          const id = cb.resolveId(m.id);
          const anchor: SlashAnchor = {
            getBoundingClientRect: () => {
              const now = frameRef.current;
              return now
                ? placeInFrame(now.getBoundingClientRect(), m.rect)
                : new DOMRect();
            },
            frame: () => frameRef.current,
          };
          if (id === null) {
            cb.onSlashUnresolved?.(anchor);
          } else {
            cb.onSlash?.(id, anchor);
          }
          return;
        }
        case "wraps-canvas:island-error":
          cb.edits?.onIslandError(m.message);
          return;
        case "wraps-canvas:edit-request": {
          const id = cb.resolveId(m.id);
          if (id !== null) {
            cb.edits?.onEditRequest(id);
          }
          return;
        }
        // The island's messages name the block the session sent it, also
        // once the tree has moved on (a 409): the session checks the id.
        case "wraps-canvas:editing":
          cb.edits?.onEditing(m.id);
          return;
        case "wraps-canvas:commit":
          cb.edits?.onCommit(m.id, m.runs, m.seq);
          return;
        case "wraps-canvas:cancelled":
          cb.edits?.onCancelled(m.id);
          return;
        case "wraps-canvas:held":
          cb.edits?.onHeld(m.id);
          return;
        default:
          return m satisfies never;
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // The editor's handle on this frame while it is mounted.
  const bindChannel = edits?.bindChannel;
  useEffect(() => {
    if (!bindChannel) {
      return;
    }
    bindChannel({
      post: (command) =>
        postToFrame(frameRef.current, {
          ...command,
          nonce: latest.current.frame.nonce,
        }),
      focus: () => frameRef.current?.focus(),
      ready: () => loadedNonce.current === latest.current.frame.nonce,
    });
    return () => bindChannel(null);
  }, [bindChannel]);

  const highlight = useCallback(() => {
    postToFrame(frameRef.current, {
      type: "wraps-canvas:highlight",
      id: selectedId,
    });
  }, [selectedId]);
  // Send it now, and again each time the frame loads a new render.
  useEffect(() => {
    highlight();
    const el = frameRef.current;
    el?.addEventListener("load", highlight);
    return () => el?.removeEventListener("load", highlight);
  }, [highlight]);
  // Asked again once the frame has caught up, or blocks may have moved: what it
  // said meanwhile was dropped, and a render that came back the same loads no
  // new document to ask after. `null` while the frame is behind.
  const settled = behind ? null : layoutRev;
  useEffect(() => {
    if (settled !== null) {
      highlight();
    }
  }, [settled, highlight]);

  // On the element, not in an effect: a load that came before a passive effect ran would be missed.
  const onLoad = () => {
    loadedNonce.current = latest.current.frame.nonce;
    latest.current.edits?.onFrameLoad();
  };

  const current =
    geometry !== null &&
    selectedId !== null &&
    !treeStale &&
    geometry.nonce === frame.nonce &&
    geometry.path === pathOf(selectedId) &&
    geometry.layoutRev === layoutRev
      ? geometry
      : null;
  const box = { width, height };
  const block = current && clampToBox(box, current.rect);
  // Not while behind: a drag must not start from a value an edit has replaced.
  const pad =
    !behind && current?.pad
      ? { ...current.pad, rect: clampToBox(box, current.pad.rect) }
      : null;
  // As measured, not clamped: their widths are what a column drag starts from.
  const cells = behind ? null : (current?.cells ?? null);
  // No scroll: focus may come here a while after the person has moved on.
  const focusFrame = useCallback(
    () => frameRef.current?.focus({ preventScroll: true }),
    []
  );

  return (
    <div
      className="relative mx-auto w-(--canvas-w) max-w-full rounded-lg bg-card shadow-sm ring-1 ring-border"
      style={
        {
          "--canvas-w": `${width}px`,
          "--canvas-h": `${height}px`,
        } as CSSProperties
      }
    >
      {overlay?.(block, focusFrame, pad, cells, box)}
      {/** biome-ignore lint/a11y/noNoninteractiveElementInteractions: `load` is the document finishing, not a person's interaction; there is nothing here for a keyboard user to miss */}
      <iframe
        className="block h-(--canvas-h) w-full border-0"
        onLoad={onLoad}
        ref={frameRef}
        sandbox={FRAME_SANDBOX}
        srcDoc={frame.srcDoc}
        title="Template canvas"
      />
    </div>
  );
}
