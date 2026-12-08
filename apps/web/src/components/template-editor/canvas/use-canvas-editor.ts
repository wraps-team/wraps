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
 *   the queue and the selection is re-mapped by index path. An edit's ops are
 *   built when the queue reaches it, from the selection at that moment.
 * - Undo pops the open draft's staged seqs; there is no undo after a keep.
 * - Auto-keep: 5 s idle, a view switch (`flush`), the page going hidden, and
 *   unmount or `pagehide` (a `keepalive` fetch with no body).
 */

export const IDLE_KEEP_MS = 5000;
export const RENDER_DEBOUNCE_MS = 300;
export const KEEP_RETRY_MS = 10_000;

export const NOTICES = {
  refreshed: "Template changed, refreshed",
  droppedElsewhere:
    "Template changed elsewhere; your last unsaved edits were dropped",
  retrying: "Too many changes, retrying",
} as const;

/** Where the selection goes after an edit lands. Default: the node at the same path. */
export type SelectAfter =
  | { kind: "same" }
  | { kind: "path"; path: string }
  | { kind: "clear" };

export type CanvasEdit = { ops: unknown[]; select?: SelectAfter };

/**
 * Builds an edit when the queue reaches it; null skips it. `targetId` is the
 * block selected when the edit was made, re-mapped by path through every
 * tree refetch since; a later selection never moves it.
 */
export type EditBuilder = (ctx: {
  targetId: string | null;
  tree: CanvasTree;
}) => CanvasEdit | null;

/** A queued edit's target, re-mapped in place as ids change. */
type Target = { id: string | null };

export type EditOptions = {
  /**
   * The edit adds, removes or moves blocks (insert, remove, move,
   * setColumns), so it shifts its siblings' paths. While one is queued or in
   * flight, `edit` refuses new edits: their targets re-map by path, and the
   * path could name a different block once it lands.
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
  /** After each successful keep, before the queue moves on. */
  onKept?: (result: KeepResult) => Promise<void> | void;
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
  let keepRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let keepRetried = false;
  let renderRev = 0;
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
   * Reads the tree (with the turnId only while the draft is open) and
   * re-maps the selection. `adoptHash` takes its bundleHash: on load and
   * after a conflict, never after this session's own ops or undo, whose
   * responses already carry the hash.
   */
  async function refreshTree(
    adoptHash: boolean,
    after?: SelectAfter
  ): Promise<CanvasTree | null> {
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
        endTurn();
        return refreshTree(true, after);
      }
      set({
        treeError:
          err instanceof Error ? err.message : "Couldn't load the template",
      });
      return null;
    }
    if (adoptHash) {
      bundleHash = tree.bundleHash;
    }
    for (const target of pendingTargets) {
      target.id = remap(tree, target.id);
    }
    set({
      tree,
      treeError: null,
      selectedId: remap(tree, state.selectedId, after),
    });
    return tree;
  }

  function scheduleRender(delay = RENDER_DEBOUNCE_MS) {
    clearTimeout(renderTimer);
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
    const readTurn = open ? turnId : null;
    set({ frame: { ...state.frame, rendering: true } });
    const r = await callEditor(url("/render"), {
      method: "POST",
      body: { nodeIds: true, ...(readTurn ? { turnId: readTurn } : {}) },
    });
    if (rev !== renderRev || disposed) {
      return;
    }
    if (r.status === 200) {
      const parsed = renderResponseSchema.safeParse(r.body);
      if (parsed.success && parsed.data.html !== "") {
        set({
          frame: {
            html: parsed.data.html,
            issues: parsed.data.issues,
            error: null,
            rendering: false,
            stale: false,
          },
        });
        return;
      }
      set({
        frame: {
          ...state.frame,
          issues: parsed.success ? parsed.data.issues : [],
          error: "The template didn't render",
          rendering: false,
        },
      });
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
    set({
      frame: {
        ...state.frame,
        error: messageOf(r.body) ?? "The preview couldn't render",
        rendering: false,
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
        await refreshTree(true);
      }
      return true;
    }
    set({ saving: true });
    try {
      const r = await callEditor(
        url(`/drafts/${encodeURIComponent(turnId)}/keep`),
        { method: "POST", keepalive }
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
        await opts.onKept?.(parsed.data);
      }
      return true;
    }
    if (r.status === 409) {
      // Someone committed since the draft opened: the draft can never be
      // kept. Drop it and carry on from the template as it is now.
      await discardTask(keepalive);
      if (!(keepalive || disposed)) {
        await refreshTree(true);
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
        await refreshTree(true);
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

  async function editTask(
    build: EditBuilder,
    target: Target,
    retried: boolean
  ) {
    const tree = state.tree;
    if (!tree || tree.rootId === null || bundleHash === null) {
      return;
    }
    const edit = build({ targetId: target.id, tree });
    if (!edit) {
      return;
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
        await refreshTree(true);
        return;
      }
      open = true;
      seqs.push(parsed.data.seq);
      bundleHash = parsed.data.bundleHash;
      set({ canUndo: true, notice: null });
      await refreshTree(false, edit.select);
      scheduleRender();
      armIdleKeep();
      return;
    }
    if (r.status === 409) {
      await refreshTree(true);
      set({ notice: { tone: "info", message: NOTICES.refreshed } });
      return;
    }
    // A full draft: keep it, then retry under the new turnId. With no open
    // draft the limit is the open-drafts cap, and a keep can't help.
    if (
      r.status === 422 &&
      errorCodeOf(r.body) === "draft_limit" &&
      !retried &&
      open &&
      (await keepThenClosed())
    ) {
      return editTask(build, target, true);
    }
    set({
      opError: messageOf(r.body) ?? "Couldn't apply the change",
    });
  }

  /** Keeps the open draft; true when the turn closed (the keep landed). */
  async function keepThenClosed(): Promise<boolean> {
    await keepTask(false);
    return !open;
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
    await refreshTree(false);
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
      await refreshTree(true);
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
        const tree = await refreshTree(true);
        if (tree && tree.rootId !== null && !tree.codeOnly) {
          scheduleRender(0);
        }
      });
    },
    select(id: string | null) {
      set({ selectedId: id });
    },
    /**
     * Queues an edit of the block selected now (see `EditBuilder`). Refused
     * (nothing is queued) while a structural edit or an undo is pending.
     */
    edit(build: EditBuilder, options: EditOptions = {}): Promise<void> {
      if (structural > 0) {
        return Promise.resolve();
      }
      const target: Target = { id: state.selectedId };
      pendingTargets.add(target);
      const task = async () => {
        try {
          await editTask(build, target, false);
        } finally {
          pendingTargets.delete(target);
        }
      };
      return options.structural ? enqueueStructural(task) : enqueue(task);
    },
    /** An undo can take back an insert, remove or move, so it counts as structural. */
    undo() {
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
        const tree = await refreshTree(true);
        if (tree && tree.bundleHash !== before) {
          scheduleRender(0);
        }
      });
    },
    dismissNotice() {
      set({ notice: null });
    },
    dispose() {
      // Keep before marking disposed: the keep reads no state after it.
      const kept = keep(true);
      disposed = true;
      clearTimeout(renderTimer);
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
  };
}
