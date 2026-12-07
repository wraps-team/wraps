"use client";

import { useEffect, useRef, useState } from "react";

/** What `GET /v1/templates/:id/ops/head` returns, through the dashboard proxy. */
export type TemplateHead = {
  lastSeq: number;
  currentBundleHash: string | null;
  updatedAt: string;
  draftsUpdatedAt: string | null;
  drafts: Array<{ turnId: string; status: string; updatedAt: string }>;
};

/**
 * - `ops`: `lastSeq` moved, so call `GET /ops?after=`.
 * - `drafts`: the open drafts, or any draft's `updatedAt` (keep, undo and
 *   discard), changed: refetch drafts or the tree.
 * - `source`: the saved template changed with no new op (a code-tab save, the
 *   CLI, a keep): its `currentBundleHash` or `updatedAt` moved.
 */
export type TemplateChangeKind = "ops" | "drafts" | "source";
export type TemplateChange = { kind: TemplateChangeKind };

export type TemplateChangesStop = "not_found" | "unsupported_template";

export const POLL_MS = 2000;
export const IDLE_POLL_MS = 10_000;
export const IDLE_AFTER_UNCHANGED = 5;
export const MAX_BACKOFF_MS = 60_000;

type Options = {
  enabled?: boolean;
  /** Called once per detected change, after the first head is read. */
  onChange?: (change: TemplateChange) => void;
};

export type TemplateChangesState = {
  /** The latest head, null until the first poll answers. */
  head: TemplateHead | null;
  /** The most recent change; `n` counts them, so two of one kind differ. */
  change: (TemplateChange & { n: number }) | null;
  /** Set once the poll has stopped for good (404, 422 unsupported_template). */
  stopped: TemplateChangesStop | null;
};

export function diffHeads(
  prev: TemplateHead,
  next: TemplateHead
): TemplateChangeKind[] {
  const kinds: TemplateChangeKind[] = [];
  const opsMoved = next.lastSeq !== prev.lastSeq;
  if (opsMoved) {
    kinds.push("ops");
  }
  if (
    next.draftsUpdatedAt !== prev.draftsUpdatedAt ||
    JSON.stringify(next.drafts) !== JSON.stringify(prev.drafts)
  ) {
    kinds.push("drafts");
  }
  // An op's own write moves the hash too; `ops` already covers that.
  if (
    !opsMoved &&
    (next.currentBundleHash !== prev.currentBundleHash ||
      next.updatedAt !== prev.updatedAt)
  ) {
    kinds.push("source");
  }
  return kinds;
}

/**
 * Polls the template's change head every 2 s while the tab is visible and
 * `enabled`; pauses when hidden; slows to 10 s after five unchanged polls and
 * returns to 2 s on a change or when the tab regains focus; backs off on 429
 * and on errors; stops on 404 and on 422 `unsupported_template`.
 */
export function useTemplateChanges(
  orgSlug: string,
  templateId: string,
  { enabled = true, onChange }: Options = {}
): TemplateChangesState {
  const [state, setState] = useState<TemplateChangesState>({
    head: null,
    change: null,
    stopped: null,
  });
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    setState({ head: null, change: null, stopped: null });
    if (!enabled) {
      return;
    }
    const url = `/api/${encodeURIComponent(orgSlug)}/emails/templates/${encodeURIComponent(templateId)}/changes`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    let prev: TemplateHead | null = null;
    let unchanged = 0;
    let failures = 0;
    let changes = 0;
    let done = false;

    const visible = () => document.visibilityState === "visible";
    const clear = () => {
      clearTimeout(timer);
      timer = undefined;
      controller?.abort();
      controller = undefined;
    };
    const schedule = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(poll, ms);
    };
    const stop = (reason: TemplateChangesStop) => {
      done = true;
      clear();
      setState((s) => ({ ...s, stopped: reason }));
    };
    const backOff = (retryAfterMs: number | null) => {
      failures += 1;
      const exponential = Math.min(
        IDLE_POLL_MS * 2 ** (failures - 1),
        MAX_BACKOFF_MS
      );
      schedule(
        Math.min(Math.max(retryAfterMs ?? 0, exponential), MAX_BACKOFF_MS)
      );
    };

    async function poll() {
      if (done || !visible()) {
        return;
      }
      const mine = new AbortController();
      controller = mine;
      try {
        const res = await fetch(url, {
          cache: "no-store",
          signal: mine.signal,
        });
        if (done || mine.signal.aborted) {
          return;
        }
        if (res.status === 404) {
          stop("not_found");
          return;
        }
        if (res.status === 422) {
          const body = (await res.json().catch(() => null)) as {
            error?: string;
          } | null;
          if (body?.error === "unsupported_template") {
            stop("unsupported_template");
            return;
          }
          backOff(null);
          return;
        }
        if (res.status === 429) {
          const seconds = Number(res.headers.get("retry-after"));
          backOff(
            Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null
          );
          return;
        }
        if (!res.ok) {
          backOff(null);
          return;
        }
        const head = (await res.json()) as TemplateHead;
        if (done || mine.signal.aborted) {
          return;
        }
        failures = 0;
        const kinds = prev ? diffHeads(prev, head) : [];
        prev = head;
        unchanged = kinds.length > 0 ? 0 : unchanged + 1;
        let latest: (TemplateChange & { n: number }) | null = null;
        for (const kind of kinds) {
          changes += 1;
          latest = { kind, n: changes };
          onChangeRef.current?.({ kind });
        }
        setState((s) => ({ ...s, head, change: latest ?? s.change }));
        schedule(unchanged >= IDLE_AFTER_UNCHANGED ? IDLE_POLL_MS : POLL_MS);
      } catch {
        if (mine.signal.aborted || done) {
          return;
        }
        backOff(null);
      }
    }

    const onVisibility = () => {
      if (done) {
        return;
      }
      if (visible()) {
        // Focus resets the cadence and reads now.
        unchanged = 0;
        clear();
        void poll();
      } else {
        clear();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    if (visible()) {
      void poll();
    }
    return () => {
      done = true;
      clear();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [orgSlug, templateId, enabled]);

  return state;
}
