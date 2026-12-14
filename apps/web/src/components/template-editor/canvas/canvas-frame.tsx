"use client";

import {
  type InlineRun,
  inlineRunsSchema,
} from "@wraps/template-engine/inline-schema";
import {
  type CSSProperties,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import { newFrameNonce, withCanvasScript } from "./canvas-script";

const nodeId = z.string().max(256);
const nonce = z.string().max(64);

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
      /** Set when this reopens a commit the engine refused: its reason, shown in the island's toolbar. */
      reason?: string;
    }
  | { type: "wraps-canvas:finish" }
  | { type: "wraps-canvas:cancel" }
  | { type: "wraps-canvas:saved"; id: string }
  | {
      type: "wraps-canvas:refused";
      id: string;
      reason: string;
      retry: boolean;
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
  onCommit: (id: string, runs: InlineRun[]) => void;
  onCancelled: (id: string) => void;
  /** After a refusal, the island answered `finish` without sending: its text still isn't saved. */
  onHeld: (id: string) => void;
  onIslandError: (message: string) => void;
  /** The frame loaded a document (a new render): any edit in the one before is gone. */
  onFrameLoad: () => void;
  bindChannel: (channel: FrameChannel | null) => void;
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
  /** Changes with each render that lands: each one loads a new document, even with the same html. */
  revision?: number;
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
  edits?: FrameEditHandlers;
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
  revision = 0,
  resolveId,
  selectedId,
  width,
  onSelect,
  onHover,
  onUndo,
  edits,
}: CanvasFrameProps) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(480);
  const frame = useMemo(() => {
    const n = newFrameNonce();
    return {
      nonce: n,
      revision,
      srcDoc: withCanvasScript(html, window.location.origin, n),
    };
  }, [html, revision]);

  // The nonce of the srcDoc whose document has fired `load`.
  const loadedNonce = useRef<string | null>(null);
  const latest = useRef({ resolveId, onSelect, onHover, onUndo, edits, frame });
  latest.current = { resolveId, onSelect, onHover, onUndo, edits, frame };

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
          cb.edits?.onCommit(m.id, m.runs);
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

  // On the element, not in an effect: a load that came before a passive effect ran would be missed.
  const onLoad = () => {
    loadedNonce.current = latest.current.frame.nonce;
    latest.current.edits?.onFrameLoad();
  };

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
