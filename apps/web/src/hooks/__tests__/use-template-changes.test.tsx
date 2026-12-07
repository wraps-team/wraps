/**
 * @vitest-environment jsdom
 */

import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  IDLE_POLL_MS,
  POLL_MS,
  type TemplateChange,
  type TemplateHead,
  useTemplateChanges,
} from "../use-template-changes";

const fetchMock = vi.fn();

function head(over: Partial<TemplateHead> = {}): TemplateHead {
  return {
    lastSeq: 1,
    currentBundleHash: "hash-a",
    updatedAt: "2026-12-07T10:00:00.000Z",
    draftsUpdatedAt: null,
    drafts: [],
    ...over,
  };
}
const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(body), { status, headers });

/** Advance fake time and let the awaited fetch chain settle. */
async function tick(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  setVisibility("visible");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const render = (opts?: Parameters<typeof useTemplateChanges>[2]) =>
  renderHook(() => useTemplateChanges("acme", "tpl_1", opts));

describe("useTemplateChanges", () => {
  it("polls the proxy at once and every 2 s, returning the latest head", async () => {
    fetchMock.mockImplementation(async () => json(head()));
    const { result } = render();
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/acme/emails/templates/tpl_1/changes"
    );
    expect(result.current.head).toEqual(head());
    expect(result.current.change).toBeNull();
    await tick(POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not poll while disabled", async () => {
    fetchMock.mockImplementation(async () => json(head()));
    render({ enabled: false });
    await tick(POLL_MS * 3);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports each change kind, and none for the first read", async () => {
    const seen: TemplateChange[] = [];
    const heads = [
      head(),
      head({ lastSeq: 2, currentBundleHash: "hash-b" }),
      head({
        lastSeq: 2,
        currentBundleHash: "hash-b",
        draftsUpdatedAt: "2026-12-07T10:01:00.000Z",
        drafts: [
          {
            turnId: "t1",
            status: "open",
            updatedAt: "2026-12-07T10:01:00.000Z",
          },
        ],
      }),
      // A code-tab save: no new seq, new hash.
      head({
        lastSeq: 2,
        currentBundleHash: "hash-c",
        updatedAt: "2026-12-07T10:02:00.000Z",
        draftsUpdatedAt: "2026-12-07T10:01:00.000Z",
        drafts: [
          {
            turnId: "t1",
            status: "open",
            updatedAt: "2026-12-07T10:01:00.000Z",
          },
        ],
      }),
      // Two broken saves in a row: the hash stays null, updatedAt moves.
      head({
        currentBundleHash: null,
        lastSeq: 2,
        updatedAt: "2026-12-07T10:03:00.000Z",
      }),
      head({
        currentBundleHash: null,
        lastSeq: 2,
        updatedAt: "2026-12-07T10:04:00.000Z",
      }),
    ];
    let i = 0;
    fetchMock.mockImplementation(async () =>
      json(heads[Math.min(i++, heads.length - 1)])
    );
    const { result } = render({ onChange: (c) => seen.push(c) });
    await tick(0);
    expect(seen).toEqual([]);
    const kindsAfter = async () => {
      await tick(POLL_MS);
      return seen.splice(0).map((c) => c.kind);
    };
    // A staged-or-committed op that also moved the saved hash.
    expect(await kindsAfter()).toEqual(["ops", "source"]);
    expect(await kindsAfter()).toEqual(["drafts"]);
    // A code-tab save: no new seq, new hash.
    expect(await kindsAfter()).toEqual(["source"]);
    // hash-c -> null (drafts cleared too).
    expect(await kindsAfter()).toEqual(["drafts", "source"]);
    // Null -> null with a new updatedAt: two broken saves in a row.
    expect(await kindsAfter()).toEqual(["source"]);
    expect(result.current.change).toMatchObject({ kind: "source", n: 7 });
  });

  it("reports only ops when lastSeq moves and the saved template does not", async () => {
    const seen: string[] = [];
    const heads = [head(), head({ lastSeq: 2 })];
    let i = 0;
    fetchMock.mockImplementation(async () => json(heads[Math.min(i++, 1)]));
    render({ onChange: (c) => seen.push(c.kind) });
    await tick(0);
    await tick(POLL_MS);
    expect(seen).toEqual(["ops"]);
  });

  it("reports drafts when only a draft's updatedAt moves (keep, undo, discard)", async () => {
    const seen: string[] = [];
    const heads = [
      head({ draftsUpdatedAt: "2026-12-07T10:00:00.000Z" }),
      head({ draftsUpdatedAt: "2026-12-07T10:00:30.000Z" }),
    ];
    let i = 0;
    fetchMock.mockImplementation(async () => json(heads[Math.min(i++, 1)]));
    render({ onChange: (c) => seen.push(c.kind) });
    await tick(0);
    await tick(POLL_MS);
    expect(seen).toEqual(["drafts"]);
  });

  it("pauses while the tab is hidden and polls at once when it returns", async () => {
    fetchMock.mockImplementation(async () => json(head()));
    render();
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    setVisibility("hidden");
    await tick(POLL_MS * 10);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    setVisibility("visible");
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await tick(POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("slows to 10 s after five unchanged polls, and returns to 2 s on a change", async () => {
    let current = head();
    fetchMock.mockImplementation(async () => json(current));
    render();
    await tick(0); // first read: 1 unchanged
    for (let n = 0; n < 4; n++) {
      await tick(POLL_MS);
    }
    expect(fetchMock).toHaveBeenCalledTimes(5);
    // Fifth unchanged poll: the next one is 10 s out.
    await tick(POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    await tick(IDLE_POLL_MS - POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    current = head({ lastSeq: 2 });
    await tick(IDLE_POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(7);
    // The change returned the cadence to 2 s.
    await tick(POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(8);
  });

  it("returns to 2 s when the tab regains focus", async () => {
    fetchMock.mockImplementation(async () => json(head()));
    render();
    await tick(0);
    for (let n = 0; n < 5; n++) {
      await tick(POLL_MS);
    }
    const idleCalls = fetchMock.mock.calls.length;
    setVisibility("hidden");
    setVisibility("visible");
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(idleCalls + 1);
    await tick(POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(idleCalls + 2);
  });

  it("stops on 404", async () => {
    fetchMock.mockImplementation(async () => json({ error: "not_found" }, 404));
    const { result } = render();
    await tick(0);
    expect(result.current.stopped).toBe("not_found");
    await tick(POLL_MS * 20);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops on 422 unsupported_template, but not on another 422", async () => {
    fetchMock.mockImplementation(async () =>
      json({ error: "unsupported_template" }, 422)
    );
    const { result } = render();
    await tick(0);
    expect(result.current.stopped).toBe("unsupported_template");
    await tick(POLL_MS * 20);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    cleanup();
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () =>
      json({ error: "invalid_request" }, 422)
    );
    const other = render();
    await tick(0);
    expect(other.result.current.stopped).toBeNull();
    await tick(IDLE_POLL_MS);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
  });

  it("backs off on 429 (honoring Retry-After) and resumes after a good answer", async () => {
    fetchMock.mockImplementationOnce(async () =>
      json({ error: "rate_limited" }, 429, { "retry-after": "30" })
    );
    fetchMock.mockImplementation(async () => json(head()));
    const { result } = render();
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await tick(POLL_MS * 5);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.current.stopped).toBeNull();
    // 10 s have passed; the 30 s Retry-After ends 20 s from now.
    await tick(19_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.head).toEqual(head());
    await tick(POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("stops polling on unmount", async () => {
    fetchMock.mockImplementation(async () => json(head()));
    const { unmount } = render();
    await tick(0);
    unmount();
    await tick(POLL_MS * 10);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns to 2 s when the window regains focus without a visibility change", async () => {
    fetchMock.mockImplementation(async () => json(head()));
    render();
    await tick(0);
    for (let n = 0; n < 5; n++) {
      await tick(POLL_MS);
    }
    const idleCalls = fetchMock.mock.calls.length;
    await tick(POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(idleCalls);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(idleCalls + 1);
    await tick(POLL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(idleCalls + 2);
  });

  it("showing the tab inside a Retry-After window waits for the window to end", async () => {
    fetchMock.mockImplementationOnce(async () =>
      json({ error: "rate_limited" }, 429, { "retry-after": "30" })
    );
    fetchMock.mockImplementation(async () => json(head()));
    render();
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    setVisibility("hidden");
    await tick(5000);
    setVisibility("visible");
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await tick(24_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("switching template stops the old poll, polls the new one and reports no change for its first read", async () => {
    const seen: string[] = [];
    fetchMock.mockImplementation(async (url: string) =>
      json(url.includes("tpl_a") ? head() : head({ lastSeq: 9 }))
    );
    const { rerender, result } = renderHook(
      ({ id }) =>
        useTemplateChanges("acme", id, { onChange: (c) => seen.push(c.kind) }),
      { initialProps: { id: "tpl_a" } }
    );
    await tick(0);
    expect(result.current.head?.lastSeq).toBe(1);
    rerender({ id: "tpl_b" });
    await tick(0);
    fetchMock.mockClear();
    await tick(POLL_MS * 3);
    const urls = fetchMock.mock.calls.map((c) => c[0] as string);
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((u) => u.includes("/tpl_b/changes"))).toBe(true);
    expect(result.current.head?.lastSeq).toBe(9);
    expect(seen).toEqual([]);
  });

  it("a 422 body that resolves after a template switch does not stop the new template", async () => {
    // fetch answers at once; only the 422 body is slow.
    let release: (body: unknown) => void = () => undefined;
    fetchMock.mockImplementationOnce(async () => ({
      status: 422,
      ok: false,
      headers: new Headers(),
      json: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    }));
    fetchMock.mockImplementation(async () => json(head({ lastSeq: 5 })));
    const { rerender, result } = renderHook(
      ({ id }) => useTemplateChanges("acme", id),
      { initialProps: { id: "tpl_a" } }
    );
    await tick(0);
    rerender({ id: "tpl_b" });
    await tick(0);
    release({ error: "unsupported_template" });
    await tick(0);
    expect(result.current.stopped).toBeNull();
    expect(result.current.head?.lastSeq).toBe(5);
  });
});
