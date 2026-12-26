"use client";

import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import {
  type InlineRun,
  inlineRunsSchema,
} from "@wraps/template-engine/inline-schema";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { z } from "zod";
import {
  type ApiResult,
  type CanvasIssue,
  type CanvasTree,
  callEditor,
  canvasKeys,
  editorUrl,
  errorCodeOf,
  fetchTree,
  type KeepResult,
  keepResponseSchema,
  messageOf,
  opsResponseSchema,
  pathOf,
  renderResponseSchema,
  TreeError,
  undoResponseSchema,
} from "./canvas-api";
import type { FrameChannel, FrameEditHandlers } from "./canvas-frame";
import { ISLAND_PATH } from "./island/island-url";

/**
 * The visual canvas's draft session.
 *
 * Every edit stages into one draft per `turnId`, with no `commit`. Ops, undo,
 * keep and discard run through one serial queue, so a keep can never race an
 * op into a second draft under a turnId that was just kept.
 *
 * - The turnId is "open" from its first successful ops call until a keep or
 *   discard resolves. The tree and render are read with it only while open.
 * - The bundleHash sent is the last ops, undo or keep response's, or the
 *   tree's on load.
 * - An ops call that neither lands nor is refused (no answer, a 5xx, or a 200
 *   that doesn't parse) while no draft is open abandons its turnId (see
 *   `abandonTurn`).
 * - Node ids change after an edit (they hash literal props and are
 *   positional), so after each ops or undo call the tree is refetched inside
 *   the queue. Ids are re-mapped by index path only after this session's own
 *   setText / setProp / setStyle, which keep every block's path (see
 *   `adoptTree`). An edit targets the block selected when it was made.
 * - Undo pops the open draft's staged seqs; there is no undo after a keep.
 * - Auto-keep: 5 s idle, a view switch (`flush`), the page going hidden, and
 *   unmount or `pagehide` (a `keepalive` fetch with no body). A keep that got
 *   a 429 is retried once after 10 s; an edit or undo that lands replaces the
 *   retry with its own 5 s. An idle or retry timer that fires while the queue
 *   has work waits 5 s instead.
 * - Text edits: a block's rich text is edited in place by the island in the
 *   canvas frame, one session at a time. A session is pending from the edit
 *   request until the inline read lands (read inside the queue, with the
 *   turnId while the draft is open, and opened only if its bundleHash is the
 *   session's), then open. The frame's `commit` puts it in `saving` (one
 *   `setInline` aimed at the block the session opened on, not the
 *   selection). It ends only when that op lands (the frame is told `saved`)
 *   or the person presses Escape (`cancelled`). Any other outcome (the
 *   engine refused it, a conflict, a 429, a network error, a timeout) tells
 *   the frame `refused`: the island stays open with the person's text and
 *   the reason, and only Enter sends it again. While a session exists the
 *   frame is never replaced: renders, the idle keep and the tab-return
 *   refresh wait for it to end, and `edit` and `undo` are refused (a pending
 *   session is just dropped). `flush` asks an open session to finish and
 *   waits for the save; anything but `saved` makes it resolve false.
 *   Unmount and `pagehide` can't wait, so an edit not saved by then is lost,
 *   and so is one whose frame goes away (a new document, or the view stops
 *   showing the frame because the template can only be edited as code): the
 *   session ends at once, and a `flush` waiting on it resolves false.
 */

export const IDLE_KEEP_MS = 5000;
export const RENDER_DEBOUNCE_MS = 300;
export const KEEP_RETRY_MS = 10_000;
/** Waits before each retry of a render that failed while the frame is behind the tree. */
export const RENDER_RETRY_MS = [1000, 2000, 4000] as const;
/** Render and keep compile, so they get longer than other calls (`callEditor`'s default). */
export const SLOW_TIMEOUT_MS = 15_000;
/** How long ending a text edit waits for the frame's commit or cancel. */
export const FINISH_TIMEOUT_MS = 2000;

export const NOTICES = {
  refreshed: "Template changed, refreshed",
  droppedElsewhere:
    "Template changed elsewhere; your last unsaved edits were dropped",
  retrying: "Too many changes, retrying",
  blockChanged: "That block changed, edit not applied",
  treeUnknown:
    "Couldn't reload the template after that change; select the block again",
  waitForPreview: "Wait for the preview to update",
  editLost: "Your last text edit wasn't saved",
  finishText: "Finish the text edit first",
  fixText: "Fix the text or press Esc, then try again.",
} as const;

/** Shown while the template changed and its tree couldn't be read. */
const TREE_UNKNOWN: CanvasNotice = {
  tone: "error",
  message: NOTICES.treeUnknown,
};

/** Why a text edit wasn't saved, when nothing more specific is known (a timeout or a network error). */
export const COULDNT_SAVE = "Couldn't save";
/** A text edit's commit got a 409: the template changed under it. */
export const CHANGED_ELSEWHERE = "The template changed elsewhere";
/** A text edit's block isn't in the tree any more. */
const BLOCK_CHANGED = "That block changed elsewhere";
/** A text edit's commit hit the compile budget. */
const TOO_MANY_CHANGES = "Too many changes at once";
/** The open-drafts cap: other drafts of this template are open, and a keep of this one can't help. */
const TOO_MANY_DRAFTS = "Too many unsaved edits are open on this template";
/**
 * A 422 `invalid_op` naming no op (the template, or the template with the
 * runs in it, didn't parse or hash), or an op the op schema turned down.
 */
const CANT_TAKE_EDIT = "The template can't take this edit";

/**
 * Why an edit wasn't applied, and when a text edit's runs may be sent again
 * (Enter, after the refusal; see `saveText`):
 * - `resolves`: no tree that could hold other text was taken in, so whenever
 *   the block is still in the tree;
 * - `unchanged`: a changed tree was taken in, so only if the block still has
 *   the text the edit started from (see `textUnchanged`);
 * - `never`: no text can be saved until something else changes (the
 *   open-drafts cap).
 */
type Failure = { reason: string; retry: "resolves" | "unchanged" | "never" };

const failed = (
  reason: string,
  retry: Failure["retry"] = "resolves"
): Failure => ({ reason, retry });

/**
 * The ops that keep every block's index path: only after these is an id
 * re-mapped by path. A setInline rewrites one block's children: every id
 * outside the block, and the block's own, stay (the engine's corpus test
 * "setInline and node ids"); ids inside it may name other marks, so its
 * commit re-selects the block by path.
 */
const PATH_KEEPING_OPS = new Set([
  "setText",
  "setProp",
  "setStyle",
  "setInline",
]);

const keepsPaths = (ops: unknown[]) =>
  ops.every((op) =>
    PATH_KEEPING_OPS.has(String((op as { op?: unknown } | null)?.op))
  );

/** Same nodes in the same order: every id still names the block it named. */
function sameNodes(a: CanvasTree | null, b: CanvasTree): boolean {
  return (
    a !== null &&
    a.nodes.length === b.nodes.length &&
    a.nodes.every((n, i) => n.id === b.nodes[i]?.id)
  );
}

/**
 * Where the selection goes after an edit lands. Default: the node at the same
 * path. `block`: the block at `path`, unless a node outside it is selected
 * by then (ids inside a rewritten block may name other nodes).
 */
export type SelectAfter =
  | { kind: "same" }
  | { kind: "path"; path: string }
  | { kind: "block"; path: string }
  | { kind: "clear" };

export type CanvasEdit = { ops: unknown[]; select?: SelectAfter };

/**
 * Builds an edit when the queue reaches it; null skips it. `targetId` is the
 * block selected when the edit was made, followed through this session's own
 * path-keeping edits since; a later selection never moves it, and any other
 * change to the tree drops the edit (see `adoptTree`).
 */
export type EditBuilder = (ctx: {
  targetId: string | null;
  tree: CanvasTree;
}) => CanvasEdit | null;

/**
 * A queued edit's target, re-mapped in place as ids change; `dropped` once its
 * block can't be followed.
 */
type Target = {
  id: string | null;
  dropped: boolean;
};

export type EditOptions = {
  /**
   * The edit adds, removes or moves blocks (insert, remove, move,
   * setColumns), so it shifts its siblings' paths. While one is queued or in
   * flight, `edit` and `undo` refuse: an edit queued behind it would be
   * dropped once it lands anyway (see `adoptTree`).
   */
  structural?: boolean;
};

export type CanvasFrame = {
  /** The last good render; kept when a later render fails. */
  html: string | null;
  issues: CanvasIssue[];
  error: string | null;
  rendering: boolean;
  /** The frame shows an older tree's node ids (a render is due or failed). */
  stale: boolean;
  /**
   * Blocks moved since the frame's render (a structural edit, an undo or a
   * change from elsewhere): its ids and paths no longer name the blocks they
   * show, so clicks are dropped until a render of the current tree lands.
   */
  shifted: boolean;
  /** The last render failed and won't be retried on its own: the view offers Retry. */
  retryable: boolean;
};

export type CanvasNotice = { tone: "info" | "error"; message: string };

export type CanvasState = {
  tree: CanvasTree | null;
  treeError: string | null;
  selectedId: string | null;
  frame: CanvasFrame;
  notice: CanvasNotice | null;
  opError: string | null;
  canUndo: boolean;
  saving: boolean;
  /** A structural edit or an undo is queued or in flight: new edits are refused. */
  structuralPending: boolean;
  /**
   * Counts the trees in which blocks may have moved. Within a count, a path
   * names the same block, though its id changes when it is edited.
   */
  layoutRev: number;
  /** The template changed but its tree couldn't be read: `tree` is out of date. */
  treeStale: boolean;
  /** The text-edit session: pending while its read is out, then on `id` (the block); see `TextSession`. */
  textEdit: { phase: TextPhase; id: string | null } | null;
  /** The last text edit the read refused: the ids it was asked for and the block's reason. */
  inlineRefusal: { ids: string[]; reason: string } | null;
};

const INITIAL: CanvasState = {
  tree: null,
  treeError: null,
  selectedId: null,
  frame: {
    html: null,
    issues: [],
    error: null,
    rendering: false,
    stale: false,
    shifted: false,
    retryable: false,
  },
  notice: null,
  opError: null,
  canUndo: false,
  saving: false,
  structuralPending: false,
  layoutRev: 0,
  treeStale: false,
  textEdit: null,
  inlineRefusal: null,
};

type Options = {
  orgSlug: string;
  templateId: string;
  /**
   * After each successful keep, before the queue moves on. Resolving false
   * (the editor couldn't reload the kept template) makes the flush fail.
   */
  onKept?: (result: KeepResult) => Promise<boolean> | boolean;
  /** A keep found every change undone, and dropped the draft. */
  onNothingToKeep?: () => void;
  /**
   * A text edit that was refused at least once has ended: saved or
   * discarded (Escape), or `lost` with its frame or document.
   */
  onRefusedTextEnded?: (lost: boolean) => void;
};

/**
 * What a flush left unsaved:
 * - `saved`: nothing;
 * - `text`: a refused text edit, still open in the island with the person's
 *   text (it ends when they fix it or press Escape);
 * - `lost`: the text edit it waited on was lost with its frame;
 * - `keep`: the draft's keep didn't land (or its template didn't reload), or
 *   an edit it waited behind was dropped with its turn (see `abandonTurn`).
 */
export type FlushResult = "saved" | "text" | "lost" | "keep";

const newTurnId = () => crypto.randomUUID();

const OP_PREFIX = /^op \d+ \([^)]*\): /;
/** The route's own check of an op against the op schema: its text is the schema's, not for the person. */
const OP_SCHEMA = /^op \d+ is invalid: /;

/**
 * The engine's reason when it refused an op (422 `invalid_op` naming the op;
 * an `opIndex` of null is a request the route turned down, not the op).
 */
function refusalOf(r: ApiResult): string | null {
  if (r.status !== 422 || errorCodeOf(r.body) !== "invalid_op") {
    return null;
  }
  const { opIndex } = r.body as { opIndex?: unknown };
  if (typeof opIndex !== "number") {
    return null;
  }
  const message = messageOf(r.body) ?? "";
  if (OP_SCHEMA.test(message)) {
    return CANT_TAKE_EDIT;
  }
  return message.replace(OP_PREFIX, "") || "refused";
}

/** The API's inline read (`GET /v1/templates/:id/inline`). */
const inlineReadSchema = z.union([
  z.looseObject({
    ok: z.literal(true),
    bundleHash: z.string(),
    blockId: z.string(),
    runs: inlineRunsSchema,
    variables: z.array(z.string()),
    stringOnly: z.boolean(),
    plainOnly: z.boolean(),
    stringOnlyKeys: z.array(z.string()),
    // An API from before this field: no new mark is known to be string-only.
    newStringOnlyMarks: z.array(z.string()).default([]),
    keyNodeIds: z.record(z.string(), z.string()),
  }),
  z.looseObject({
    ok: z.literal(false),
    reason: z.string(),
    blockId: z.string().optional(),
  }),
]);

type InlineRead = Extract<z.infer<typeof inlineReadSchema>, { ok: true }>;

/**
 * - `pending`: the read is out; no island yet.
 * - `open`: the island is editing.
 * - `saving`: its commit's setInline is queued or in flight; the island is read-only.
 * - `refused`: the commit wasn't saved; the island is editing again with the reason.
 */
type TextPhase = "pending" | "open" | "saving" | "refused";

/** One text-edit session. */
type TextSession = {
  phase: TextPhase;
  /** The block, once open. */
  id: string | null;
  /** The block's runs the edit started from, once open. */
  runs: InlineRun[] | null;
  /** The bundleHash those runs were read at, or last found unchanged at (see `textUnchanged`). */
  hash?: string;
  /** Waiting for the session to save or end: true when nothing typed is left unsaved, false on a refusal. */
  waiters: Array<(saved: boolean) => void>;
  /** The wait for the frame's answer to `finish`, while one is out. */
  finishTimer?: ReturnType<typeof setTimeout>;
  /** The last refusal, once there was one: the finish timeout posts it again. */
  refused?: { reason: string; retry: boolean };
};

export function isTextField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return (
    target.isContentEditable ||
    target.tagName === "INPUT" ||
    target.tagName === "TEXTAREA" ||
    target.tagName === "SELECT"
  );
}

function remap(
  tree: CanvasTree,
  previous: string | null,
  after: SelectAfter = { kind: "same" }
): string | null {
  if (after.kind === "clear") {
    return null;
  }
  let path: string | null = null;
  if (after.kind === "path") {
    path = after.path;
  } else if (previous !== null) {
    path = pathOf(previous);
  }
  if (path === null) {
    return null;
  }
  return tree.nodes.find((n) => pathOf(n.id) === path)?.id ?? null;
}

/** The session behind the hook: plain closures over refs, so it outlives renders. */
function createSession(queryClient: QueryClient, initial: Options) {
  let opts = initial;
  let state = INITIAL;
  const listeners = new Set<() => void>();
  // Counts the failure messages shown, for `undo`.
  let opFailures = 0;
  const set = (patch: Partial<CanvasState>) => {
    if (patch.opError) {
      opFailures += 1;
    }
    state = { ...state, ...patch };
    for (const l of listeners) {
      l();
    }
  };

  let turnId = newTurnId();
  let open = false;
  // Counts the turns abandoned (see `abandonTurn`), for `flush`.
  let abandonedTurns = 0;
  let seqs: number[] = [];
  let bundleHash: string | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  let pending = 0;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let renderTimer: ReturnType<typeof setTimeout> | undefined;
  let treeRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let treeRetries = 0;
  let keepRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let keepRetried = false;
  let renderRev = 0;
  // Bumped on every adopted tree: a render that started before it shows an older tree.
  let treeRev = 0;
  // Automatic retries of a failed render since the last good one or adopted tree.
  let renderFailures = 0;
  let disposed = false;
  const pendingTargets = new Set<Target>();
  let structural = 0;
  let text: TextSession | null = null;
  // Held while a text session is pending, open, saving or refused; run when it ends.
  let renderDue = false;
  let visibleDue = false;
  let channel: FrameChannel | null = null;

  /** Takes back "wait for the preview" once nothing is left to wait for. */
  function previewCaughtUp() {
    const { frame, notice, structuralPending } = state;
    if (
      notice?.message === NOTICES.waitForPreview &&
      !(frame.stale || frame.shifted || structuralPending)
    ) {
      set({ notice: null });
    }
  }

  /** Queues a task that may shift paths; edits are refused until it settles. */
  function enqueueStructural(task: () => Promise<void>): Promise<void> {
    structural += 1;
    set({ structuralPending: true });
    return enqueue(async () => {
      try {
        await task();
      } finally {
        structural -= 1;
        if (structural === 0) {
          set({ structuralPending: false });
        }
      }
    });
  }

  const url = (path: string) => editorUrl(opts.orgSlug, opts.templateId, path);

  /**
   * Runs `task` after everything queued. With `now`, an idle queue starts it
   * synchronously, so its fetch begins inside the caller's event handler
   * (pagehide: promise continuations after it aren't reliable).
   */
  function enqueue<T>(task: () => Promise<T>, now = false): Promise<T> {
    pending += 1;
    const run = now && pending === 1 ? task() : queue.then(task);
    queue = run
      .catch(() => null)
      .finally(() => {
        pending -= 1;
      });
    return run;
  }

  function endTurn() {
    open = false;
    seqs = [];
    turnId = newTurnId();
    clearTimeout(idleTimer);
    set({ canUndo: false });
  }

  /**
   * For an ops call whose outcome is unknown, with no draft open: the draft
   * the API may hold under this turnId has only that edit, which is reported
   * as not applied, and its hash never reached us, so every later op would get
   * a 409. The next edit starts a new turn, and the old draft is discarded
   * without waiting, so a dead connection holds nothing up. A DELETE that
   * misses (no connection, or ahead of an op still short of the template's
   * lock) leaves the draft to the API's idle-draft reaper, which saves it if
   * the template hasn't changed since. An editor that has gone told nobody the
   * edit failed, so it leaves the draft to the reaper too.
   */
  function abandonTurn() {
    if (open || disposed) {
      return;
    }
    const abandoned = turnId;
    abandonedTurns += 1;
    endTurn();
    callEditor(url(`/drafts/${encodeURIComponent(abandoned)}`), {
      method: "DELETE",
    });
  }

  function armIdleKeep() {
    clearTimeout(idleTimer);
    if (disposed || text) {
      return;
    }
    // What was just applied gets its own 5 s of Undo, not what is left of a 429's wait.
    clearTimeout(keepRetryTimer);
    idleTimer = setTimeout(() => {
      // A keep queued behind an edit or undo would save it as soon as it
      // lands, and take Undo with it.
      if (pending > 0) {
        armIdleKeep();
        return;
      }
      keep();
    }, IDLE_KEEP_MS);
  }

  /**
   * Reads the tree (with the turnId only while the draft is open) and adopts
   * it (`adoptTree`). `adoptHash` takes its bundleHash: on load and after a
   * conflict, never after this session's own ops or undo, whose responses
   * already carry the hash. `keepPaths` only after this session's own
   * path-keeping edit.
   */
  async function refreshTree({
    adoptHash,
    keepPaths = false,
    after,
    afterOp = false,
  }: {
    adoptHash: boolean;
    keepPaths?: boolean;
    after?: SelectAfter;
    /**
     * Read after this session's own op or undo landed, or after its draft was
     * dropped: ids held before it may name other blocks now.
     */
    afterOp?: boolean;
  }): Promise<CanvasTree | null> {
    const readTurn = open ? turnId : null;
    let tree: CanvasTree;
    try {
      tree = await queryClient.fetchQuery({
        queryKey: canvasKeys.tree(opts.orgSlug, opts.templateId, readTurn),
        queryFn: () => fetchTree(opts.orgSlug, opts.templateId, readTurn),
        staleTime: 0,
        retry: false,
      });
    } catch (err) {
      if (err instanceof TreeError && err.status === 404 && readTurn) {
        // The draft is gone (kept or discarded elsewhere): read the template.
        // The edit's hint named a block in the draft, so it is not passed on.
        endTurn();
        return refreshTree({ adoptHash: true, afterOp });
      }
      set({
        treeError:
          err instanceof Error ? err.message : "Couldn't load the template",
      });
      if (afterOp) {
        treeUnknown();
      }
      return null;
    }
    if (adoptHash) {
      bundleHash = tree.bundleHash;
    }
    adoptTree(tree, { keepPaths, after, afterOp });
    return tree;
  }

  /**
   * Adopts a new tree and re-points pending edits and the selection at it.
   *
   * Only this session's own setText / setProp / setStyle keep every block's
   * path, so only then is an id re-mapped by path. Any other new tree (an
   * insert, remove, move, undo, or a change from elsewhere) is taken as is:
   * - a pending edit's target is dropped unless the tree is unchanged. A
   *   path can name another block now, and so can an id: it is the path plus
   *   a hash of the tag and literal props only, so a block that moves into
   *   the place with the same tag and props (a section with other children)
   *   takes it;
   * - the selection clears unless the tree is unchanged, for the same
   *   reason: a look-alike at its path would carry its id;
   * - the frame is marked shifted.
   * An explicit `after` (this session's own insert or move) places the selection.
   */
  function adoptTree(
    tree: CanvasTree,
    {
      keepPaths,
      after,
      afterOp,
    }: { keepPaths: boolean; after?: SelectAfter; afterOp: boolean }
  ) {
    clearTimeout(treeRetryTimer);
    treeRetries = 0;
    const unchanged = sameNodes(state.tree, tree);
    for (const target of pendingTargets) {
      if (keepPaths) {
        const had = target.id !== null;
        target.id = remap(tree, target.id);
        target.dropped ||= had && target.id === null;
      } else if (!unchanged && target.id !== null) {
        target.id = null;
        target.dropped = true;
      }
    }
    let selectedId: string | null;
    const selected =
      state.selectedId === null ? null : pathOf(state.selectedId);
    if (
      after?.kind === "block" &&
      (selected === null ||
        selected === after.path ||
        selected.startsWith(`${after.path}.`))
    ) {
      selectedId = remap(tree, null, { kind: "path", path: after.path });
    } else if (after && after.kind !== "same" && after.kind !== "block") {
      selectedId = remap(tree, null, after);
    } else if (keepPaths) {
      selectedId = remap(tree, state.selectedId);
    } else {
      selectedId = unchanged ? state.selectedId : null;
    }
    const shifted = !(keepPaths || unchanged);
    // Also an own move or undo that reads unchanged (two look-alike blocks
    // swapped, or a draft thrown away), and the first read after one that
    // failed, whatever it follows.
    const relaid = shifted || state.treeStale || (afterOp && !keepPaths);
    if (!unchanged) {
      treeRev += 1;
      renderFailures = 0;
    }
    set({
      tree,
      treeError: null,
      ...(state.notice?.message === NOTICES.treeUnknown
        ? { notice: null }
        : {}),
      selectedId,
      treeStale: false,
      ...(relaid ? { layoutRev: state.layoutRev + 1 } : {}),
      ...(shifted ? { frame: { ...state.frame, shifted: true } } : {}),
    });
    if (shifted && state.frame.html !== null) {
      scheduleRender(0);
    }
  }

  /**
   * The template changed (this session's op or undo landed) but its tree
   * couldn't be read: every id held may now name another block. Treated like
   * an adoption that doesn't keep paths: pending edits drop, the selection
   * clears, and frame clicks wait for a render of the current template. The
   * tree is read again after 1 s, 2 s and 4 s (`RENDER_RETRY_MS`); a read
   * that lands is adopted and clears the notice. After the last try the
   * notice stays, and a tab return or Undo recovers.
   */
  function treeUnknown() {
    for (const target of pendingTargets) {
      target.id = null;
      target.dropped = true;
    }
    treeRev += 1;
    renderFailures = 0;
    set({
      selectedId: null,
      treeStale: true,
      frame: { ...state.frame, shifted: true },
      notice: TREE_UNKNOWN,
    });
    treeRetries = 0;
    scheduleTreeRetry();
  }

  function scheduleTreeRetry() {
    clearTimeout(treeRetryTimer);
    const delay = RENDER_RETRY_MS[treeRetries];
    if (disposed || delay === undefined) {
      return;
    }
    treeRetries += 1;
    treeRetryTimer = setTimeout(() => {
      enqueue(async () => {
        if (disposed) {
          return;
        }
        // adoptTree clears the timer and the count; a failed read tries again.
        // With no draft open the read is the template's, so its hash is adopted.
        if ((await refreshTree({ adoptHash: !open })) === null) {
          scheduleTreeRetry();
        }
      });
    }, delay);
  }

  /**
   * A render still out shows the blocks as they were before this session's op
   * or undo, and must not count as current. A new tree can't say so: two
   * look-alikes that swap leave every id as it was. Not for `ops` that move no
   * block. Only for a caller that goes on to `scheduleRender`.
   */
  function outdateRenders(ops?: unknown[]) {
    if (!(ops && keepsPaths(ops))) {
      treeRev += 1;
    }
  }

  function scheduleRender(delay = RENDER_DEBOUNCE_MS) {
    clearTimeout(renderTimer);
    if (disposed) {
      return;
    }
    if (text) {
      // A render replaces the frame, and the island in it.
      renderDue = true;
      return;
    }
    if (!state.frame.stale) {
      set({ frame: { ...state.frame, stale: true } });
    }
    renderTimer = setTimeout(() => {
      render(false);
    }, delay);
  }

  async function render(retried: boolean) {
    if (disposed) {
      return;
    }
    renderRev += 1;
    const rev = renderRev;
    const startTree = treeRev;
    const readTurn = open ? turnId : null;
    set({ frame: { ...state.frame, rendering: true, retryable: false } });
    const r = await callEditor(url("/render"), {
      method: "POST",
      body: { nodeIds: true, ...(readTurn ? { turnId: readTurn } : {}) },
      timeoutMs: SLOW_TIMEOUT_MS,
    });
    if (rev !== renderRev || disposed) {
      return;
    }
    if (r.status === 200) {
      const parsed = renderResponseSchema.safeParse(r.body);
      if (parsed.success && parsed.data.html !== "") {
        // A tree adopted while this render was out may differ from what it shows.
        const current = startTree === treeRev;
        renderFailures = 0;
        set({
          frame: {
            html: parsed.data.html,
            issues: parsed.data.issues,
            error: null,
            rendering: false,
            stale: current ? false : state.frame.stale,
            shifted: current ? false : state.frame.shifted,
            retryable: false,
          },
        });
        if (current) {
          previewCaughtUp();
        }
        return;
      }
      renderFailed(
        "The template didn't render",
        parsed.success ? parsed.data.issues : []
      );
      return;
    }
    if (r.status === 429) {
      // The compile budget is shared with keeps: keep the last good frame
      // and try again once it allows.
      set({
        frame: {
          ...state.frame,
          error: "Too many renders; the preview will refresh shortly",
          rendering: false,
        },
      });
      scheduleRender(r.retryAfterMs ?? KEEP_RETRY_MS);
      return;
    }
    if (r.status === 404 && readTurn && !retried) {
      // The draft was kept between scheduling and sending.
      return render(true);
    }
    renderFailed(
      messageOf(r.body) ?? "The preview couldn't render",
      state.frame.issues
    );
  }

  /**
   * A render failed (not a 429, which waits for the budget). While the frame
   * is behind the tree, clicks on it are dropped or re-mapped, so it is
   * retried after 1 s, 2 s and 4 s. After the last try `shifted` stays set
   * (a frame from before blocks moved must not name look-alike blocks by
   * id) and the view offers Retry; only a render that lands clears it. A
   * stale frame that is not shifted takes clicks again.
   */
  function renderFailed(error: string, issues: CanvasIssue[]) {
    const behind = state.frame.stale || state.frame.shifted;
    const delay = RENDER_RETRY_MS[renderFailures];
    if (behind && delay !== undefined) {
      renderFailures += 1;
      set({ frame: { ...state.frame, issues, error, rendering: false } });
      scheduleRender(delay);
      return;
    }
    renderFailures = 0;
    set({
      frame: {
        ...state.frame,
        issues,
        error,
        rendering: false,
        retryable: true,
      },
    });
  }

  /**
   * Reads the template once the draft is dropped or found gone, and renders:
   * the frame showed the draft, and after a failed read it takes no click
   * until a render lands.
   */
  async function readAfterDraft() {
    await refreshTree({ adoptHash: true, afterOp: true });
    scheduleRender(0);
  }

  async function discardTask(keepalive: boolean) {
    const r = await callEditor(url(`/drafts/${encodeURIComponent(turnId)}`), {
      method: "DELETE",
      keepalive,
    });
    endTurn();
    return r;
  }

  /**
   * Keeps the open draft. Resolves true when nothing is left unsaved: no
   * draft, every change undone, the keep landed, or the draft is already
   * gone (404). False when the person's edits didn't land: a conflict that
   * dropped them, a 429 or any other failure.
   */
  async function keepTask(keepalive: boolean): Promise<boolean> {
    clearTimeout(idleTimer);
    clearTimeout(keepRetryTimer);
    if (!open) {
      return true;
    }
    if (seqs.length === 0) {
      // Every change was undone: there is nothing to keep.
      await discardTask(keepalive);
      opts.onNothingToKeep?.();
      if (!(keepalive || disposed)) {
        await readAfterDraft();
      }
      return true;
    }
    set({ saving: true });
    try {
      const r = await callEditor(
        url(`/drafts/${encodeURIComponent(turnId)}/keep`),
        { method: "POST", keepalive, timeoutMs: SLOW_TIMEOUT_MS }
      );
      return await afterKeep(r, keepalive);
    } finally {
      set({ saving: false });
    }
  }

  async function afterKeep(r: ApiResult, keepalive: boolean): Promise<boolean> {
    if (r.status === 200) {
      const parsed = keepResponseSchema.safeParse(r.body);
      endTurn();
      keepRetried = false;
      if (parsed.success) {
        bundleHash = parsed.data.bundleHash;
        // The kept source is the draft's: same nodes, new hash.
        if (state.tree) {
          queryClient.setQueryData(
            canvasKeys.tree(opts.orgSlug, opts.templateId, null),
            { ...state.tree, bundleHash: parsed.data.bundleHash }
          );
        }
        // "Your last text edit wasn't saved" outlives the idle keep that follows
        // it, and a tree still unread keeps saying why it is out of date.
        if (state.notice?.message !== NOTICES.editLost) {
          set({ notice: state.treeStale ? TREE_UNKNOWN : null });
        }
        return (await opts.onKept?.(parsed.data)) !== false;
      }
      return true;
    }
    if (r.status === 409) {
      // Someone committed since the draft opened: the draft can never be
      // kept. Drop it and carry on from the template as it is now.
      await discardTask(keepalive);
      if (!(keepalive || disposed)) {
        await readAfterDraft();
      }
      set({ notice: { tone: "error", message: NOTICES.droppedElsewhere } });
      return false;
    }
    if (r.status === 429) {
      if (keepRetried) {
        set({
          notice: {
            tone: "error",
            message:
              "Couldn't save your changes: too many changes. They save on your next edit.",
          },
        });
        keepRetried = false;
        return false;
      }
      keepRetried = true;
      set({ notice: { tone: "info", message: NOTICES.retrying } });
      if (!disposed) {
        keepRetryTimer = setTimeout(() => {
          // As the idle keep: an edit or undo still out keeps its Undo.
          if (pending > 0) {
            armIdleKeep();
            return;
          }
          keep();
        }, KEEP_RETRY_MS);
      }
      return false;
    }
    if (r.status === 404) {
      endTurn();
      if (!(keepalive || disposed)) {
        await readAfterDraft();
      }
      return true;
    }
    set({
      notice: {
        tone: "error",
        message: messageOf(r.body) ?? "Couldn't save your changes",
      },
    });
    return false;
  }

  /**
   * Resolves null when the edit was applied, else why it wasn't. A `quiet`
   * edit (a text edit's commit, whose island shows the reason) sets no
   * notice or opError for its own failure.
   */
  async function editTask(
    build: EditBuilder,
    target: Target,
    retried: boolean,
    quiet = false
  ): Promise<Failure | null> {
    if (target.dropped) {
      if (!quiet) {
        set({ notice: { tone: "error", message: NOTICES.blockChanged } });
      }
      // Dropped because a changed tree was taken in (see `adoptTree`).
      return failed(BLOCK_CHANGED, "unchanged");
    }
    const tree = state.tree;
    if (!tree || tree.rootId === null || bundleHash === null) {
      return failed(COULDNT_SAVE);
    }
    const edit = build({ targetId: target.id, tree });
    if (!edit) {
      return failed(BLOCK_CHANGED);
    }
    const sentTurn = turnId;
    const r = await callEditor(url("/ops"), {
      method: "POST",
      body: { ops: edit.ops, bundleHash, turnId: sentTurn, client: "canvas" },
    });
    if (r.status === 200) {
      const parsed = opsResponseSchema.safeParse(r.body);
      if (!parsed.success) {
        if (!quiet) {
          set({
            opError: open
              ? "The change was applied but the response didn't parse"
              : "Couldn't apply the change",
          });
        }
        abandonTurn();
        const held = bundleHash;
        outdateRenders(edit.ops);
        const tree = await refreshTree({ adoptHash: true, afterOp: true });
        scheduleRender();
        // Still a refusal: `open` and `seqs` don't move on a reply not understood.
        // A moved tree may hold the op (or other text): retry only over unchanged text.
        return failed(
          COULDNT_SAVE,
          tree !== null && tree.bundleHash !== held ? "unchanged" : "resolves"
        );
      }
      open = true;
      seqs.push(parsed.data.seq);
      bundleHash = parsed.data.bundleHash;
      set({ canUndo: true, notice: null });
      outdateRenders(edit.ops);
      await refreshTree({
        adoptHash: false,
        keepPaths: keepsPaths(edit.ops),
        after: edit.select,
        afterOp: true,
      });
      scheduleRender();
      armIdleKeep();
      return null;
    }
    if (r.status === 409) {
      const refreshed = await refreshTree({ adoptHash: true });
      if (!quiet) {
        set({ notice: { tone: "info", message: NOTICES.refreshed } });
      }
      // With no tree read, the hash held is the old one: sending again
      // 409s again and re-reads, so it can't land over another change.
      return refreshed
        ? failed(CHANGED_ELSEWHERE, "unchanged")
        : failed(COULDNT_SAVE);
    }
    // A full draft: keep it, then retry under the new turnId. With no open
    // draft (or once kept) the limit is the open-drafts cap, and a keep can't
    // help. Only when the keep itself landed: a keep 409 dropped the draft's
    // edits.
    const draftLimit =
      r.status === 422 && errorCodeOf(r.body) === "draft_limit";
    const draftCap = draftLimit && (retried || !open);
    if (draftLimit && !draftCap && (await keepTask(false)) && !open) {
      return editTask(build, target, true, quiet);
    }
    // No answer (a timeout or a network failure) or a 5xx doesn't prove the op
    // wasn't applied: the server may have staged it. With a draft open, the
    // bundleHash wasn't moved on, so the next ops call 409s, the draft is read
    // and the tree is taken as changed (queued edits drop). With none open,
    // that read would be of the saved template, and every later op would 409.
    if (r.status === 0 || r.status >= 500) {
      abandonTurn();
    }
    const message = messageOf(r.body);
    if (!quiet) {
      set({ opError: message ?? "Couldn't apply the change" });
    }
    // A text edit's island shows only reasons written for the person: the
    // engine's refusal of the runs, or one of these.
    const refusal = refusalOf(r);
    if (refusal !== null) {
      return failed(refusal);
    }
    if (draftCap) {
      return failed(TOO_MANY_DRAFTS, "never");
    }
    if (r.status === 422 && errorCodeOf(r.body) === "invalid_op") {
      // Other text may go in, so the person may fix the text and send again.
      return failed(CANT_TAKE_EDIT);
    }
    if (r.status === 429) {
      return failed(TOO_MANY_CHANGES);
    }
    // A keep that 409ed took in a changed tree and dropped the target.
    return failed(COULDNT_SAVE, target.dropped ? "unchanged" : "resolves");
  }

  /** Trusts the API's `lastSeq`: every seq above it is no longer staged. */
  function trimSeqs(last: number | null) {
    seqs = last === null ? [] : seqs.filter((s) => s <= last);
    set({ canUndo: seqs.length > 0 });
  }

  async function afterUndo(r: ApiResult, seen: number) {
    const parsed = undoResponseSchema.safeParse(r.body);
    if (!parsed.success) {
      return;
    }
    // What showed at the click is done with. A newer failure, from an edit
    // queued ahead of this Undo, stays.
    if (opFailures === seen) {
      set({ opError: null });
    }
    trimSeqs(parsed.data.lastSeq);
    bundleHash = parsed.data.bundleHash;
    outdateRenders();
    await refreshTree({ adoptHash: false, afterOp: true });
    scheduleRender();
    armIdleKeep();
  }

  async function undoTask(seen: number) {
    const top = seqs.at(-1);
    if (!open || top === undefined) {
      return;
    }
    const r = await callEditor(
      url(`/drafts/${encodeURIComponent(turnId)}/undo`),
      { method: "POST", body: { seq: top } }
    );
    if (r.status === 200) {
      await afterUndo(r, seen);
      return;
    }
    if (r.status === 409) {
      // not_last: the draft's newest staged seq is `lastSeq`.
      const last = (r.body as { lastSeq?: unknown } | null)?.lastSeq;
      if (typeof last === "number" || last === null) {
        trimSeqs(last);
      }
      return;
    }
    if (r.status === 404) {
      endTurn();
      await readAfterDraft();
      return;
    }
    set({ opError: messageOf(r.body) ?? "Couldn't undo" });
  }

  // ---- text edits ----------------------------------------------------------

  /**
   * The frame is behind the tree, about to be replaced, or its current
   * document hasn't loaded yet (that load would end a session opened before
   * it): its ids can't be trusted for a session.
   */
  const frameBusy = () =>
    state.frame.stale ||
    state.frame.shifted ||
    state.frame.rendering ||
    state.frame.html === null ||
    !channel?.ready();

  function startText(): TextSession {
    const session: TextSession = {
      phase: "pending",
      id: null,
      runs: null,
      waiters: [],
    };
    text = session;
    clearTimeout(idleTimer);
    clearTimeout(keepRetryTimer);
    set({ textEdit: { phase: "pending", id: null }, inlineRefusal: null });
    return session;
  }

  /** Tells whoever waits on the session (see `finishText`). */
  function settle(session: TextSession, saved: boolean) {
    clearTimeout(session.finishTimer);
    session.finishTimer = undefined;
    for (const wake of session.waiters.splice(0)) {
      wake(saved);
    }
  }

  /**
   * Ends the session: wakes whoever waits for it (told it saved unless the
   * edit was `lost`), then runs what it held.
   */
  function endText(lost = false) {
    const session = text;
    text = null;
    set({ textEdit: null });
    if (session) {
      settle(session, !lost);
      if (session.refused) {
        opts.onRefusedTextEnded?.(lost);
      }
    }
    if (renderDue) {
      renderDue = false;
      scheduleRender(0);
    }
    if (visibleDue) {
      visibleDue = false;
      refreshVisible();
    }
    if (open) {
      armIdleKeep();
    }
  }

  /**
   * The session's commit wasn't saved: the island goes back to editing with
   * the person's text and `reason`. Enter sends it again only with `retry`
   * (see `Failure`); either way Escape discards it.
   */
  function refuseText(
    session: TextSession,
    reason: string,
    retry: boolean,
    seq?: number
  ) {
    session.phase = "refused";
    session.refused = { reason, retry };
    set({ textEdit: { phase: "refused", id: session.id } });
    if (session.id !== null) {
      channel?.post({
        type: "wraps-canvas:refused",
        id: session.id,
        reason,
        retry,
        ...(seq === undefined ? {} : { seq }),
      });
    }
    settle(session, false);
  }

  /**
   * The island is gone with its document or its frame: the session ends as
   * lost. One that is saving says so only if its save fails (see `saveText`).
   */
  function loseText() {
    const session = text;
    if (!session) {
      return;
    }
    endText(true);
    if (session.phase === "open" || session.phase === "refused") {
      set({ notice: { tone: "error", message: NOTICES.editLost } });
    }
  }

  /** The block's text around `nodeId`, in the open draft when there is one. */
  function readInline(nodeId: string) {
    const readTurn = open ? turnId : null;
    const q = new URLSearchParams({
      nodeId,
      ...(readTurn ? { turnId: readTurn } : {}),
    });
    return callEditor(url(`/inline?${q}`), { method: "GET" });
  }

  /**
   * After a changed tree was taken in: whether the session's block still has
   * the text the edit started from, at the bundleHash now held. Only then may
   * the edit be sent; a block's id covers its tag and literal props, not its
   * text, so another editor may have changed the text under the same id.
   * When it has, the session's hash moves to the one held now. Null when the
   * block's text couldn't be read.
   */
  async function textUnchanged(
    session: TextSession,
    id: string
  ): Promise<boolean | null> {
    if (!state.tree?.nodes.some((n) => n.id === id)) {
      return false;
    }
    const r = await readInline(id);
    const parsed = inlineReadSchema.safeParse(r.status === 200 ? r.body : null);
    if (!parsed.success) {
      return null;
    }
    const read = parsed.data.ok ? parsed.data : null;
    const same =
      read !== null &&
      read.blockId === id &&
      read.bundleHash === bundleHash &&
      JSON.stringify(read.runs) === JSON.stringify(session.runs);
    if (same) {
      session.hash = read.bundleHash;
    }
    return same;
  }

  async function openText(session: TextSession, requested: string) {
    if (text !== session || disposed) {
      return;
    }
    const r = await readInline(requested);
    if (text !== session) {
      return;
    }
    if (r.status !== 200) {
      endText();
      set({
        notice: {
          tone: "error",
          message: messageOf(r.body) ?? "Couldn't read that block's text",
        },
      });
      return;
    }
    const parsed = inlineReadSchema.safeParse(r.body);
    if (!parsed.success) {
      endText();
      set({
        notice: { tone: "error", message: "That block's text didn't parse" },
      });
      return;
    }
    const read = parsed.data;
    if (!read.ok) {
      endText();
      set({
        inlineRefusal: {
          ids: read.blockId ? [requested, read.blockId] : [requested],
          reason: read.reason,
        },
      });
      return;
    }
    if (read.bundleHash !== bundleHash) {
      // The template moved under the read: catch up, and let the person try again.
      endText();
      await catchUp();
      return;
    }
    openOn(session, read);
  }

  async function catchUp() {
    const before = state.tree?.bundleHash;
    const tree = await refreshTree({ adoptHash: true });
    if (tree && tree.bundleHash !== before) {
      scheduleRender(0);
    }
    set({ notice: { tone: "info", message: NOTICES.refreshed } });
  }

  /**
   * Opens the island on the read's block. Refused while the frame can't be
   * trusted for a session (see `frameBusy`).
   */
  function openOn(session: TextSession, read: InlineRead) {
    if (frameBusy() || !channel) {
      endText();
      set({ notice: { tone: "info", message: NOTICES.waitForPreview } });
      return;
    }
    session.phase = "open";
    session.id = read.blockId;
    session.runs = read.runs;
    session.hash = read.bundleHash;
    set({ textEdit: { phase: "open", id: read.blockId } });
    channel.focus();
    channel.post({
      type: "wraps-canvas:edit",
      id: read.blockId,
      runs: read.runs,
      variables: read.variables,
      stringOnly: read.stringOnly,
      plainOnly: read.plainOnly,
      stringOnlyKeys: read.stringOnlyKeys,
      newStringOnlyMarks: read.newStringOnlyMarks,
      keyNodeIds: read.keyNodeIds,
      islandUrl: `${window.location.origin}${ISLAND_PATH}`,
    });
  }

  /** Whether a frame message names the open session's block. */
  const isOpen = (id: string) =>
    text !== null && text.phase === "open" && text.id === id;

  /**
   * Waits for the session to save or end. An open or refused one is asked to
   * finish: the island commits changed runs (then this waits for the save),
   * cancels unchanged ones, and after a refusal answers `held` for runs it
   * won't send again. A pending one is dropped, so no session opens after.
   * Resolves true when nothing typed is left unsaved, false when the island
   * stays open with text that isn't saved. When the frame doesn't answer
   * `finish` within `FINISH_TIMEOUT_MS`, an open session is refused with
   * "Couldn't save", and a refused one is refused again as it was: the island
   * may be read-only, waiting on a commit that never got here.
   */
  function finishText(): Promise<boolean> {
    const session = text;
    if (!session) {
      return Promise.resolve(true);
    }
    if (session.phase === "pending") {
      endText();
      return Promise.resolve(true);
    }
    const outcome = new Promise<boolean>((resolve) => {
      session.waiters.push(resolve);
    });
    if (session.phase !== "saving" && session.finishTimer === undefined) {
      session.finishTimer = setTimeout(() => {
        session.finishTimer = undefined;
        if (text !== session || session.phase === "saving") {
          return;
        }
        const { reason, retry } = session.refused ?? {
          reason: COULDNT_SAVE,
          retry: true,
        };
        refuseText(session, reason, retry);
      }, FINISH_TIMEOUT_MS);
      channel?.post({ type: "wraps-canvas:finish" });
    }
    return outcome;
  }

  /** A session the island is showing (open, saving or refused): edits and undo wait for it. */
  const textLocked = () => text !== null && text.phase !== "pending";

  /**
   * Sends the session's commit as one `setInline` on its block. It ends the
   * session only once the op lands; any other outcome refuses it (see
   * `refuseText`). Settled inside the queued task, so a keep queued after the
   * commit runs only once the session's outcome is known.
   */
  function saveText(
    session: TextSession,
    id: string,
    runs: InlineRun[],
    seq: number
  ) {
    clearTimeout(session.finishTimer);
    session.finishTimer = undefined;
    session.phase = "saving";
    set({ textEdit: { phase: "saving", id } });
    const target: Target = {
      id,
      // A block that isn't in the tree any more can't be followed.
      dropped: !state.tree?.nodes.some((n) => n.id === id),
    };
    pendingTargets.add(target);
    const build: EditBuilder = ({ targetId }) =>
      targetId === null
        ? null
        : {
            ops: [{ op: "setInline", id: targetId, runs }],
            // Decided when it lands: the person may select another block while it saves.
            select: { kind: "block", path: pathOf(targetId) },
          };
    enqueue(async () => {
      let failure: Failure | null = failed(COULDNT_SAVE);
      // After a changed tree was taken in, whether the block's text is still the session's.
      let unchanged = false;
      try {
        // A changed tree taken in since the text was read (a keep's or a
        // retry's conflict): send only over the text the edit started from.
        if (!target.dropped && session.hash !== bundleHash) {
          const same = await textUnchanged(session, id);
          if (same !== true) {
            // Unread, the hash stays put, so the next Enter compares again.
            failure =
              same === null
                ? failed(COULDNT_SAVE)
                : failed(CHANGED_ELSEWHERE, "unchanged");
            return;
          }
        }
        failure = await editTask(build, target, false, true);
        if (failure?.retry === "unchanged" && text === session) {
          unchanged = (await textUnchanged(session, id)) === true;
        }
      } finally {
        pendingTargets.delete(target);
        if (text !== session) {
          // The session ended without its outcome (its frame went away).
          if (failure !== null) {
            set({ notice: { tone: "error", message: NOTICES.editLost } });
          }
        } else if (failure === null) {
          channel?.post({ type: "wraps-canvas:saved", id, seq });
          endText();
        } else {
          const retry = {
            resolves: state.tree?.nodes.some((n) => n.id === id) ?? false,
            unchanged,
            never: false,
          }[failure.retry];
          refuseText(session, failure.reason, retry, seq);
        }
      }
    });
  }

  function refreshVisible(): Promise<void> {
    if (text) {
      visibleDue = true;
      return Promise.resolve();
    }
    return enqueue(async () => {
      if (disposed) {
        return;
      }
      const before = state.tree?.bundleHash;
      const tree = await refreshTree({ adoptHash: true });
      if (tree && tree.bundleHash !== before) {
        scheduleRender(0);
      }
    });
  }

  function load(): Promise<void> {
    return enqueue(async () => {
      // Queued, so the editor may have gone. Its read would join the query the
      // next editor shares, and revive a retry that leaving had cancelled.
      if (disposed) {
        return;
      }
      const tree = await refreshTree({ adoptHash: true });
      if (tree && tree.rootId !== null && !tree.codeOnly) {
        scheduleRender(0);
      }
    });
  }

  function keep(keepalive = false): Promise<void> {
    return enqueue(async () => {
      await keepTask(keepalive);
    }, keepalive);
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setOptions(next: Options) {
      opts = next;
    },
    load,
    /** Reads the tree again when the last read failed and left none. */
    rereadFailedTree() {
      if (state.tree === null && state.treeError !== null) {
        // Back to the loader: the error no longer says what is there.
        set({ treeError: null });
        load();
      }
    },
    select(id: string | null) {
      set({ selectedId: id });
    },
    /**
     * Queues an edit of the block selected now (see `EditBuilder`). Resolves
     * whether it was applied: false at once when refused (a text edit is
     * open, saving or refused, or a structural edit or an undo is pending,
     * and nothing is queued), or later when it was dropped or failed.
     */
    edit(build: EditBuilder, options: EditOptions = {}): Promise<boolean> {
      if (textLocked()) {
        set({ notice: { tone: "info", message: NOTICES.finishText } });
        return Promise.resolve(false);
      }
      if (structural > 0) {
        return Promise.resolve(false);
      }
      if (text) {
        // Pending: no island yet, so nothing typed is dropped.
        endText();
      }
      // Cleared as the person acts, not when a queued task starts: that would
      // wipe the message of the task before it unseen.
      set({ opError: null });
      const target: Target = { id: state.selectedId, dropped: false };
      pendingTargets.add(target);
      let applied = false;
      const task = async () => {
        try {
          applied = (await editTask(build, target, false)) === null;
        } finally {
          pendingTargets.delete(target);
        }
      };
      const run = options.structural ? enqueueStructural(task) : enqueue(task);
      return run.then(() => applied);
    },
    /**
     * An undo can take back an insert, remove or move, so it counts as
     * structural; refused while another structural change is pending, or
     * while a text edit is open, saving or refused.
     */
    undo(): Promise<void> {
      if (textLocked()) {
        set({ notice: { tone: "info", message: NOTICES.finishText } });
        return Promise.resolve();
      }
      if (text) {
        endText();
      }
      if (structural > 0) {
        return Promise.resolve();
      }
      // Unlike `edit`, the message isn't cleared here: an Undo can come back
      // having done nothing, and it is cleared once one lands.
      const seen = opFailures;
      return enqueueStructural(() => undoTask(seen));
    },
    keep,
    /**
     * Saves an open text edit (see `finishText`), then keeps the open draft;
     * resolves what is left unsaved (see `FlushResult`, and `keepTask`). A
     * text edit that isn't saved makes it resolve without keeping: the island
     * stays open with the text, and the caller stops. An edit dropped while it
     * waited (see `abandonTurn`) resolves "keep" too: leaving the view would
     * hide that it wasn't applied.
     */
    flush(): Promise<FlushResult> {
      const before = abandonedTurns;
      const keepDraft = () =>
        enqueue(() => keepTask(false)).then(
          (kept): FlushResult =>
            kept && abandonedTurns === before ? "saved" : "keep"
        );
      if (!text) {
        // Queued now, so an edit made after it queues behind it.
        return keepDraft();
      }
      return finishText().then((saved) => {
        if (saved) {
          return keepDraft();
        }
        // A session that ended as lost already said so.
        if (!text) {
          return "lost";
        }
        set({ notice: { tone: "error", message: NOTICES.fixText } });
        return "text";
      });
    },
    /** Re-read the tree when the page comes back; re-render if it moved. */
    refreshVisible,
    /** The frame's handle, while a frame is mounted. */
    bindFrame(next: FrameChannel | null) {
      channel = next;
      if (next === null && !disposed) {
        loseText();
      }
    },
    /** A `/` came while the preview was behind the template. */
    waitForPreview() {
      // An unread tree already says why the preview is behind, and an error
      // matters more.
      if (!state.treeStale && state.notice?.tone !== "error") {
        set({ notice: { tone: "info", message: NOTICES.waitForPreview } });
      }
    },
    /**
     * Asks the frame where the selected block is (it answers with `slash`).
     * False when there is no loaded frame to ask.
     */
    requestSlash(): boolean {
      if (!channel?.ready()) {
        return false;
      }
      channel.post({ type: "wraps-canvas:slash-request" });
      return true;
    },
    /**
     * Opens a text edit on the block around `id` (a double-click or Enter in
     * the frame, or the inspector's "Edit text"). Ignored while a session is
     * pending, open, saving or refused; refused while the frame is behind
     * the tree.
     */
    requestEdit(id: string) {
      if (text || disposed) {
        return;
      }
      if (frameBusy() || structural > 0) {
        set({ notice: { tone: "info", message: NOTICES.waitForPreview } });
        return;
      }
      const session = startText();
      enqueue(() => openText(session, id));
    },
    /**
     * The island mounted. One the parent isn't waiting on (its session already
     * ended) is told to stand down, so nobody types into an edit whose commit
     * would be dropped.
     */
    frameEditing(id: string) {
      if (!isOpen(id)) {
        channel?.post({ type: "wraps-canvas:cancel" });
      }
    },
    /**
     * The frame's commit, for the session's block only, while the island is
     * editing (open, or refused and sent again): the session saves it (see
     * `saveText`). The frame passes the id it was sent, unresolved: the
     * session's own id is the check, also once the tree has moved on. The
     * answer (`saved` or `refused`) echoes the commit's `seq`; the finish
     * timeout's `refused` names none, so the island can tell them apart.
     */
    frameCommit(id: string, runs: InlineRun[], seq: number) {
      const session = text;
      if (
        session?.id !== id ||
        (session.phase !== "open" && session.phase !== "refused")
      ) {
        return;
      }
      saveText(session, id, runs, seq);
    },
    /** The island discarded the edit (Escape, or `finish` with nothing changed). */
    frameCancelled(id: string) {
      if (
        text?.id === id &&
        (text.phase === "open" || text.phase === "refused")
      ) {
        endText();
      }
    },
    /** The island answered `finish` after a refusal without sending: the text is still not saved. */
    frameHeld(id: string) {
      if (text?.id === id && text.phase === "refused") {
        settle(text, false);
      }
    },
    /**
     * A press anywhere in the dashboard, which is outside the frame: finish
     * the edit, as the frame's blur would. Not every browser moves focus out
     * of the frame for a press on a control that doesn't take focus. A
     * refusal shows in the island.
     */
    outsidePress() {
      if (text?.phase === "open" || text?.phase === "refused") {
        finishText();
      }
    },
    /**
     * A new document loaded in the frame: an edit in the old one is gone. No
     * session opens before the current document's load (see `frameBusy`), and
     * no render replaces the frame during one, so this load is a later one.
     */
    frameLoaded() {
      loseText();
      previewCaughtUp();
    },
    islandError(message: string) {
      if (text) {
        endText();
      }
      set({
        notice: {
          tone: "error",
          message: `The text editor couldn't start: ${message}`,
        },
      });
    },
    dismissNotice() {
      set({ notice: null });
    },
    /** Renders again now (the view's Retry after a render failed). */
    retryRender() {
      renderFailures = 0;
      clearTimeout(renderTimer);
      if (text) {
        renderDue = true;
        return;
      }
      render(false);
    },
    dispose() {
      // Can't wait for the frame: an edit still open is lost.
      const session = text;
      text = null;
      if (session) {
        settle(session, false);
      }
      renderDue = false;
      visibleDue = false;
      // Keep before marking disposed: the keep reads no state after it.
      const kept = keep(true);
      disposed = true;
      clearTimeout(renderTimer);
      clearTimeout(treeRetryTimer);
      clearTimeout(idleTimer);
      clearTimeout(keepRetryTimer);
      return kept;
    },
    revive() {
      disposed = false;
    },
  };
}

export type CanvasSession = ReturnType<typeof createSession>;

export function useCanvasEditor(options: Options) {
  const queryClient = useQueryClient();
  const [session] = useState(() => createSession(queryClient, options));
  const state = useSyncExternalStore(
    session.subscribe,
    session.getState,
    session.getState
  );

  const optionsRef = useRef(options);
  optionsRef.current = options;
  useEffect(() => {
    session.setOptions(optionsRef.current);
  });

  useEffect(() => {
    session.revive();
    session.load();

    const onKeyDown = (e: KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        e.key.toLowerCase() === "z" &&
        !isTextField(e.target)
      ) {
        e.preventDefault();
        session.undo();
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        session.keep(true);
      } else {
        session.refreshVisible();
      }
    };
    const onPageHide = () => {
      session.keep(true);
    };
    // Presses inside the frame go to its own document, so this sees only the dashboard's.
    const onPointerDown = () => session.outsidePress();
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pointerdown", onPointerDown, true);
      // With no open draft this sends nothing and keeps the turnId, so a
      // StrictMode remount behaves like the first mount.
      session.dispose();
    };
  }, [session]);

  const flush = useCallback(() => session.flush(), [session]);
  const frameEdits = useMemo<FrameEditHandlers>(
    () => ({
      onEditRequest: session.requestEdit,
      onEditing: session.frameEditing,
      onCommit: session.frameCommit,
      onCancelled: session.frameCancelled,
      onHeld: session.frameHeld,
      onIslandError: session.islandError,
      onFrameLoad: session.frameLoaded,
      bindChannel: session.bindFrame,
    }),
    [session]
  );

  return {
    ...state,
    select: session.select,
    rereadFailedTree: session.rereadFailedTree,
    edit: session.edit,
    undo: session.undo,
    requestEdit: session.requestEdit,
    requestSlash: session.requestSlash,
    waitForPreview: session.waitForPreview,
    /** The frame's text-edit messages and its handle (`CanvasFrame`'s `edits`). */
    frameEdits,
    /** Keep the open draft now (a view switch); resolves false when it is still open. */
    flush,
    dismissNotice: session.dismissNotice,
    retryRender: session.retryRender,
  };
}
