"use client";

import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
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
 * - Node ids change after an edit (they hash literal props and are
 *   positional), so after each ops or undo call the tree is refetched inside
 *   the queue. Ids are re-mapped by index path only after this session's own
 *   setText / setProp / setStyle, which keep every block's path (see
 *   `adoptTree`). An edit targets the block selected when it was made.
 * - Undo pops the open draft's staged seqs; there is no undo after a keep.
 * - Auto-keep: 5 s idle, a view switch (`flush`), the page going hidden, and
 *   unmount or `pagehide` (a `keepalive` fetch with no body).
 */

export const IDLE_KEEP_MS = 5000;
export const RENDER_DEBOUNCE_MS = 300;
export const KEEP_RETRY_MS = 10_000;
/** Waits before each retry of a render that failed while the frame is behind the tree. */
export const RENDER_RETRY_MS = [1000, 2000, 4000] as const;
/** Render and keep compile, so they get longer than other calls (`callEditor`'s default). */
export const SLOW_TIMEOUT_MS = 15_000;

export const NOTICES = {
  refreshed: "Template changed, refreshed",
  droppedElsewhere:
    "Template changed elsewhere; your last unsaved edits were dropped",
  retrying: "Too many changes, retrying",
  blockChanged: "That block changed, edit not applied",
  treeUnknown:
    "Couldn't reload the template after that change; select the block again",
} as const;

/** The ops that keep every block's index path: only after these is an id re-mapped by path. */
const PATH_KEEPING_OPS = new Set(["setText", "setProp", "setStyle"]);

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

/** Where the selection goes after an edit lands. Default: the node at the same path. */
export type SelectAfter =
  | { kind: "same" }
  | { kind: "path"; path: string }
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

/** A queued edit's target, re-mapped in place as ids change; `dropped` once its block can't be followed. */
type Target = { id: string | null; dropped: boolean };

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
};

type Options = {
  orgSlug: string;
  templateId: string;
  /**
   * After each successful keep, before the queue moves on. Resolving false
   * (the editor couldn't reload the kept template) makes the flush fail.
   */
  onKept?: (result: KeepResult) => Promise<boolean> | boolean;
};

const newTurnId = () => crypto.randomUUID();

function isTextField(target: EventTarget | null): boolean {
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
  const set = (patch: Partial<CanvasState>) => {
    state = { ...state, ...patch };
    for (const l of listeners) {
      l();
    }
  };

  let turnId = newTurnId();
  let open = false;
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

  function armIdleKeep() {
    clearTimeout(idleTimer);
    if (disposed) {
      return;
    }
    idleTimer = setTimeout(() => {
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
    /** Read after this session's own op or undo landed (the bundleHash already moved on). */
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
    adoptTree(tree, keepPaths, after);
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
    keepPaths: boolean,
    after?: SelectAfter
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
    if (after && after.kind !== "same") {
      selectedId = remap(tree, null, after);
    } else if (keepPaths) {
      selectedId = remap(tree, state.selectedId);
    } else {
      selectedId = unchanged ? state.selectedId : null;
    }
    const shifted = !(keepPaths || unchanged);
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
      frame: { ...state.frame, shifted: true },
      notice: { tone: "error", message: NOTICES.treeUnknown },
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

  function scheduleRender(delay = RENDER_DEBOUNCE_MS) {
    clearTimeout(renderTimer);
    if (disposed) {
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
      if (!(keepalive || disposed)) {
        await refreshTree({ adoptHash: true });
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
        set({ notice: null });
        return (await opts.onKept?.(parsed.data)) !== false;
      }
      return true;
    }
    if (r.status === 409) {
      // Someone committed since the draft opened: the draft can never be
      // kept. Drop it and carry on from the template as it is now.
      await discardTask(keepalive);
      if (!(keepalive || disposed)) {
        await refreshTree({ adoptHash: true });
        scheduleRender(0);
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
          keep();
        }, KEEP_RETRY_MS);
      }
      return false;
    }
    if (r.status === 404) {
      endTurn();
      if (!(keepalive || disposed)) {
        await refreshTree({ adoptHash: true });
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

  /** Resolves whether the edit was applied. */
  async function editTask(
    build: EditBuilder,
    target: Target,
    retried: boolean
  ): Promise<boolean> {
    if (target.dropped) {
      set({ notice: { tone: "error", message: NOTICES.blockChanged } });
      return false;
    }
    const tree = state.tree;
    if (!tree || tree.rootId === null || bundleHash === null) {
      return false;
    }
    const edit = build({ targetId: target.id, tree });
    if (!edit) {
      return false;
    }
    set({ opError: null });
    const sentTurn = turnId;
    const r = await callEditor(url("/ops"), {
      method: "POST",
      body: { ops: edit.ops, bundleHash, turnId: sentTurn, client: "canvas" },
    });
    if (r.status === 200) {
      const parsed = opsResponseSchema.safeParse(r.body);
      if (!parsed.success) {
        set({
          opError: "The change was applied but the response didn't parse",
        });
        await refreshTree({ adoptHash: true });
        return false;
      }
      open = true;
      seqs.push(parsed.data.seq);
      bundleHash = parsed.data.bundleHash;
      set({ canUndo: true, notice: null });
      await refreshTree({
        adoptHash: false,
        keepPaths: keepsPaths(edit.ops),
        after: edit.select,
        afterOp: true,
      });
      scheduleRender();
      armIdleKeep();
      return true;
    }
    if (r.status === 409) {
      await refreshTree({ adoptHash: true });
      set({ notice: { tone: "info", message: NOTICES.refreshed } });
      return false;
    }
    // A full draft: keep it, then retry under the new turnId. With no open
    // draft the limit is the open-drafts cap, and a keep can't help. Only
    // when the keep itself landed: a keep 409 dropped the draft's edits.
    if (
      r.status === 422 &&
      errorCodeOf(r.body) === "draft_limit" &&
      !retried &&
      open &&
      (await keepTask(false)) &&
      !open
    ) {
      return editTask(build, target, true);
    }
    // Status 0 (a timeout or a network failure) doesn't prove the op wasn't
    // applied: the server may have staged it. That stays safe, because the
    // bundleHash wasn't moved on, so the next ops call 409s and the tree is
    // taken as changed (queued edits drop).
    set({
      opError: messageOf(r.body) ?? "Couldn't apply the change",
    });
    return false;
  }

  /** Trusts the API's `lastSeq`: every seq above it is no longer staged. */
  function trimSeqs(last: number | null) {
    seqs = last === null ? [] : seqs.filter((s) => s <= last);
    set({ canUndo: seqs.length > 0 });
  }

  async function afterUndo(r: ApiResult) {
    const parsed = undoResponseSchema.safeParse(r.body);
    if (!parsed.success) {
      return;
    }
    trimSeqs(parsed.data.lastSeq);
    bundleHash = parsed.data.bundleHash;
    set({ opError: null });
    await refreshTree({ adoptHash: false, afterOp: true });
    scheduleRender();
    armIdleKeep();
  }

  async function undoTask() {
    const top = seqs.at(-1);
    if (!open || top === undefined) {
      return;
    }
    const r = await callEditor(
      url(`/drafts/${encodeURIComponent(turnId)}/undo`),
      { method: "POST", body: { seq: top } }
    );
    if (r.status === 200) {
      await afterUndo(r);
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
      await refreshTree({ adoptHash: true });
      return;
    }
    set({ opError: messageOf(r.body) ?? "Couldn't undo" });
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
    load() {
      return enqueue(async () => {
        const tree = await refreshTree({ adoptHash: true });
        if (tree && tree.rootId !== null && !tree.codeOnly) {
          scheduleRender(0);
        }
      });
    },
    select(id: string | null) {
      set({ selectedId: id });
    },
    /**
     * Queues an edit of the block selected now (see `EditBuilder`). Resolves
     * whether it was applied: false at once when refused (a structural edit
     * or an undo is pending, and nothing is queued), or later when it was
     * dropped or failed.
     */
    edit(build: EditBuilder, options: EditOptions = {}): Promise<boolean> {
      if (structural > 0) {
        return Promise.resolve(false);
      }
      const target: Target = { id: state.selectedId, dropped: false };
      pendingTargets.add(target);
      let applied = false;
      const task = async () => {
        try {
          applied = await editTask(build, target, false);
        } finally {
          pendingTargets.delete(target);
        }
      };
      return (
        options.structural ? enqueueStructural(task) : enqueue(task)
      ).then(() => applied);
    },
    /**
     * An undo can take back an insert, remove or move, so it counts as
     * structural; refused while another structural change is pending.
     */
    undo(): Promise<void> {
      if (structural > 0) {
        return Promise.resolve();
      }
      return enqueueStructural(undoTask);
    },
    keep,
    /** Keeps the open draft; resolves whether the edits landed (see `keepTask`). */
    flush(): Promise<boolean> {
      return enqueue(() => keepTask(false));
    },
    /** Re-read the tree when the page comes back; re-render if it moved. */
    refreshVisible() {
      return enqueue(async () => {
        const before = state.tree?.bundleHash;
        const tree = await refreshTree({ adoptHash: true });
        if (tree && tree.bundleHash !== before) {
          scheduleRender(0);
        }
      });
    },
    dismissNotice() {
      set({ notice: null });
    },
    /** Renders again now (the view's Retry after a render failed). */
    retryRender() {
      renderFailures = 0;
      clearTimeout(renderTimer);
      render(false);
    },
    dispose() {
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
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      // With no open draft this sends nothing and keeps the turnId, so a
      // StrictMode remount behaves like the first mount.
      session.dispose();
    };
  }, [session]);

  const flush = useCallback(() => session.flush(), [session]);

  return {
    ...state,
    select: session.select,
    edit: session.edit,
    undo: session.undo,
    /** Keep the open draft now (a view switch); resolves false when it is still open. */
    flush,
    dismissNotice: session.dismissNotice,
    retryRender: session.retryRender,
  };
}
