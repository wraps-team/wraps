import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CanvasTree,
  callEditor,
  EDITOR_TIMEOUT_MS,
  resolveFrameId,
} from "../canvas-api";

/** After deleting the old 0.0, the old 0.1 (C) is now 0.0 and the old 0.2 (D) is 0.1. */
const tree = {
  bundleHash: "h",
  entry: "templates/t.tsx",
  codeOnly: false,
  codeOnlyReasons: [],
  codeNodes: [],
  issues: [],
  rootId: "0#r",
  nodes: [
    { id: "0#r", kind: "element", tag: "Html", childIds: ["0.0#c", "0.1#d"] },
    { id: "0.0#c", kind: "element", tag: "Text", childIds: [] },
    { id: "0.1#d", kind: "element", tag: "Text", childIds: [] },
  ],
} as unknown as CanvasTree;

describe("resolveFrameId", () => {
  it("takes an id the tree has", () => {
    expect(
      resolveFrameId("0.1#d", tree, { stale: false, shifted: false })
    ).toBe("0.1#d");
  });

  it("re-maps a stale frame's id by path after a path-keeping edit", () => {
    expect(
      resolveFrameId("0.1#old", tree, { stale: true, shifted: false })
    ).toBe("0.1#d");
  });

  it("drops an unknown id once the frame is current", () => {
    expect(
      resolveFrameId("0.1#old", tree, { stale: false, shifted: false })
    ).toBeNull();
  });

  it("drops every click while blocks have moved, even an id whose path exists in the new tree", () => {
    // The old frame shows C at 0.2; the new tree's 0.1 is D.
    const frame = { stale: true, shifted: true };
    expect(resolveFrameId("0.1#c-old", tree, frame)).toBeNull();
    // An id the new tree has can name another block with the same tag and props.
    expect(resolveFrameId("0.1#d", tree, frame)).toBeNull();
  });
});

describe("callEditor", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("gives up on a request that doesn't answer in time: status 0, and the request is aborted", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) => {
        signal = init.signal ?? undefined;
        // Never answers, and ignores the abort.
        return new Promise<Response>(() => undefined);
      })
    );
    let result: Awaited<ReturnType<typeof callEditor>> | undefined;
    callEditor("/x", { method: "GET" }).then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(EDITOR_TIMEOUT_MS - 1);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toEqual({ status: 0, body: null, retryAfterMs: null });
    expect(signal?.aborted).toBe(true);
  });

  it("takes a longer timeout when given one", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>(() => undefined))
    );
    let result: Awaited<ReturnType<typeof callEditor>> | undefined;
    callEditor("/x", { method: "POST", timeoutMs: 15_000 }).then((r) => {
      result = r;
    });
    await vi.advanceTimersByTimeAsync(EDITOR_TIMEOUT_MS);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(15_000 - EDITOR_TIMEOUT_MS);
    expect(result?.status).toBe(0);
  });

  it("answers normally inside the timeout and leaves no timer behind", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "retry-after": "2" },
          })
      )
    );
    const r = await callEditor("/x", { method: "GET" });
    expect(r).toEqual({ status: 200, body: { ok: true }, retryAfterMs: 2000 });
    expect(vi.getTimerCount()).toBe(0);
  });
});
