/**
 * @vitest-environment jsdom
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EDITOR_TIMEOUT_MS, resolveFrameId } from "../canvas-api";
import type { FrameCommand } from "../canvas-frame";
import { ISLAND_PATH } from "../island/island-url";
import {
  CHANGED_ELSEWHERE,
  COULDNT_SAVE,
  FINISH_TIMEOUT_MS,
  type FlushResult,
  IDLE_KEEP_MS,
  KEEP_RETRY_MS,
  NOTICES,
  RENDER_DEBOUNCE_MS,
  RENDER_RETRY_MS,
  SLOW_TIMEOUT_MS,
  useCanvasEditor,
} from "../use-canvas-editor";

const BASE = "/api/acme/emails/templates/tpl_1/editor";

type Call = { method: string; path: string; body: unknown; keepalive: boolean };
type Reply = { status: number; body: unknown; headers?: HeadersInit };
type Override = (call: Call) => Reply | Promise<Reply | undefined> | undefined;

/**
 * A stateful stand-in for the API. Like the real engine, every edit changes
 * each node's hash part (`0.1#h<version>`), so an id read before an edit is
 * stale after it. `override` answers a call first when it returns a reply.
 */
function fakeApi() {
  const s = {
    version: 1,
    seq: 0,
    calls: [] as Call[],
    override: undefined as Override | undefined,
  };
  const hash = (version = s.version) => `hash-${version}`;
  const tree = (version = s.version) => ({
    bundleHash: hash(version),
    entry: "templates/t.tsx",
    codeOnly: false,
    codeOnlyReasons: [],
    codeNodes: [],
    issues: [],
    rootId: `0#r${version}`,
    nodes: [
      {
        id: `0#r${version}`,
        kind: "element",
        tag: "Html",
        childIds: [`0.0#a${version}`, `0.1#b${version}`],
      },
      {
        id: `0.0#a${version}`,
        kind: "element",
        tag: "Heading",
        childIds: [],
      },
      { id: `0.1#b${version}`, kind: "element", tag: "Text", childIds: [] },
    ],
  });
  const inline = (version = s.version) => ({
    bundleHash: hash(version),
    ok: true,
    blockId: `0.1#b${version}`,
    runs: [{ type: "text", text: "Hello", marks: [] }],
    stringOnly: false,
    plainOnly: false,
    stringOnlyKeys: [],
    newStringOnlyMarks: ["link"],
    keyNodeIds: {},
    variables: ["firstName"],
  });
  const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
    const call: Call = {
      method: init.method ?? "GET",
      path: url.slice(BASE.length),
      body: init.body ? JSON.parse(init.body as string) : undefined,
      keepalive: init.keepalive === true,
    };
    s.calls.push(call);
    const reply =
      (await s.override?.(call)) ??
      ((): Reply => {
        const p = call.path;
        if (p.startsWith("/tree")) {
          return { status: 200, body: tree() };
        }
        if (p.startsWith("/inline")) {
          return { status: 200, body: inline() };
        }
        if (p === "/ops") {
          s.version++;
          s.seq++;
          const b = call.body as { turnId: string };
          return {
            status: 200,
            body: { seq: s.seq, turnId: b.turnId, bundleHash: hash() },
          };
        }
        if (p === "/render") {
          return {
            status: 200,
            body: { html: `<p>v${s.version}</p>`, issues: [] },
          };
        }
        if (p.endsWith("/undo")) {
          s.version++;
          const seq = (call.body as { seq: number }).seq;
          return {
            status: 200,
            body: {
              seq,
              bundleHash: hash(),
              lastSeq: seq > 1 ? seq - 1 : null,
            },
          };
        }
        if (p.endsWith("/keep")) {
          return {
            status: 200,
            body: { turnId: p.split("/")[2], bundleHash: `kept-${s.version}` },
          };
        }
        if (call.method === "DELETE") {
          return { status: 200, body: { discarded: true } };
        }
        return { status: 500, body: {} };
      })();
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: reply.headers,
    });
  });
  const of = (pred: (c: Call) => boolean) => s.calls.filter(pred);
  return {
    s,
    fetchMock,
    tree,
    inline,
    ops: () => of((c) => c.path === "/ops"),
    keeps: () => of((c) => c.path.endsWith("/keep")),
    undos: () => of((c) => c.path.endsWith("/undo")),
    discards: () => of((c) => c.method === "DELETE"),
    trees: () => of((c) => c.path.startsWith("/tree")),
    renders: () => of((c) => c.path === "/render"),
    inlines: () => of((c) => c.path.startsWith("/inline")),
    writes: () => of((c) => c.method !== "GET" && c.path !== "/render"),
  };
}

let api: ReturnType<typeof fakeApi>;

async function tick(ms = 0) {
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

async function mount(onKept = vi.fn()) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const hook = renderHook(
    () => useCanvasEditor({ orgSlug: "acme", templateId: "tpl_1", onKept }),
    { wrapper }
  );
  await tick();
  return { ...hook, onKept };
}

type Hook = Awaited<ReturnType<typeof mount>>;

/** A setStyle on the block selected now, built against its id when the queue reaches it. */
const styleSelected = (h: Hook, key: string, value: string) =>
  act(async () => {
    h.result.current.edit(({ targetId }) =>
      targetId ? { ops: [{ op: "setStyle", id: targetId, key, value }] } : null
    );
  });

/** Holds the next ops reply until the returned release is called. */
function holdNextOps() {
  let release: (() => void) | undefined;
  let held = false;
  api.s.override = (c) => {
    if (c.path !== "/ops" || held) {
      return undefined;
    }
    held = true;
    return new Promise<Reply>((resolve) => {
      release = () => {
        api.s.version++;
        api.s.seq++;
        resolve({
          status: 200,
          body: {
            seq: api.s.seq,
            turnId: (c.body as { turnId: string }).turnId,
            bundleHash: `hash-${api.s.version}`,
          },
        });
      };
    });
  };
  return () => release?.();
}

/**
 * Holds the next request `match` names. The returned call answers it with
 * `reply`, or without one as the API would.
 */
function holdNext(match: (c: Call) => boolean) {
  const others = api.s.override;
  let release: ((reply?: Reply) => void) | undefined;
  let held = false;
  api.s.override = (c) => {
    if (held || !match(c)) {
      return others?.(c);
    }
    held = true;
    return new Promise<Reply | undefined>((resolve) => {
      release = resolve;
    });
  };
  return (reply?: Reply) => release?.(reply);
}

const isOps = (c: Call) => c.path === "/ops";
const isUndo = (c: Call) => c.path.endsWith("/undo");
const isTreeRead = (c: Call) => c.path.startsWith("/tree");

const undoNow = (h: Hook) =>
  act(async () => {
    h.result.current.undo();
  });

/** The action taken just before the last one's idle time is up. */
const SECOND = {
  edit: {
    match: isOps,
    run: (h: Hook) => styleSelected(h, "padding", "16px"),
  },
  undo: { match: isUndo, run: undoNow },
};

/** `edits` edits landed, and the idle keep the last one armed 1 ms from firing. */
async function nearlyIdle(edits = 1) {
  const h = await mount();
  await selectHeading(h);
  for (let i = 0; i < edits; i++) {
    await styleSelected(h, "textAlign", "center");
  }
  await tick();
  await tick(IDLE_KEEP_MS - 1);
  return h;
}

const opIds = () =>
  api.ops().map((c) => (c.body as { ops: [{ id: string }] }).ops[0].id);
const opKinds = () =>
  api.ops().map((c) => (c.body as { ops: [{ op: string }] }).ops[0].op);

/** Queues an edit of the selected block; `applied` resolves whether it was applied. */
async function queueEdit(
  h: Hook,
  op: (id: string) => Record<string, unknown>,
  structural = false
) {
  let applied: Promise<boolean> = Promise.resolve(false);
  await act(async () => {
    applied = h.result.current.edit(
      ({ targetId }) => (targetId ? { ops: [op(targetId)] } : null),
      { structural }
    );
  });
  return { applied };
}
const padding = (id: string) => ({
  op: "setStyle",
  id,
  key: "padding",
  value: "8px",
});
const removal = (id: string) => ({ op: "remove", id });
const insertion = () => ({
  op: "insert",
  parentId: `0#r${api.s.version}`,
  index: 1,
  node: { palette: "Text" },
});

const CONFLICT: Reply = {
  status: 409,
  body: { error: "conflict", reason: "bundleHash" },
};

async function selectHeading(h: Hook) {
  await act(async () => {
    h.result.current.select(`0.0#a${api.s.version}`);
  });
}

type LostReply = () => Reply | Promise<Reply>;

/** What becomes of an op the API applied, when the editor never learns it did. */
const LOST_REPLIES: Record<string, LostReply> = {
  "no answer in time": () => new Promise<Reply>(() => undefined),
  "a dropped connection": () => Promise.reject(new TypeError("Load failed")),
  "a 200 that doesn't parse": () => ({ status: 200, body: {} }),
  "a 502 from the proxy": () => ({ status: 502, body: {} }),
};
const noAnswer = LOST_REPLIES["no answer in time"] as LostReply;

type Change = { seq: number; version: number; ops: unknown[] };

/**
 * The API's drafts, over `fakeApi` (as `api.s.override`): one per turnId, an
 * op checked against its draft's hash or else the template's, a draft read
 * only with its turnId.
 */
function draftApi() {
  const template = { version: api.s.version, ops: [] as unknown[] };
  const drafts = new Map<string, Change[]>();
  let version = template.version;
  let lost: LostReply | null = null;
  const headOf = (changes: Change[]) =>
    changes.at(-1)?.version ?? template.version;
  const notFound: Reply = { status: 404, body: { error: "not_found" } };
  const ok = (body: unknown): Reply => ({ status: 200, body });

  function apply(call: Call): Reply {
    const { turnId, bundleHash, ops } = call.body as {
      turnId: string;
      bundleHash: string;
      ops: unknown[];
    };
    const changes = drafts.get(turnId) ?? [];
    if (bundleHash !== `hash-${headOf(changes)}`) {
      return CONFLICT;
    }
    version += 1;
    drafts.set(turnId, [...changes, { seq: version, version, ops }]);
    return ok({ seq: version, turnId, bundleHash: `hash-${version}` });
  }

  function read(call: Call): Reply {
    const url = new URL(call.path, "http://api");
    const turnId = url.searchParams.get("turnId");
    const changes = turnId === null ? [] : drafts.get(turnId);
    if (!changes) {
      return notFound;
    }
    const at = headOf(changes);
    return ok(url.pathname === "/tree" ? api.tree(at) : api.inline(at));
  }

  function draftCall(call: Call): Reply {
    const turnId = call.path.split("/")[2] ?? "";
    const changes = drafts.get(turnId);
    if (!changes) {
      return notFound;
    }
    if (call.method === "DELETE") {
      drafts.delete(turnId);
      return ok({ turnId, discarded: true });
    }
    if (call.path.endsWith("/keep")) {
      template.version = headOf(changes);
      template.ops.push(...changes.flatMap((c) => c.ops));
      drafts.delete(turnId);
      return ok({ turnId, bundleHash: `hash-${template.version}` });
    }
    const { seq } = call.body as { seq: number };
    if (seq !== changes.at(-1)?.seq) {
      return {
        status: 409,
        body: { reason: "not_last", lastSeq: changes.at(-1)?.seq ?? null },
      };
    }
    changes.pop();
    return ok({
      seq,
      bundleHash: `hash-${headOf(changes)}`,
      lastSeq: changes.at(-1)?.seq ?? null,
    });
  }

  api.s.override = (call) => {
    if (call.path.startsWith("/tree") || call.path.startsWith("/inline")) {
      return read(call);
    }
    if (call.path === "/ops") {
      const reply = apply(call);
      const lose = lost;
      lost = null;
      return lose ? lose() : reply;
    }
    if (call.path.startsWith("/drafts/")) {
      return draftCall(call);
    }
    return undefined;
  };

  return {
    /** The ops the template holds: only a keep puts any there. */
    saved: () => template.ops,
    /** The ops of each open draft. */
    open: () => [...drafts.values()].map((d) => d.flatMap((c) => c.ops)),
    /** The next op is applied, and answered by `reply` instead. */
    loseNext(reply: LostReply) {
      lost = reply;
    },
  };
}

const turnIds = () =>
  api.ops().map((c) => (c.body as { turnId: string }).turnId);
const opKeys = (ops: unknown[]) => ops.map((op) => (op as { key: string }).key);
const discardPaths = () => api.discards().map((c) => c.path);

beforeEach(() => {
  vi.useFakeTimers();
  api = fakeApi();
  vi.stubGlobal("fetch", api.fetchMock);
  setVisibility("visible");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("useCanvasEditor", () => {
  it("loads the tree without a turnId and renders it with node ids", async () => {
    const h = await mount();
    expect(api.trees()[0]?.path).toBe("/tree");
    expect(h.result.current.tree?.rootId).toBe("0#r1");
    await tick(0);
    expect(api.renders()[0]?.body).toEqual({ nodeIds: true });
    expect(h.result.current.frame.html).toBe("<p>v1</p>");
    expect(h.result.current.frame.shifted).toBe(false);
  });

  it("an edit sends ops with the turnId and the tree's bundleHash, and no commit", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    const [op] = api.ops();
    const body = op?.body as Record<string, unknown>;
    expect(body).toMatchObject({
      bundleHash: "hash-1",
      ops: [
        { op: "setStyle", id: "0.0#a1", key: "textAlign", value: "center" },
      ],
    });
    expect(body.turnId).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(body.client).toBe("canvas");
    expect(body).not.toHaveProperty("commit");
  });

  it("an edit queued behind a slow op still lands on the block it was made on, after another is selected", async () => {
    const h = await mount();
    await selectHeading(h);
    const release = holdNextOps();
    await styleSelected(h, "textAlign", "center");
    // Committed on the heading (blur), then the person clicks the Text block.
    await styleSelected(h, "padding", "16px");
    await act(async () => {
      h.result.current.select(`0.1#b${api.s.version}`);
    });
    await act(async () => release());
    await tick();
    expect(opIds()).toEqual(["0.0#a1", "0.0#a2"]);
  });

  it("a delete queued behind a slow op removes the block it was made on, not the one selected since", async () => {
    const h = await mount();
    await selectHeading(h);
    const release = holdNextOps();
    await styleSelected(h, "textAlign", "center");
    await act(async () => {
      h.result.current.edit(({ targetId }) =>
        targetId
          ? { ops: [{ op: "remove", id: targetId }], select: { kind: "clear" } }
          : null
      );
    });
    await act(async () => {
      h.result.current.select(`0.1#b${api.s.version}`);
    });
    await act(async () => release());
    await tick();
    expect(api.ops()[1]?.body).toMatchObject({
      ops: [{ op: "remove", id: "0.0#a2" }],
    });
  });

  it("reads the tree and renders with the turnId once the draft is open", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick(RENDER_DEBOUNCE_MS);
    const turnId = (api.ops()[0]?.body as { turnId: string }).turnId;
    expect(api.trees().at(-1)?.path).toBe(`/tree?turnId=${turnId}`);
    expect(api.renders().at(-1)?.body).toEqual({ nodeIds: true, turnId });
  });

  it("a second setStyle on the same block sends the re-mapped id", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await styleSelected(h, "padding", "16px");
    await tick();
    const ids = api
      .ops()
      .map((c) => (c.body as { ops: [{ id: string }] }).ops[0].id);
    expect(ids).toEqual(["0.0#a1", "0.0#a2"]);
    expect(h.result.current.selectedId).toBe("0.0#a3");
  });

  it("a second edit made before the tree refetch sends the first op's response bundleHash", async () => {
    const h = await mount();
    await selectHeading(h);
    let releaseTree: (() => void) | undefined;
    api.s.override = (c) => {
      if (c.path.startsWith("/tree?turnId=") && !releaseTree) {
        // The refetch after the first op is slow and answers with an old hash.
        return new Promise<Reply>((resolve) => {
          releaseTree = () => {
            resolve({
              status: 200,
              body: {
                bundleHash: "stale-tree-hash",
                entry: "t",
                codeOnly: false,
                codeOnlyReasons: [],
                codeNodes: [],
                issues: [],
                rootId: "0#r2",
                nodes: [
                  { id: "0#r2", kind: "element", childIds: ["0.0#a2"] },
                  { id: "0.0#a2", kind: "element", childIds: [] },
                ],
              },
            });
          };
        });
      }
      return undefined;
    };
    await styleSelected(h, "textAlign", "center");
    await styleSelected(h, "padding", "16px");
    await tick();
    expect(api.ops()).toHaveLength(1);
    await act(async () => releaseTree?.());
    await tick();
    expect(api.ops()).toHaveLength(2);
    expect((api.ops()[1]?.body as { bundleHash: string }).bundleHash).toBe(
      "hash-2"
    );
  });

  it("5 s idle sends keep once, with no body", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick(IDLE_KEEP_MS - 1);
    expect(api.keeps()).toHaveLength(0);
    await tick(1);
    await tick(IDLE_KEEP_MS * 3);
    expect(api.keeps()).toHaveLength(1);
    expect(api.keeps()[0]?.body).toBeUndefined();
    expect(h.onKept).toHaveBeenCalledWith(
      expect.objectContaining({ bundleHash: "kept-2" })
    );
  });

  describe("the idle keep waits while the queue has work", () => {
    it.each([
      { name: "edit", second: SECOND.edit, undone: [4] },
      { name: "undo", second: SECOND.undo, undone: [3, 2] },
    ])(
      "an $name whose reply and tree read outlast the last edit's idle time: no keep until 5 s after it, and Undo works in between",
      async ({ second, undone }) => {
        const h = await nearlyIdle(3);
        const reply = holdNext(second.match);
        const read = holdNext(isTreeRead);
        await second.run(h);
        // The earlier edit's 5 s are up.
        await tick(2);
        await act(async () => reply());
        await tick(100);
        await act(async () => read());
        await tick();
        expect(api.keeps()).toHaveLength(0);
        expect(h.result.current.canUndo).toBe(true);

        await tick(IDLE_KEEP_MS - 1);
        expect(api.keeps()).toHaveLength(0);
        await undoNow(h);
        await tick();
        expect(api.undos().map((c) => c.body)).toEqual(
          undone.map((seq) => ({ seq }))
        );

        await tick(IDLE_KEEP_MS - 1);
        expect(api.keeps()).toHaveLength(0);
        await tick(1);
        expect(api.keeps()).toHaveLength(1);
      }
    );

    it.each<[keyof typeof SECOND, string, Reply]>([
      [
        "edit",
        "is refused",
        {
          status: 422,
          body: { error: "invalid_op", message: "op 0: nope", opIndex: 0 },
        },
      ],
      ["edit", "fails", { status: 500, body: {} }],
      ["edit", "gets a 409", CONFLICT],
      ["edit", "gets a 429", { status: 429, body: {} }],
      ["edit", "gets a reply that doesn't parse", { status: 200, body: {} }],
      ["undo", "fails", { status: 500, body: {} }],
      [
        "undo",
        "gets a 409",
        { status: 409, body: { error: "not_last", lastSeq: 1 } },
      ],
      ["undo", "gets a 429", { status: 429, body: {} }],
      ["undo", "gets a reply that doesn't parse", { status: 200, body: {} }],
    ])(
      "an %s that %s after the earlier edit's idle time: the draft is still kept",
      async (name, _, outcome) => {
        const h = await nearlyIdle();
        const reply = holdNext(SECOND[name].match);
        await SECOND[name].run(h);
        await tick(2);
        await act(async () => reply(outcome));
        await tick();
        expect(api.keeps()).toHaveLength(0);
        await tick(IDLE_KEEP_MS);
        expect(api.keeps()).toHaveLength(1);
      }
    );

    it.each<keyof typeof SECOND>(["edit", "undo"])(
      "an %s that never answers: the draft is still kept after it times out",
      async (name) => {
        const h = await nearlyIdle();
        api.s.override = (c) =>
          SECOND[name].match(c)
            ? new Promise<Reply>(() => undefined)
            : undefined;
        await SECOND[name].run(h);
        await tick(EDITOR_TIMEOUT_MS);
        expect(api.keeps()).toHaveLength(0);
        await tick(IDLE_KEEP_MS);
        expect(api.keeps()).toHaveLength(1);
      }
    );

    it("an edit that changes nothing, queued behind a slow read when the idle time is up: the draft is still kept", async () => {
      const h = await nearlyIdle();
      const read = holdNext(isTreeRead);
      await act(async () => setVisibility("visible"));
      await act(async () => {
        h.result.current.edit(() => null);
      });
      await tick(2);
      await act(async () => read());
      await tick();
      expect(api.ops()).toHaveLength(1);
      expect(api.keeps()).toHaveLength(0);
      await tick(IDLE_KEEP_MS);
      expect(api.keeps()).toHaveLength(1);
    });
  });

  it("asks for the selected block's place only from a bound frame whose document has loaded", async () => {
    const h = await mount();
    expect(h.result.current.requestSlash()).toBe(false);
    let loaded = false;
    const channel = { post: vi.fn(), focus: vi.fn(), ready: () => loaded };
    act(() => h.result.current.frameEdits.bindChannel(channel));
    expect(h.result.current.requestSlash()).toBe(false);
    loaded = true;
    expect(h.result.current.requestSlash()).toBe(true);
    expect(channel.post.mock.calls).toEqual([
      [{ type: "wraps-canvas:slash-request" }],
    ]);
    act(() => h.result.current.frameEdits.bindChannel(null));
    expect(h.result.current.requestSlash()).toBe(false);
  });

  it("an idle keep with no open draft makes no request", async () => {
    await mount();
    await tick(IDLE_KEEP_MS * 2);
    expect(api.writes()).toHaveLength(0);
  });

  it("unmount sends the keep with keepalive", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    h.unmount();
    await tick();
    expect(api.keeps()).toHaveLength(1);
    expect(api.keeps()[0]?.keepalive).toBe(true);
    expect(api.keeps()[0]?.body).toBeUndefined();
  });

  it("unmount with no open draft sends nothing", async () => {
    const h = await mount();
    h.unmount();
    await tick();
    expect(api.writes()).toHaveLength(0);
  });

  it("pagehide starts the keepalive keep inside the event when the queue is idle", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    const before = api.keeps().length;
    window.dispatchEvent(new Event("pagehide"));
    // No awaiting: the fetch has already been called.
    expect(api.keeps().length).toBe(before + 1);
    expect(api.keeps().at(-1)?.keepalive).toBe(true);
    h.unmount();
  });

  it("a 409 on ops refetches the tree, adopts its hash and says so", async () => {
    const h = await mount();
    await selectHeading(h);
    api.s.override = (c) => {
      if (c.path === "/ops" && api.ops().length === 1) {
        api.s.version = 5; // someone else committed
        return {
          status: 409,
          body: { error: "conflict", reason: "bundleHash" },
        };
      }
      return undefined;
    };
    const treesBefore = api.trees().length;
    await styleSelected(h, "textAlign", "center");
    await tick();
    expect(api.trees().length).toBe(treesBefore + 1);
    expect(h.result.current.notice?.message).toBe(NOTICES.refreshed);
    // The template changed elsewhere: the old id is gone, so the selection
    // clears rather than following the path to whatever is there now.
    expect(h.result.current.selectedId).toBeNull();
    api.s.override = undefined;
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    expect(api.ops()[1]?.body).toMatchObject({
      bundleHash: "hash-5",
      ops: [{ id: "0.0#a5" }],
    });
  });

  it("a 422 shows the op error inline", async () => {
    const h = await mount();
    await selectHeading(h);
    api.s.override = (c) =>
      c.path === "/ops"
        ? {
            status: 422,
            body: { error: "invalid_op", message: "op 0: nope", opIndex: 0 },
          }
        : undefined;
    await styleSelected(h, "textAlign", "center");
    await tick();
    expect(h.result.current.opError).toBe("op 0: nope");
    expect(h.result.current.notice).toBeNull();
  });

  it("undo sends the top seq, then the next one down", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await styleSelected(h, "padding", "16px");
    await tick();
    await act(async () => {
      h.result.current.undo();
    });
    await tick();
    await act(async () => {
      h.result.current.undo();
    });
    await tick();
    expect(api.undos().map((c) => c.body)).toEqual([{ seq: 2 }, { seq: 1 }]);
    expect(h.result.current.canUndo).toBe(false);
  });

  it("Cmd+Z outside a text field undoes; inside one, or with no open draft, it makes no request", async () => {
    const h = await mount();
    const press = (target: EventTarget) =>
      act(async () => {
        target.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "z",
            metaKey: true,
            bubbles: true,
          })
        );
      });
    await press(window);
    await tick();
    expect(api.writes()).toHaveLength(0);

    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    const input = document.createElement("input");
    document.body.append(input);
    await press(input);
    await tick();
    expect(api.undos()).toHaveLength(0);
    input.remove();

    await press(window);
    await tick();
    expect(api.undos()).toHaveLength(1);
  });

  it("an idle keep after undo-all sends DELETE, not keep", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    await act(async () => {
      h.result.current.undo();
    });
    await tick(IDLE_KEEP_MS);
    await tick();
    expect(api.keeps()).toHaveLength(0);
    const turnId = (api.ops()[0]?.body as { turnId: string }).turnId;
    expect(api.discards().map((c) => c.path)).toEqual([`/drafts/${turnId}`]);
  });

  it("a keep 409 sends DELETE, rotates the turnId and says the edits were dropped", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    api.s.override = (c) =>
      c.path.endsWith("/keep")
        ? { status: 409, body: { error: "conflict", reason: "bundleHash" } }
        : undefined;
    await tick(IDLE_KEEP_MS);
    await tick();
    const first = (api.ops()[0]?.body as { turnId: string }).turnId;
    expect(api.discards().map((c) => c.path)).toEqual([`/drafts/${first}`]);
    expect(h.result.current.notice?.message).toBe(NOTICES.droppedElsewhere);
    expect(api.trees().at(-1)?.path).toBe("/tree");
    api.s.override = undefined;
    await selectHeading(h);
    await styleSelected(h, "textAlign", "left");
    await tick();
    const second = (api.ops()[1]?.body as { turnId: string }).turnId;
    expect(second).not.toBe(first);
  });

  it("a keep 422 invalid_op (a library file the draft can't parse against) sends no DELETE, keeps the turnId and shows the message", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    const message = "templates/_components/footer.tsx: Unexpected token (1:24)";
    api.s.override = (c) =>
      c.path.endsWith("/keep")
        ? { status: 422, body: { error: "invalid_op", message, opIndex: null } }
        : undefined;
    await tick(IDLE_KEEP_MS);
    await tick();
    expect(api.keeps()).toHaveLength(1);
    expect(api.discards()).toEqual([]);
    expect(h.result.current.notice?.message).toBe(message);
    api.s.override = undefined;
    await selectHeading(h);
    await styleSelected(h, "textAlign", "left");
    await tick();
    const first = (api.ops()[0]?.body as { turnId: string }).turnId;
    const second = (api.ops()[1]?.body as { turnId: string }).turnId;
    // The draft is still open: the next edit stages into it.
    expect(second).toBe(first);
  });

  it("an op queued behind a keep uses the new turnId", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    let releaseKeep: (() => void) | undefined;
    api.s.override = (c) =>
      c.path.endsWith("/keep")
        ? new Promise<Reply>((resolve) => {
            releaseKeep = () =>
              resolve({
                status: 200,
                body: { turnId: "x", bundleHash: "kept" },
              });
          })
        : undefined;
    await act(async () => {
      h.result.current.flush();
    });
    await styleSelected(h, "padding", "8px");
    await tick();
    expect(api.ops()).toHaveLength(1);
    await act(async () => releaseKeep?.());
    await tick();
    const [a, b] = api
      .ops()
      .map((c) => c.body as { turnId: string; bundleHash: string });
    expect(b?.turnId).not.toBe(a?.turnId);
    expect(b?.bundleHash).toBe("kept");
    // A keep changes no node: the queued edit keeps its block.
    expect(opIds()[1]).toBe("0.0#a2");
  });

  it("a draft_limit 422 keeps the draft, then retries the op under the new turnId", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    let limited = false;
    api.s.override = (c) => {
      if (c.path === "/ops" && !limited) {
        limited = true;
        return { status: 422, body: { error: "draft_limit", message: "full" } };
      }
      return undefined;
    };
    await styleSelected(h, "padding", "8px");
    await tick();
    expect(api.keeps()).toHaveLength(1);
    const turns = api.ops().map((c) => (c.body as { turnId: string }).turnId);
    expect(turns).toHaveLength(3);
    expect(turns[1]).toBe(turns[0]);
    expect(turns[2]).not.toBe(turns[0]);
    expect(h.result.current.opError).toBeNull();
  });

  it("a draft_limit with no open draft retries nothing and shows the error", async () => {
    const h = await mount();
    await selectHeading(h);
    api.s.override = (c) =>
      c.path === "/ops"
        ? { status: 422, body: { error: "draft_limit", message: "20 drafts" } }
        : undefined;
    await styleSelected(h, "padding", "8px");
    await tick();
    expect(api.ops()).toHaveLength(1);
    expect(api.keeps()).toHaveLength(0);
    expect(h.result.current.opError).toBe("20 drafts");
  });

  it("a blur of the window sends no keep", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
    await tick();
    expect(api.keeps()).toHaveLength(0);
  });

  it("the page going hidden keeps the draft; coming back refetches the tree", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    setVisibility("hidden");
    await tick();
    expect(api.keeps()).toHaveLength(1);
    const trees = api.trees().length;
    setVisibility("visible");
    await tick();
    expect(api.trees().length).toBe(trees + 1);
    expect(api.trees().at(-1)?.path).toBe("/tree");
  });

  it("a keep 429 says it is retrying and retries once after 10 s", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    let limited = false;
    api.s.override = (c) => {
      if (c.path.endsWith("/keep") && !limited) {
        limited = true;
        return { status: 429, body: { error: "rate" } };
      }
      return undefined;
    };
    await tick(IDLE_KEEP_MS);
    expect(h.result.current.notice?.message).toBe(NOTICES.retrying);
    expect(api.keeps()).toHaveLength(1);
    await tick(KEEP_RETRY_MS);
    expect(api.keeps()).toHaveLength(2);
    expect(h.onKept).toHaveBeenCalledTimes(1);
  });

  describe("a keep's retry after a 429 waits for what the person did since", () => {
    /** Three edits landed, and the idle keep got a 429: it retries in 10 s. */
    async function retrying(keeps = 1) {
      const h = await mount();
      await selectHeading(h);
      for (let i = 0; i < 3; i++) {
        await styleSelected(h, "textAlign", "center");
      }
      await tick();
      let limited = keeps;
      api.s.override = (c) => {
        if (c.path.endsWith("/keep") && limited > 0) {
          limited -= 1;
          return { status: 429, body: {} };
        }
        return undefined;
      };
      await tick(IDLE_KEEP_MS);
      expect(api.keeps()).toHaveLength(1);
      return h;
    }

    /** The retried keep comes 5 s after what just landed, and not before. */
    async function keptFiveSecondsLater(h: Hook, since = 0) {
      await tick(IDLE_KEEP_MS - since - 1);
      expect(api.keeps()).toHaveLength(1);
      expect(h.result.current.canUndo).toBe(true);
      await tick(1);
      expect(api.keeps()).toHaveLength(2);
      expect(h.onKept).toHaveBeenCalledTimes(1);
    }

    it.each<keyof typeof SECOND>(["edit", "undo"])(
      "an %s landed 9 s in: no keep until 5 s after it",
      async (name) => {
        const h = await retrying();
        await tick(KEEP_RETRY_MS - 1000);
        await SECOND[name].run(h);
        await tick();
        // The retry's time.
        await tick(1000);
        expect(api.keeps()).toHaveLength(1);
        await keptFiveSecondsLater(h, 1000);
      }
    );

    it.each<keyof typeof SECOND>(["edit", "undo"])(
      "an %s still out when the retry is due: no keep until 5 s after it lands",
      async (name) => {
        const h = await retrying();
        await tick(KEEP_RETRY_MS - 1000);
        const reply = holdNext(SECOND[name].match);
        await SECOND[name].run(h);
        await tick(3000);
        await act(async () => reply());
        await tick();
        expect(api.keeps()).toHaveLength(1);
        await keptFiveSecondsLater(h);
      }
    );

    it("an edit that fails after the retry was due: the draft is still kept", async () => {
      const h = await retrying();
      await tick(KEEP_RETRY_MS - 1000);
      const reply = holdNext(isOps);
      await SECOND.edit.run(h);
      await tick(3000);
      await act(async () => reply({ status: 500, body: {} }));
      await tick(IDLE_KEEP_MS);
      expect(api.keeps()).toHaveLength(2);
      expect(h.onKept).toHaveBeenCalledTimes(1);
    });

    it("an edit in between, then a second 429: the person is told, and the next edit saves", async () => {
      const h = await retrying(2);
      await tick(KEEP_RETRY_MS - 1000);
      await SECOND.edit.run(h);
      await tick();
      await tick(IDLE_KEEP_MS);
      expect(api.keeps()).toHaveLength(2);
      expect(h.result.current.notice?.message).toBe(
        "Couldn't save your changes: too many changes. They save on your next edit."
      );
      await SECOND.edit.run(h);
      await tick(IDLE_KEEP_MS);
      expect(api.keeps()).toHaveLength(3);
      expect(h.onKept).toHaveBeenCalledTimes(1);
    });
  });

  it("flush resolves keep while the keep didn't land, and saved once it did", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    api.s.override = (c) =>
      c.path.endsWith("/keep") ? { status: 429, body: {} } : undefined;
    let closed: FlushResult | undefined;
    await act(async () => {
      closed = await h.result.current.flush();
    });
    expect(closed).toBe("keep");
    api.s.override = undefined;
    await act(async () => {
      closed = await h.result.current.flush();
    });
    expect(closed).toBe("saved");
    expect(api.keeps()).toHaveLength(2);
  });

  it("unmount while the queue is busy cancels a pending keep retry", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    let releaseOps: (() => void) | undefined;
    api.s.override = (c) => {
      if (c.path.endsWith("/keep")) {
        return { status: 429, body: {} };
      }
      if (c.path === "/ops") {
        return new Promise<Reply>((resolve) => {
          releaseOps = () =>
            resolve({ status: 422, body: { error: "invalid_op" } });
        });
      }
      return undefined;
    };
    await tick(IDLE_KEEP_MS);
    expect(api.keeps()).toHaveLength(1);
    // A retry is armed; an edit holds the queue while the canvas unmounts.
    await styleSelected(h, "padding", "16px");
    await tick();
    h.unmount();
    await tick(KEEP_RETRY_MS);
    await act(async () => releaseOps?.());
    await tick(KEEP_RETRY_MS * 3);
    // The idle keep and the unmount keep; the retry never fires.
    expect(api.keeps()).toHaveLength(2);
  });

  it("flush resolves keep when a keep 409 drops the edits", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    api.s.override = (c) =>
      c.path.endsWith("/keep") ? { status: 409, body: {} } : undefined;
    let closed: FlushResult | undefined;
    await act(async () => {
      closed = await h.result.current.flush();
    });
    expect(closed).toBe("keep");
    expect(h.result.current.notice?.message).toBe(NOTICES.droppedElsewhere);
    // Nothing is left open now, so the next flush has nothing to lose.
    await act(async () => {
      closed = await h.result.current.flush();
    });
    expect(closed).toBe("saved");
  });

  it("an unmount keep that gets a 429 arms no retry on the unmounted canvas", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    api.s.override = (c) =>
      c.path.endsWith("/keep") ? { status: 429, body: {} } : undefined;
    h.unmount();
    await tick();
    expect(api.keeps()).toHaveLength(1);
    await tick(KEEP_RETRY_MS * 3);
    expect(api.keeps()).toHaveLength(1);
  });

  it("a render 429 keeps the last good frame and renders again once the budget allows", async () => {
    const h = await mount();
    await tick(0);
    expect(h.result.current.frame.html).toBe("<p>v1</p>");
    let limited = false;
    api.s.override = (c) => {
      if (c.path === "/render" && !limited) {
        limited = true;
        return {
          status: 429,
          body: { error: "rate" },
          headers: { "retry-after": "3" },
        };
      }
      return undefined;
    };
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick(RENDER_DEBOUNCE_MS);
    expect(h.result.current.frame.html).toBe("<p>v1</p>");
    expect(h.result.current.frame.error).toMatch(/Too many renders/);
    await tick(3000);
    expect(h.result.current.frame.html).toBe("<p>v2</p>");
    expect(h.result.current.frame.error).toBeNull();
  });

  it("a move queued behind a slow op moves the block it was made on, not the one selected since", async () => {
    const h = await mount();
    await selectHeading(h);
    const release = holdNextOps();
    await styleSelected(h, "textAlign", "center");
    await act(async () => {
      h.result.current.edit(({ targetId }) =>
        targetId
          ? {
              ops: [
                {
                  op: "move",
                  id: targetId,
                  parentId: `0#r${api.s.version}`,
                  index: 1,
                },
              ],
              select: { kind: "path", path: "0.1" },
            }
          : null
      );
    });
    await act(async () => {
      h.result.current.select(`0.1#b${api.s.version}`);
    });
    await act(async () => release());
    await tick();
    expect(api.ops()[1]?.body).toMatchObject({
      ops: [{ op: "move", id: "0.0#a2" }],
    });
  });

  it("refuses a new edit while an insert is pending, and accepts one once it has landed", async () => {
    const h = await mount();
    await selectHeading(h);
    const release = holdNextOps();
    await act(async () => {
      h.result.current.edit(
        ({ targetId }) =>
          targetId
            ? {
                ops: [
                  {
                    op: "insert",
                    parentId: `0#r${api.s.version}`,
                    index: 1,
                    node: { palette: "Text" },
                  },
                ],
                select: { kind: "path", path: "0.1" },
              }
            : null,
        { structural: true }
      );
    });
    expect(h.result.current.structuralPending).toBe(true);
    const setText = () =>
      act(async () => {
        h.result.current.edit(({ targetId }) =>
          targetId
            ? { ops: [{ op: "setText", id: targetId, text: "x" }] }
            : null
        );
      });
    await setText();
    await act(async () => release());
    await tick();
    expect(
      api.ops().map((c) => (c.body as { ops: [{ op: string }] }).ops[0].op)
    ).toEqual(["insert"]);
    expect(h.result.current.structuralPending).toBe(false);
    await setText();
    await tick();
    expect(api.ops()).toHaveLength(2);
  });

  it("refuses a new edit while an undo is pending", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    let releaseUndo: (() => void) | undefined;
    api.s.override = (c) =>
      c.path.endsWith("/undo")
        ? new Promise<Reply>((resolve) => {
            releaseUndo = () =>
              resolve({
                status: 200,
                body: { seq: 1, bundleHash: "hash-u", lastSeq: null },
              });
          })
        : undefined;
    await act(async () => {
      h.result.current.undo();
    });
    await tick();
    expect(h.result.current.structuralPending).toBe(true);
    await styleSelected(h, "padding", "16px");
    await act(async () => releaseUndo?.());
    await tick();
    expect(api.ops()).toHaveLength(1);
    expect(h.result.current.structuralPending).toBe(false);
  });

  it("marks the frame stale from an edit until the next render lands", async () => {
    const h = await mount();
    await tick(0);
    expect(h.result.current.frame.stale).toBe(false);
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    expect(h.result.current.frame.stale).toBe(true);
    await tick(RENDER_DEBOUNCE_MS);
    expect(h.result.current.frame.html).toBe("<p>v2</p>");
    expect(h.result.current.frame.stale).toBe(false);
  });

  it("a render that fails keeps the last good frame and shows the issues", async () => {
    const h = await mount();
    await tick(0);
    api.s.override = (c) =>
      c.path === "/render"
        ? {
            status: 200,
            body: { html: "", issues: [{ at: "module", message: "boom" }] },
          }
        : undefined;
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick(RENDER_DEBOUNCE_MS);
    expect(h.result.current.frame.html).toBe("<p>v1</p>");
    expect(h.result.current.frame.issues).toEqual([
      { at: "module", message: "boom" },
    ]);
  });

  it("insert below selects the new block at parentPath.(index+1)", async () => {
    const h = await mount();
    await selectHeading(h);
    await act(async () => {
      h.result.current.edit(() => ({
        ops: [
          {
            op: "insert",
            parentId: "0#r1",
            index: 1,
            node: { palette: "Button" },
          },
        ],
        select: { kind: "path", path: "0.1" },
      }));
    });
    await tick();
    expect(h.result.current.selectedId).toBe("0.1#b2");
  });

  it("remove clears the selection", async () => {
    const h = await mount();
    await selectHeading(h);
    await act(async () => {
      h.result.current.edit(({ targetId }) => ({
        ops: [{ op: "remove", id: targetId }],
        select: { kind: "clear" },
      }));
    });
    await tick();
    expect(h.result.current.selectedId).toBeNull();
  });
  describe("a new tree is taken as is, except after this session's own setText, setProp or setStyle", () => {
    it("an ops 409 drops a delete queued behind it instead of re-targeting it by path", async () => {
      const h = await mount();
      await selectHeading(h);
      // Elsewhere, a Text block went in above the heading: path 0.0 names it now.
      const elsewhere = {
        bundleHash: "hash-9",
        entry: "templates/t.tsx",
        codeOnly: false,
        codeOnlyReasons: [],
        codeNodes: [],
        issues: [],
        rootId: "0#r9",
        nodes: [
          {
            id: "0#r9",
            kind: "element",
            tag: "Html",
            childIds: ["0.0#t9", "0.1#a9", "0.2#b9"],
          },
          { id: "0.0#t9", kind: "element", tag: "Text", childIds: [] },
          { id: "0.1#a9", kind: "element", tag: "Heading", childIds: [] },
          { id: "0.2#b9", kind: "element", tag: "Text", childIds: [] },
        ],
      };
      let releaseOps: (() => void) | undefined;
      let changed = false;
      api.s.override = (c) => {
        if (c.path === "/ops" && !releaseOps) {
          return new Promise<Reply>((resolve) => {
            releaseOps = () => {
              changed = true;
              resolve(CONFLICT);
            };
          });
        }
        if (c.path.startsWith("/tree") && changed) {
          return { status: 200, body: elsewhere };
        }
        return undefined;
      };
      await styleSelected(h, "textAlign", "center");
      const { applied: removed } = await queueEdit(h, removal, true);
      await act(async () => releaseOps?.());
      await tick();
      expect(opKinds()).toEqual(["setStyle"]);
      await expect(removed).resolves.toBe(false);
      expect(h.result.current.notice?.message).toBe(NOTICES.blockChanged);
      expect(h.result.current.selectedId).toBeNull();
    });

    it("an ops 409 re-renders the frame at once", async () => {
      const h = await mount();
      await tick(0);
      await selectHeading(h);
      const before = api.renders().length;
      api.s.override = (c) => {
        if (c.path === "/ops") {
          api.s.version = 5;
          return CONFLICT;
        }
        return undefined;
      };
      await styleSelected(h, "textAlign", "center");
      await tick();
      expect(api.renders().length).toBe(before + 1);
      expect(h.result.current.frame.html).toBe("<p>v5</p>");
      expect(h.result.current.frame.shifted).toBe(false);
    });

    it("a keep 409 drops an edit queued behind it", async () => {
      const h = await mount();
      await selectHeading(h);
      await styleSelected(h, "textAlign", "center");
      await tick();
      api.s.override = (c) => {
        if (c.path.endsWith("/keep")) {
          api.s.version = 7;
          return CONFLICT;
        }
        return undefined;
      };
      // The edit is made while the keep is out, so it queues behind it.
      let flushed: Promise<FlushResult> = Promise.resolve("keep");
      let queued: Promise<boolean> = Promise.resolve(true);
      await act(async () => {
        flushed = h.result.current.flush();
        queued = h.result.current.edit(({ targetId }) =>
          targetId ? { ops: [padding(targetId)] } : null
        );
      });
      await tick();
      await expect(flushed).resolves.toBe("keep");
      await expect(queued).resolves.toBe(false);
      expect(api.ops()).toHaveLength(1);
      expect(h.result.current.notice?.message).toBe(NOTICES.blockChanged);
    });

    it("a keep 404 with the template changed since drops an edit queued behind it", async () => {
      const h = await mount();
      await selectHeading(h);
      await styleSelected(h, "textAlign", "center");
      await tick();
      api.s.override = (c) => {
        if (c.path.endsWith("/keep")) {
          api.s.version = 7;
          return { status: 404, body: { error: "not_found" } };
        }
        return undefined;
      };
      // The edit is made while the keep is out, so it queues behind it.
      let flushed: Promise<FlushResult> = Promise.resolve("keep");
      let queued: Promise<boolean> = Promise.resolve(true);
      await act(async () => {
        flushed = h.result.current.flush();
        queued = h.result.current.edit(({ targetId }) =>
          targetId ? { ops: [padding(targetId)] } : null
        );
      });
      await tick();
      await expect(flushed).resolves.toBe("saved");
      await expect(queued).resolves.toBe(false);
      expect(api.ops()).toHaveLength(1);
    });

    it("a draft 404 on the tree read after an edit drops the edit queued behind it", async () => {
      const h = await mount();
      await selectHeading(h);
      await styleSelected(h, "textAlign", "center");
      await tick();
      const release = holdNextOps();
      await styleSelected(h, "padding", "8px");
      const { applied: queued } = await queueEdit(h, removal, true);
      // The draft was kept elsewhere, with more changes on top, while the op was out.
      const held = api.s.override;
      api.s.override = (c) => {
        if (c.path.startsWith("/tree?turnId=")) {
          api.s.version = 8;
          return { status: 404, body: { error: "not_found" } };
        }
        return held?.(c);
      };
      await act(async () => release());
      await tick();
      expect(api.trees().at(-1)?.path).toBe("/tree");
      expect(opKinds()).toEqual(["setStyle", "setStyle"]);
      await expect(queued).resolves.toBe(false);
      expect(h.result.current.notice?.message).toBe(NOTICES.blockChanged);
    });

    it("an ops reply that doesn't parse drops the edit queued behind it", async () => {
      const h = await mount();
      await selectHeading(h);
      let releaseOps: (() => void) | undefined;
      api.s.override = (c) =>
        c.path === "/ops" && !releaseOps
          ? new Promise<Reply>((resolve) => {
              releaseOps = () => {
                api.s.version = 4;
                resolve({ status: 200, body: { unexpected: true } });
              };
            })
          : undefined;
      await styleSelected(h, "textAlign", "center");
      const { applied: queued } = await queueEdit(h, padding);
      await act(async () => releaseOps?.());
      await tick();
      expect(api.ops()).toHaveLength(1);
      await expect(queued).resolves.toBe(false);
      expect(h.result.current.notice?.message).toBe(NOTICES.blockChanged);
    });

    it("an insert sent without the structural flag still drops the edit queued behind it", async () => {
      const h = await mount();
      await selectHeading(h);
      const release = holdNextOps();
      await act(async () => {
        h.result.current.edit(() => ({ ops: [insertion()] }));
      });
      const { applied: queued } = await queueEdit(h, padding);
      await act(async () => release());
      await tick();
      expect(opKinds()).toEqual(["insert"]);
      await expect(queued).resolves.toBe(false);
    });

    it("an undo-all discard with the tree unchanged keeps the queued edit's block", async () => {
      const h = await mount();
      await selectHeading(h);
      await styleSelected(h, "textAlign", "center");
      await tick();
      await act(async () => {
        h.result.current.undo();
      });
      await tick();
      await selectHeading(h);
      await act(async () => {
        h.result.current.flush();
      });
      const { applied: queued } = await queueEdit(h, padding);
      await tick();
      expect(api.discards()).toHaveLength(1);
      await expect(queued).resolves.toBe(true);
      expect(opIds().at(-1)).toBe("0.0#a3");
    });

    it("a draft_limit whose keep gets a 409 doesn't retry the edit", async () => {
      const h = await mount();
      await selectHeading(h);
      await styleSelected(h, "textAlign", "center");
      await tick();
      api.s.override = (c) => {
        if (c.path === "/ops") {
          return {
            status: 422,
            body: { error: "draft_limit", message: "full" },
          };
        }
        return c.path.endsWith("/keep") ? CONFLICT : undefined;
      };
      await styleSelected(h, "padding", "8px");
      await tick();
      expect(api.keeps()).toHaveLength(1);
      expect(api.ops()).toHaveLength(2);
      expect(h.result.current.opError).toBe("full");
    });

    it("undo takes the tree as is: a selection whose id is gone clears, and the frame is shifted until the next render", async () => {
      const h = await mount();
      await tick(0);
      await selectHeading(h);
      await styleSelected(h, "textAlign", "center");
      await tick(RENDER_DEBOUNCE_MS);
      expect(h.result.current.selectedId).toBe("0.0#a2");
      expect(h.result.current.frame.shifted).toBe(false);
      await act(async () => {
        h.result.current.undo();
      });
      await tick();
      expect(h.result.current.selectedId).toBeNull();
      expect(h.result.current.frame.shifted).toBe(true);
      await tick(RENDER_DEBOUNCE_MS);
      expect(h.result.current.frame.html).toBe("<p>v3</p>");
      expect(h.result.current.frame.shifted).toBe(false);
    });

    it("an undo 404 reads the template's tree and takes it as is", async () => {
      const h = await mount();
      await selectHeading(h);
      await styleSelected(h, "textAlign", "center");
      await tick();
      api.s.override = (c) => {
        if (c.path.endsWith("/undo")) {
          api.s.version = 6;
          return { status: 404, body: { error: "not_found" } };
        }
        return undefined;
      };
      await act(async () => {
        h.result.current.undo();
      });
      await tick();
      expect(api.trees().at(-1)?.path).toBe("/tree");
      expect(h.result.current.tree?.rootId).toBe("0#r6");
      expect(h.result.current.selectedId).toBeNull();
    });

    it("coming back to the page after a change elsewhere drops a queued edit and clears the selection", async () => {
      const h = await mount();
      await selectHeading(h);
      const release = holdNextOps();
      await styleSelected(h, "textAlign", "center");
      await act(async () => {
        setVisibility("visible");
      });
      const { applied: queued } = await queueEdit(h, removal, true);
      // The edit's own tree read comes first, then the one on coming back.
      let reads = 0;
      const held = api.s.override;
      api.s.override = (c) => {
        if (c.path.startsWith("/tree")) {
          reads += 1;
          if (reads === 2) {
            api.s.version = 12;
          }
        }
        return held?.(c);
      };
      await act(async () => release());
      await tick();
      expect(opKinds()).toEqual(["setStyle"]);
      await expect(queued).resolves.toBe(false);
      expect(h.result.current.selectedId).toBeNull();
    });

    it("clears the selection when a change elsewhere puts a look-alike block, with the same id, at its path", async () => {
      const h = await mount();
      await selectHeading(h);
      expect(h.result.current.selectedId).toBe("0.0#a1");
      // Elsewhere, the heading was deleted and another Heading with the same
      // tag and literal props moved into 0.0: it carries the id "0.0#a1".
      const elsewhere = {
        bundleHash: "hash-elsewhere",
        entry: "templates/t.tsx",
        codeOnly: false,
        codeOnlyReasons: [],
        codeNodes: [],
        issues: [],
        rootId: "0#r1",
        nodes: [
          { id: "0#r1", kind: "element", tag: "Html", childIds: ["0.0#a1"] },
          { id: "0.0#a1", kind: "element", tag: "Heading", childIds: [] },
        ],
      };
      api.s.override = (c) =>
        c.path.startsWith("/tree")
          ? { status: 200, body: elsewhere }
          : undefined;
      await act(async () => {
        setVisibility("visible");
      });
      await tick();
      expect(h.result.current.tree?.bundleHash).toBe("hash-elsewhere");
      expect(h.result.current.selectedId).toBeNull();
    });

    it("coming back to an unchanged template keeps the selection, a queued edit's block and the frame", async () => {
      const h = await mount();
      await tick(0);
      await selectHeading(h);
      await styleSelected(h, "textAlign", "center");
      await tick(RENDER_DEBOUNCE_MS);
      await act(async () => {
        setVisibility("visible");
      });
      const { applied: queued } = await queueEdit(h, padding);
      await tick();
      await expect(queued).resolves.toBe(true);
      expect(opIds()[1]).toBe("0.0#a2");
      expect(h.result.current.frame.shifted).toBe(false);
    });

    it("a render that started before blocks moved leaves the frame shifted until a render of the new tree lands", async () => {
      const h = await mount();
      await tick(0);
      await selectHeading(h);
      await styleSelected(h, "textAlign", "center");
      await tick();
      let releaseRender: (() => void) | undefined;
      api.s.override = (c) => {
        if (c.path === "/render" && !releaseRender) {
          return new Promise<Reply>((resolve) => {
            releaseRender = () =>
              resolve({
                status: 200,
                body: { html: "<p>old</p>", issues: [] },
              });
          });
        }
        if (c.path.endsWith("/keep")) {
          api.s.version = 20;
          return CONFLICT;
        }
        return undefined;
      };
      await tick(RENDER_DEBOUNCE_MS);
      expect(releaseRender).toBeDefined();
      // The draft is dropped (changed elsewhere) while that render is out.
      await act(async () => {
        await h.result.current.flush();
      });
      expect(h.result.current.frame.shifted).toBe(true);
      await act(async () => releaseRender?.());
      expect(h.result.current.frame.html).toBe("<p>old</p>");
      expect(h.result.current.frame.shifted).toBe(true);
      await tick();
      expect(h.result.current.frame.html).toBe("<p>v20</p>");
      expect(h.result.current.frame.shifted).toBe(false);
    });

    it("a tree read that finds nothing changed while a render is out doesn't leave the frame shifted", async () => {
      const h = await mount();
      await tick(0);
      await selectHeading(h);
      let releaseRender: (() => void) | undefined;
      api.s.override = (c) => {
        if (c.path === "/render" && !releaseRender) {
          return new Promise<Reply>((resolve) => {
            releaseRender = () =>
              resolve({
                status: 200,
                body: { html: "<p>new</p>", issues: [] },
              });
          });
        }
        return c.path.endsWith("/keep")
          ? { status: 404, body: { error: "not_found" } }
          : undefined;
      };
      await queueEdit(h, removal, true);
      await tick();
      expect(h.result.current.frame.shifted).toBe(true);
      await tick(RENDER_DEBOUNCE_MS);
      expect(releaseRender).toBeDefined();
      // A keep 404 reads the template's tree: the same blocks as the session's.
      await act(async () => {
        await h.result.current.flush();
      });
      await act(async () => releaseRender?.());
      expect(h.result.current.frame.html).toBe("<p>new</p>");
      expect(h.result.current.frame.shifted).toBe(false);
    });
  });

  it("edit resolves false at once when refused, and undo is refused while a structural change is pending", async () => {
    const h = await mount();
    await selectHeading(h);
    const release = holdNextOps();
    await queueEdit(h, () => insertion(), true);
    expect(h.result.current.structuralPending).toBe(true);
    const { applied: refused } = await queueEdit(h, padding);
    await expect(refused).resolves.toBe(false);
    await act(async () => {
      h.result.current.undo();
    });
    await act(async () => release());
    await tick();
    expect(opKinds()).toEqual(["insert"]);
    expect(api.undos()).toHaveLength(0);
  });

  it("an edit that lands after unmount arms no render timer", async () => {
    const h = await mount();
    await selectHeading(h);
    const release = holdNextOps();
    await styleSelected(h, "textAlign", "center");
    h.unmount();
    const timers = vi.spyOn(globalThis, "setTimeout");
    await act(async () => release());
    await tick();
    expect(api.ops()).toHaveLength(1);
    expect(
      timers.mock.calls.filter(([, ms]) => ms === RENDER_DEBOUNCE_MS)
    ).toHaveLength(0);
  });

  it("a structural edit whose request never answers times out and releases the lock", async () => {
    const h = await mount();
    await selectHeading(h);
    api.s.override = (c) =>
      c.path === "/ops" ? new Promise<Reply>(() => undefined) : undefined;
    const { applied: applied } = await queueEdit(h, () => insertion(), true);
    await tick(EDITOR_TIMEOUT_MS - 1);
    expect(h.result.current.structuralPending).toBe(true);
    await tick(1);
    expect(h.result.current.structuralPending).toBe(false);
    expect(h.result.current.opError).toBe("Couldn't apply the change");
    await expect(applied).resolves.toBe(false);
  });

  it("a keep that never answers times out: flush resolves keep", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    api.s.override = (c) =>
      c.path.endsWith("/keep")
        ? new Promise<Reply>(() => undefined)
        : undefined;
    let settled: FlushResult | null = null;
    await act(async () => {
      h.result.current.flush().then((ok) => {
        settled = ok;
      });
    });
    await tick(SLOW_TIMEOUT_MS - 1);
    expect(settled).toBeNull();
    await tick(1);
    expect(settled).toBe("keep");
  });
  describe("a failed render or tree read never leaves the canvas stuck or pointing at another block", () => {
    /** Undo after one edit: blocks move, so the frame is shifted until a render lands. */
    async function shiftByUndo(h: Hook) {
      await selectHeading(h);
      await styleSelected(h, "textAlign", "center");
      await tick(RENDER_DEBOUNCE_MS);
      await act(async () => {
        h.result.current.undo();
      });
      await tick();
      expect(h.result.current.frame.shifted).toBe(true);
    }
    const clickable = (h: Hook, id: string) =>
      resolveFrameId(id, h.result.current.tree, h.result.current.frame);

    it("a render that fails while the frame is shifted is retried after 1 s, and clicks work once it lands", async () => {
      const h = await mount();
      await tick(0);
      await shiftByUndo(h);
      let failed = false;
      api.s.override = (c) => {
        if (c.path === "/render" && !failed) {
          failed = true;
          return { status: 500, body: { message: "renderer down" } };
        }
        return undefined;
      };
      await tick(RENDER_DEBOUNCE_MS);
      expect(h.result.current.frame.error).toBe("renderer down");
      expect(h.result.current.frame.shifted).toBe(true);
      expect(clickable(h, "0.0#a3")).toBeNull();
      await tick(RENDER_RETRY_MS[0] - 1);
      expect(h.result.current.frame.shifted).toBe(true);
      await tick(1);
      expect(h.result.current.frame.html).toBe("<p>v3</p>");
      expect(h.result.current.frame.error).toBeNull();
      expect(h.result.current.frame.shifted).toBe(false);
      expect(clickable(h, "0.0#a3")).toBe("0.0#a3");
    });

    it("a render that keeps failing while shifted is retried after 1 s, 2 s and 4 s, then shows the error with Retry and takes clicks again", async () => {
      const h = await mount();
      await tick(0);
      await shiftByUndo(h);
      api.s.override = (c) =>
        c.path === "/render"
          ? { status: 500, body: { message: "renderer down" } }
          : undefined;
      const before = api.renders().length;
      await tick(RENDER_DEBOUNCE_MS);
      for (const wait of RENDER_RETRY_MS) {
        expect(h.result.current.frame.retryable).toBe(false);
        await tick(wait);
      }
      // The first try and three retries, then no more on its own.
      expect(api.renders().length).toBe(before + 4);
      await tick(60_000);
      expect(api.renders().length).toBe(before + 4);
      const { frame } = h.result.current;
      expect(frame.error).toBe("renderer down");
      expect(frame.retryable).toBe(true);
      // Still the pre-undo frame: an id the tree has could name a look-alike,
      // so clicks stay dropped until a render lands.
      expect(frame.shifted).toBe(true);
      expect(clickable(h, "0.1#b3")).toBeNull();
      api.s.override = undefined;
      await act(async () => {
        h.result.current.retryRender();
      });
      await tick();
      expect(h.result.current.frame.html).toBe("<p>v3</p>");
      expect(h.result.current.frame.error).toBeNull();
      expect(h.result.current.frame.retryable).toBe(false);
      expect(h.result.current.frame.shifted).toBe(false);
      expect(clickable(h, "0.1#b3")).toBe("0.1#b3");
    });

    it("a render that fails while shifted makes no further request once the hook unmounts", async () => {
      const h = await mount();
      await tick(0);
      await shiftByUndo(h);
      api.s.override = (c) =>
        c.path === "/render"
          ? { status: 500, body: { message: "renderer down" } }
          : undefined;
      await tick(RENDER_DEBOUNCE_MS);
      expect(h.result.current.frame.error).toBe("renderer down");
      const before = api.renders().length;
      h.unmount();
      await tick(60_000);
      expect(api.renders().length).toBe(before);
    });

    it("an own Delete whose tree read fails clears the selection, so a second Delete sends nothing", async () => {
      const h = await mount();
      await selectHeading(h);
      let failRead = true;
      api.s.override = (c) => {
        if (c.path.startsWith("/tree?turnId=") && failRead) {
          failRead = false;
          return { status: 500, body: { message: "tree down" } };
        }
        return undefined;
      };
      // Not a "clear" hint: the selection must clear because the read failed.
      const remove = () =>
        act(async () => {
          h.result.current.edit(
            ({ targetId }) =>
              targetId ? { ops: [{ op: "remove", id: targetId }] } : null,
            { structural: true }
          );
        });
      await remove();
      await tick();
      expect(opKinds()).toEqual(["remove"]);
      expect(h.result.current.selectedId).toBeNull();
      expect(h.result.current.frame.shifted).toBe(true);
      expect(h.result.current.notice?.message).toBe(NOTICES.treeUnknown);
      await remove();
      await tick();
      expect(opKinds()).toEqual(["remove"]);
    });

    it("an edit queued behind an op whose tree read fails is dropped", async () => {
      const h = await mount();
      await selectHeading(h);
      const release = holdNextOps();
      await styleSelected(h, "textAlign", "center");
      const { applied: queued } = await queueEdit(h, padding);
      const held = api.s.override;
      api.s.override = (c) =>
        c.path.startsWith("/tree?turnId=")
          ? { status: 500, body: { message: "tree down" } }
          : held?.(c);
      await act(async () => release());
      await tick();
      expect(api.ops()).toHaveLength(1);
      await expect(queued).resolves.toBe(false);
    });

    it("an insert whose tree read finds the draft gone doesn't apply its selection hint to the template's tree", async () => {
      const h = await mount();
      await selectHeading(h);
      await styleSelected(h, "textAlign", "center");
      await tick();
      let gone = true;
      api.s.override = (c) => {
        if (c.path.startsWith("/tree?turnId=") && gone) {
          gone = false;
          return { status: 404, body: { error: "not_found" } };
        }
        return undefined;
      };
      await act(async () => {
        h.result.current.edit(
          () => ({
            ops: [insertion()],
            select: { kind: "path", path: "0.1" },
          }),
          { structural: true }
        );
      });
      await tick();
      expect(api.trees().at(-1)?.path).toBe("/tree");
      expect(h.result.current.selectedId).toBeNull();
    });

    it("a draft 404 on the tree read after an insert, then a failed template read, leaves nothing selected and says so", async () => {
      const h = await mount();
      await selectHeading(h);
      await styleSelected(h, "textAlign", "center");
      await tick();
      api.s.override = (c) => {
        if (c.path.startsWith("/tree?turnId=")) {
          return { status: 404, body: { error: "not_found" } };
        }
        if (c.path === "/tree") {
          return { status: 500, body: { message: "tree down" } };
        }
        return undefined;
      };
      await act(async () => {
        h.result.current.edit(
          () => ({
            ops: [insertion()],
            select: { kind: "path", path: "0.1" },
          }),
          { structural: true }
        );
      });
      await tick();
      expect(h.result.current.selectedId).toBeNull();
      expect(h.result.current.notice?.message).toBe(NOTICES.treeUnknown);
    });

    it("a retry read with no draft open adopts the template's hash, so the next edit sends it", async () => {
      const h = await mount();
      await selectHeading(h);
      await styleSelected(h, "textAlign", "center");
      await tick();
      let templateReads = 0;
      api.s.override = (c) => {
        if (c.path.startsWith("/tree?turnId=")) {
          return { status: 404, body: { error: "not_found" } };
        }
        if (c.path === "/tree") {
          templateReads += 1;
          if (templateReads === 1) {
            return { status: 500, body: { message: "tree down" } };
          }
          const v = api.s.version;
          return {
            status: 200,
            body: {
              bundleHash: "template-hash",
              entry: "templates/t.tsx",
              codeOnly: false,
              codeOnlyReasons: [],
              codeNodes: [],
              issues: [],
              rootId: `0#r${v}`,
              nodes: [
                {
                  id: `0#r${v}`,
                  kind: "element",
                  tag: "Html",
                  childIds: [`0.0#a${v}`],
                },
                {
                  id: `0.0#a${v}`,
                  kind: "element",
                  tag: "Heading",
                  childIds: [],
                },
              ],
            },
          };
        }
        return undefined;
      };
      await act(async () => {
        h.result.current.edit(() => ({ ops: [insertion()] }), {
          structural: true,
        });
      });
      await tick();
      expect(h.result.current.notice?.message).toBe(NOTICES.treeUnknown);
      await tick(RENDER_RETRY_MS[0]);
      expect(h.result.current.tree?.bundleHash).toBe("template-hash");
      await act(async () => {
        h.result.current.edit(() => ({
          ops: [padding(`0.0#a${api.s.version}`)],
        }));
      });
      await tick();
      expect(
        (api.ops().at(-1)?.body as { bundleHash: string }).bundleHash
      ).toBe("template-hash");
    });

    it.each([
      ["lands", [200]],
      ["is told to wait, then lands", [429, 200]],
    ])(
      "keeps saying the tree couldn't be read when the idle keep %s, until a good read",
      async (_, keeps) => {
        const h = await mount();
        await selectHeading(h);
        let down = false;
        let attempt = 0;
        api.s.override = (c) => {
          if (c.path.startsWith("/tree") && down) {
            return { status: 500, body: { message: "tree down" } };
          }
          if (c.path.endsWith("/keep") && keeps[attempt++] === 429) {
            return { status: 429, body: {} };
          }
          return undefined;
        };
        down = true;
        await styleSelected(h, "textAlign", "center");
        await tick();
        expect(h.result.current.notice?.message).toBe(NOTICES.treeUnknown);
        await tick(IDLE_KEEP_MS);
        if (keeps.length > 1) {
          await tick(KEEP_RETRY_MS);
        }
        expect(attempt).toBe(keeps.length);
        expect(h.result.current.treeStale).toBe(true);
        expect(h.result.current.notice?.message).toBe(NOTICES.treeUnknown);
        down = false;
        await act(async () => setVisibility("visible"));
        await tick(RENDER_RETRY_MS[2]);
        expect(h.result.current.treeStale).toBe(false);
        expect(h.result.current.notice).toBeNull();
      }
    );

    describe("after treeUnknown the tree is read again", () => {
      /** An own Delete whose first tree read fails; `after` answers the later ones. */
      async function deleteWithFailedRead(
        h: Hook,
        after: (c: Call) => Reply | undefined
      ) {
        await selectHeading(h);
        let failed = false;
        api.s.override = (c) => {
          if (c.path.startsWith("/tree")) {
            if (!failed) {
              failed = true;
              return { status: 500, body: { message: "tree down" } };
            }
            return after(c);
          }
          return undefined;
        };
        await act(async () => {
          h.result.current.edit(
            ({ targetId }) =>
              targetId ? { ops: [{ op: "remove", id: targetId }] } : null,
            { structural: true }
          );
        });
        await tick();
        expect(h.result.current.notice?.message).toBe(NOTICES.treeUnknown);
      }

      it("a retry that reads the tree adopts it and clears the notice", async () => {
        const h = await mount();
        await deleteWithFailedRead(h, () => undefined);
        const reads = api.trees().length;
        await tick(RENDER_RETRY_MS[0] - 1);
        expect(api.trees().length).toBe(reads);
        await tick(1);
        expect(api.trees().length).toBe(reads + 1);
        expect(h.result.current.tree?.rootId).toBe(`0#r${api.s.version}`);
        expect(h.result.current.notice).toBeNull();
        expect(h.result.current.treeError).toBeNull();
        expect(h.result.current.selectedId).toBeNull();
      });

      it("when every retry fails it stops, and the error stays", async () => {
        const h = await mount();
        await deleteWithFailedRead(h, () => ({
          status: 500,
          body: { message: "tree down" },
        }));
        const reads = api.trees().length;
        await tick(60_000);
        expect(api.trees().length).toBe(reads + RENDER_RETRY_MS.length);
        await tick(60_000);
        expect(api.trees().length).toBe(reads + RENDER_RETRY_MS.length);
        expect(h.result.current.treeError).toBe("tree down");
        expect(h.result.current.selectedId).toBeNull();
      });

      it("unmounting during a pending retry makes no further tree request", async () => {
        const h = await mount();
        await deleteWithFailedRead(h, () => undefined);
        const reads = api.trees().length;
        h.unmount();
        await tick(60_000);
        expect(api.trees().length).toBe(reads);
      });
    });
  });
});

describe("useCanvasEditor, a first edit whose reply is lost", () => {
  /** A first edit (`padding`) the API applied and the editor gave up on. */
  async function loseFirstEdit(
    store: ReturnType<typeof draftApi>,
    reply = noAnswer
  ) {
    const h = await mount();
    await selectHeading(h);
    store.loseNext(reply);
    await styleSelected(h, "padding", "8px");
    await tick(EDITOR_TIMEOUT_MS);
    return h;
  }

  it.each(Object.entries(LOST_REPLIES))(
    "%s: the next edit is applied, undoable and saved, and the lost one is not",
    async (_, reply) => {
      const store = draftApi();
      const h = await loseFirstEdit(store, reply);
      const told = h.result.current.opError;

      await styleSelected(h, "margin", "16px");
      await tick(RENDER_DEBOUNCE_MS);
      // The next edit lands, alone in a new draft: the lost edit's is gone.
      expect(store.open().map(opKeys)).toEqual([["margin"]]);
      expect(told).toBe("Couldn't apply the change");
      expect(h.result.current.opError).toBeNull();
      expect(h.result.current.canUndo).toBe(true);

      await styleSelected(h, "color", "red");
      await tick();
      await undoNow(h);
      await tick();
      expect(store.open().map(opKeys)).toEqual([["margin"]]);

      await tick(IDLE_KEEP_MS);
      expect(opKeys(store.saved())).toEqual(["margin"]);
      expect(store.open()).toEqual([]);
      // Only the lost edit's turn is discarded.
      expect(discardPaths()).toEqual([`/drafts/${turnIds()[0]}`]);
      expect(turnIds()[1]).not.toBe(turnIds()[0]);
    }
  );

  it("an op that never reached the API: the next edit starts a new draft and is saved", async () => {
    const store = draftApi();
    const drafts = api.s.override;
    let down = true;
    api.s.override = (c) => {
      if (c.path === "/ops" && down) {
        down = false;
        return Promise.reject(new TypeError("Load failed"));
      }
      return drafts?.(c);
    };
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "padding", "8px");
    await tick();
    expect(h.result.current.opError).toBe("Couldn't apply the change");
    await styleSelected(h, "margin", "16px");
    await tick(IDLE_KEEP_MS);
    expect(opKeys(store.saved())).toEqual(["margin"]);
    // The discard finds nothing, and says nothing about it.
    expect(discardPaths()).toEqual([`/drafts/${turnIds()[0]}`]);
    expect(h.result.current.notice).toBeNull();
  });

  it.each<[string, () => Reply | Promise<Reply>]>([
    ["finds no draft (404)", () => ({ status: 404, body: {} })],
    ["can't get through", () => Promise.reject(new TypeError("Load failed"))],
    ["is never answered", noAnswer],
  ])(
    "a discard that %s: the next edit still lands in a new draft and is saved",
    async (_, miss) => {
      const store = draftApi();
      const drafts = api.s.override;
      api.s.override = (c) => (c.method === "DELETE" ? miss() : drafts?.(c));
      const h = await loseFirstEdit(store);
      // The discard holds up neither the refusal nor the next edit.
      expect(h.result.current.opError).toBe("Couldn't apply the change");
      await styleSelected(h, "margin", "16px");
      await tick();
      expect(h.result.current.canUndo).toBe(true);
      await tick(IDLE_KEEP_MS);
      expect(opKeys(store.saved())).toEqual(["margin"]);
      // The draft left behind: the editor never writes to it or keeps it.
      expect(store.open().map(opKeys)).toEqual([["padding"]]);
      const [left, next] = turnIds();
      expect(next).not.toBe(left);
      expect(discardPaths()).toEqual([`/drafts/${left}`]);
      expect(api.keeps().map((c) => c.path)).toEqual([`/drafts/${next}/keep`]);
      await tick(EDITOR_TIMEOUT_MS);
      expect(h.result.current.notice).toBeNull();
      expect(api.discards()).toHaveLength(1);
    }
  );

  it("the retry after a draft_limit keep loses its reply: the edit after it is applied and saved", async () => {
    const store = draftApi();
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    const drafts = api.s.override;
    let full = true;
    api.s.override = (c) => {
      if (c.path === "/ops" && full) {
        full = false;
        store.loseNext(noAnswer);
        return { status: 422, body: { error: "draft_limit", message: "full" } };
      }
      return drafts?.(c);
    };
    await styleSelected(h, "padding", "8px");
    await tick(EDITOR_TIMEOUT_MS);
    await styleSelected(h, "margin", "16px");
    await tick(IDLE_KEEP_MS);
    expect(opKeys(store.saved())).toEqual(["textAlign", "margin"]);
    expect(store.open()).toEqual([]);
  });

  it("a flush queued behind the lost edit resolves keep, so the view stays; the next is saved", async () => {
    const store = draftApi();
    const h = await mount();
    await selectHeading(h);
    store.loseNext(noAnswer);
    await styleSelected(h, "padding", "8px");
    let left: FlushResult | null = null;
    await act(async () => {
      h.result.current.flush().then((r) => {
        left = r;
      });
    });
    await tick(EDITOR_TIMEOUT_MS);
    expect(left).toBe("keep");
    expect(h.result.current.opError).toBe("Couldn't apply the change");
    await expect(h.result.current.flush()).resolves.toBe("saved");
  });

  it("a flush called once the failure is showing is saved", async () => {
    const h = await loseFirstEdit(draftApi());
    await expect(h.result.current.flush()).resolves.toBe("saved");
  });

  it("an unmount before the lost reply discards nothing: nobody was told, so the draft stays", async () => {
    const store = draftApi();
    const h = await mount();
    await selectHeading(h);
    store.loseNext(noAnswer);
    await styleSelected(h, "padding", "8px");
    h.unmount();
    await tick(EDITOR_TIMEOUT_MS);
    expect(api.discards()).toEqual([]);
    expect(store.open().map(opKeys)).toEqual([["padding"]]);
  });

  it("a refused op keeps the turnId and discards nothing", async () => {
    draftApi();
    const drafts = api.s.override;
    api.s.override = (c) =>
      c.path === "/ops"
        ? { status: 429, body: { error: "rate_limited" } }
        : drafts?.(c);
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "padding", "8px");
    await styleSelected(h, "margin", "16px");
    await tick();
    expect(turnIds()[1]).toBe(turnIds()[0]);
    expect(api.discards()).toEqual([]);
  });

  it("with a draft open, a lost reply keeps the draft: the next edit's 409 reads it", async () => {
    const store = draftApi();
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    // No answer would take 10 s, and the idle keep would save the draft.
    store.loseNext(LOST_REPLIES["a dropped connection"] as LostReply);
    await styleSelected(h, "padding", "8px");
    await tick();
    await styleSelected(h, "margin", "16px");
    await tick();
    expect(api.trees().at(-1)?.path).toBe(`/tree?turnId=${turnIds()[0]}`);
    expect(api.discards()).toEqual([]);
    expect(store.open().map(opKeys)).toEqual([["textAlign", "padding"]]);
  });
});

describe("useCanvasEditor, a failure message with more queued behind it", () => {
  const NOT_APPLIED = "Couldn't apply the change";

  it.each<[string, Reply, string]>([
    ["gets a 429", { status: 429, body: {} }, NOT_APPLIED],
    [
      "is refused",
      {
        status: 422,
        body: { error: "invalid_op", message: "op 0: nope", opIndex: 0 },
      },
      "op 0: nope",
    ],
    ["fails", { status: 500, body: {} }, NOT_APPLIED],
  ])(
    "an edit queued behind one that %s lands, and the message stays until the next edit is made",
    async (_, outcome, message) => {
      const h = await mount();
      await selectHeading(h);
      const reply = holdNext(isOps);
      await styleSelected(h, "padding", "8px");
      const next = await queueEdit(h, (id) => ({
        ...padding(id),
        key: "margin",
      }));
      await act(async () => reply(outcome));
      await tick();
      await expect(next.applied).resolves.toBe(true);
      expect(h.result.current.opError).toBe(message);

      await styleSelected(h, "color", "red");
      await tick();
      expect(h.result.current.opError).toBeNull();
    }
  );

  it("an edit queued behind a lost first one lands, and the message stays", async () => {
    const store = draftApi();
    const h = await mount();
    await selectHeading(h);
    store.loseNext(noAnswer);
    await styleSelected(h, "padding", "8px");
    await styleSelected(h, "margin", "16px");
    await tick(EDITOR_TIMEOUT_MS);
    expect(store.open().map(opKeys)).toEqual([["margin"]]);
    expect(h.result.current.opError).toBe(NOT_APPLIED);
  });

  it("an undo queued behind a failed edit lands, and the message stays until the next undo", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await styleSelected(h, "color", "red");
    await tick();
    const reply = holdNext(isOps);
    await styleSelected(h, "padding", "8px");
    await undoNow(h);
    await act(async () => reply({ status: 429, body: {} }));
    await tick();
    expect(api.undos()).toHaveLength(1);
    expect(h.result.current.opError).toBe(NOT_APPLIED);

    await undoNow(h);
    await tick();
    expect(h.result.current.opError).toBeNull();
  });

  it("an undo with nothing to undo leaves the message", async () => {
    const h = await mount();
    await selectHeading(h);
    api.s.override = (c) => (isOps(c) ? { status: 429, body: {} } : undefined);
    await styleSelected(h, "padding", "8px");
    await tick();
    await undoNow(h);
    await tick();
    expect(h.result.current.opError).toBe(NOT_APPLIED);
  });

  /** One edit landed and one staged whose reply was lost: Undo gets `not_last`. */
  async function lostSecondEdit() {
    const store = draftApi();
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    store.loseNext(LOST_REPLIES["a dropped connection"] as LostReply);
    await styleSelected(h, "padding", "8px");
    await tick();
    return { h, store };
  }

  it("an Undo that takes nothing back leaves the message up", async () => {
    const { h, store } = await lostSecondEdit();
    await undoNow(h);
    await tick();
    expect(api.undos()).toHaveLength(1);
    expect(store.open().map(opKeys)).toEqual([["textAlign", "padding"]]);
    expect(h.result.current.opError).toBe(NOT_APPLIED);
  });

  it("an Undo that lands takes the earlier message down", async () => {
    draftApi();
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    const reply = holdNext(isOps);
    await styleSelected(h, "padding", "8px");
    await act(async () => reply({ status: 429, body: {} }));
    await tick();
    expect(h.result.current.opError).toBe(NOT_APPLIED);

    await undoNow(h);
    await tick();
    expect(h.result.current.canUndo).toBe(false);
    expect(h.result.current.opError).toBeNull();
  });

  it("an Undo queued behind an edit that fails lands, and the message stays", async () => {
    draftApi();
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    const reply = holdNext(isOps);
    await styleSelected(h, "padding", "8px");
    await undoNow(h);
    await act(async () => reply({ status: 429, body: {} }));
    await tick();
    expect(h.result.current.canUndo).toBe(false);
    expect(h.result.current.opError).toBe(NOT_APPLIED);
  });
});

// A queued read that ran after the editor had gone joined the query the next
// editor would share, and revived a retry that leaving had cancelled.
describe("useCanvasEditor, a read still queued when the editor goes", () => {
  const treeReads = () => api.s.calls.filter(isTreeRead);

  it("the first read isn't made", async () => {
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    // Not awaited: the read is queued and hasn't started.
    const hook = renderHook(
      () => useCanvasEditor({ orgSlug: "acme", templateId: "tpl_1" }),
      { wrapper }
    );
    hook.unmount();
    await tick();
    expect(treeReads()).toHaveLength(0);
  });

  it("a tab-return read isn't made", async () => {
    const h = await mount();
    act(() => setVisibility("visible"));
    h.unmount();
    await tick();
    expect(treeReads()).toHaveLength(1);
  });
});

describe("useCanvasEditor text edits", () => {
  const RUNS = [
    { type: "text" as const, text: "Hello ", marks: [] },
    { type: "text" as const, text: "you", marks: [{ type: "bold" as const }] },
  ];
  const block = () => `0.1#b${api.s.version}`;
  const REFUSED_RUNS = [
    { type: "text" as const, text: "Hello {{plan}}", marks: [] },
  ];
  const REFUSAL: Reply = {
    status: 422,
    body: {
      error: "invalid_op",
      message: "op 0 (setInline): <A> only takes plain text",
      opIndex: 0,
    },
  };

  /**
   * A stand-in for the frame and its island, its current document loaded.
   * `onFinish` is how the island answers the editor's finish while editing:
   * commit the runs (the default), cancel, or say nothing. Like the island,
   * it then waits read-only for `saved` or `refused`; after a refusal a
   * finish is answered `held` (the runs didn't change), unless `silent`.
   */
  function bindFrame(
    h: Hook,
    onFinish: "commit" | "cancel" | "silent" = "commit"
  ) {
    const posted: FrameCommand[] = [];
    let island: { id: string; state: "editing" | "saving" | "refused" } | null =
      null;
    // Numbers the stand-in island's commits, as the island does.
    let commits = 0;
    const edits = () => h.result.current.frameEdits;
    const channel = {
      post: vi.fn((c: FrameCommand) => {
        posted.push(c);
        if (c.type === "wraps-canvas:edit") {
          island = { id: c.id, state: "editing" };
        } else if (
          c.type === "wraps-canvas:saved" ||
          c.type === "wraps-canvas:cancel"
        ) {
          island = null;
        } else if (c.type === "wraps-canvas:refused" && island) {
          island.state = "refused";
        } else if (
          c.type === "wraps-canvas:finish" &&
          island &&
          onFinish !== "silent"
        ) {
          const { id, state } = island;
          if (state === "refused") {
            edits().onHeld(id);
          } else if (state === "editing" && onFinish === "commit") {
            island.state = "saving";
            commits += 1;
            edits().onCommit(id, RUNS, commits);
          } else if (state === "editing") {
            island = null;
            edits().onCancelled(id);
          }
        }
      }),
      focus: vi.fn(),
      ready: vi.fn(() => loaded),
    };
    let loaded = true;
    act(() => h.result.current.frameEdits.bindChannel(channel));
    return {
      channel,
      posted,
      /** The frame took a new srcDoc whose document hasn't fired `load` yet. */
      newDocument: () => {
        loaded = false;
      },
      /** That document's `load`. */
      load: () => {
        loaded = true;
        island = null;
        act(() => h.result.current.frameEdits.onFrameLoad());
      },
      /** The frame unmounted (the view stopped showing it), the island in it too. */
      unbind: () => {
        island = null;
        act(() => h.result.current.frameEdits.bindChannel(null));
      },
      edits: () => posted.filter((c) => c.type === "wraps-canvas:edit"),
      /** The editor's answers to commits. */
      answers: () =>
        posted.filter(
          (c) =>
            c.type === "wraps-canvas:saved" || c.type === "wraps-canvas:refused"
        ),
      /** Enter in the island: sends its runs as the island would, also after a refusal. */
      enter: (runs: typeof RUNS | typeof REFUSED_RUNS) => {
        const at = island;
        if (at && at.state !== "saving") {
          at.state = "saving";
          commits += 1;
          act(() => edits().onCommit(at.id, runs, commits));
        }
      },
      /** Escape in the island. */
      escape: () => {
        const at = island;
        if (at && at.state !== "saving") {
          island = null;
          act(() => edits().onCancelled(at.id));
        }
      },
    };
  }

  async function openEdit(h: Hook, id = block()) {
    await act(async () => {
      h.result.current.requestEdit(id);
    });
    await tick();
  }

  const setInlines = () =>
    api
      .ops()
      .map((c) => (c.body as { ops: [{ op: string; id: string }] }).ops[0])
      .filter((o) => o.op === "setInline");

  it("opens on the read's block with its runs and the island URL, then commits once as one setInline", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    const id = block();
    await openEdit(h, id);
    expect(api.inlines()[0]?.path).toBe(
      `/inline?nodeId=${encodeURIComponent(id)}`
    );
    expect(frame.edits()).toEqual([
      expect.objectContaining({
        type: "wraps-canvas:edit",
        id,
        runs: [{ type: "text", text: "Hello", marks: [] }],
        variables: ["firstName"],
        newStringOnlyMarks: ["link"],
        islandUrl: `${window.location.origin}${ISLAND_PATH}`,
      }),
    ]);
    expect(frame.channel.focus).toHaveBeenCalled();
    expect(h.result.current.textEdit).toEqual({ phase: "open", id });
    await act(async () => {
      h.result.current.frameEdits.onCommit(id, RUNS, 1);
      h.result.current.frameEdits.onCommit(id, RUNS, 2);
    });
    await tick(RENDER_DEBOUNCE_MS);
    expect(api.ops().map((c) => (c.body as { ops: unknown[] }).ops)).toEqual([
      [{ op: "setInline", id, runs: RUNS }],
    ]);
    expect(h.result.current.textEdit).toBeNull();
    // The selection follows the block by path, and the frame re-renders.
    expect(h.result.current.selectedId).toBe(block());
    expect(api.renders()).toHaveLength(2);
  });

  it("a read from an API without newStringOnlyMarks opens with none", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    api.s.override = (c) =>
      c.path.startsWith("/inline")
        ? {
            status: 200,
            body: {
              bundleHash: `hash-${api.s.version}`,
              ok: true,
              blockId: block(),
              runs: [{ type: "text", text: "Hello", marks: [] }],
              stringOnly: false,
              plainOnly: false,
              stringOnlyKeys: [],
              keyNodeIds: {},
              variables: [],
            },
          }
        : undefined;
    await openEdit(h);
    expect(frame.edits()).toEqual([
      expect.objectContaining({ newStringOnlyMarks: [] }),
    ]);
  });

  it("drops a commit with no session, for another block, or after the session ended", async () => {
    const h = await mount();
    bindFrame(h);
    act(() => h.result.current.frameEdits.onCommit(block(), RUNS, 1));
    await openEdit(h);
    act(() => h.result.current.frameEdits.onCommit("0.0#a1", RUNS, 1));
    act(() => h.result.current.frameEdits.onCancelled("0.0#a1"));
    expect(h.result.current.textEdit?.phase).toBe("open");
    act(() => h.result.current.frameEdits.onCancelled(block()));
    expect(h.result.current.textEdit).toBeNull();
    act(() => h.result.current.frameEdits.onCommit(block(), RUNS, 1));
    await tick();
    expect(api.ops()).toHaveLength(0);
  });

  it("reads with the open draft's turnId, and refuses while the preview is behind the tree", async () => {
    const h = await mount();
    bindFrame(h);
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick();
    // The edit landed, its render hasn't: the frame's ids are a version behind.
    await act(async () => {
      h.result.current.requestEdit(block());
    });
    expect(h.result.current.notice?.message).toBe(NOTICES.waitForPreview);
    expect(api.inlines()).toHaveLength(0);
    await tick(RENDER_DEBOUNCE_MS);
    await openEdit(h);
    const turnId = (api.ops()[0]?.body as { turnId: string }).turnId;
    expect(api.inlines()[0]?.path).toContain(`turnId=${turnId}`);
  });

  it("while open, renders, the idle keep and the tab-return refresh wait; they run when it ends", async () => {
    const h = await mount();
    bindFrame(h);
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick(RENDER_DEBOUNCE_MS);
    await openEdit(h);
    const renders = api.renders().length;
    const trees = api.trees().length;
    await tick(IDLE_KEEP_MS * 2);
    act(() => setVisibility("visible"));
    act(() => h.result.current.retryRender());
    await tick(RENDER_DEBOUNCE_MS);
    expect(api.keeps()).toHaveLength(0);
    expect(api.renders()).toHaveLength(renders);
    expect(api.trees()).toHaveLength(trees);
    act(() => h.result.current.frameEdits.onCancelled(block()));
    await tick();
    expect(api.renders()).toHaveLength(renders + 1);
    expect(api.trees()).toHaveLength(trees + 1);
    await tick(IDLE_KEEP_MS);
    expect(api.keeps()).toHaveLength(1);
  });

  it("flush ends the edit first: its setInline goes before the keep (Publish, Duplicate, a view switch)", async () => {
    const h = await mount();
    bindFrame(h, "commit");
    await openEdit(h);
    let kept: Promise<FlushResult> = Promise.resolve("keep");
    await act(async () => {
      kept = h.result.current.flush();
    });
    await tick();
    await expect(kept).resolves.toBe("saved");
    expect(setInlines()).toHaveLength(1);
    const order = api.s.calls
      .filter((c) => c.path === "/ops" || c.path.endsWith("/keep"))
      .map((c) => (c.path === "/ops" ? "ops" : "keep"));
    expect(order).toEqual(["ops", "keep"]);
  });

  /** Opens a session, then commits runs the engine refuses (while `refuse` holds). */
  async function refusedCommit(h: Hook) {
    let refuse = true;
    api.s.override = (c) => (c.path === "/ops" && refuse ? REFUSAL : undefined);
    await openEdit(h);
    const id = block();
    await act(async () => {
      h.result.current.frameEdits.onCommit(id, REFUSED_RUNS, 1);
    });
    await tick();
    return {
      id,
      accept: () => {
        refuse = false;
      },
    };
  }

  it("a press in the dashboard finishes an open edit: its commit saves, then the island is told saved and the session ends", async () => {
    const h = await mount();
    const frame = bindFrame(h, "commit");
    await openEdit(h);
    const id = block();
    await act(async () => {
      window.dispatchEvent(new Event("pointerdown"));
    });
    await tick();
    expect(frame.posted.map((c) => c.type)).toEqual([
      "wraps-canvas:edit",
      "wraps-canvas:finish",
      "wraps-canvas:saved",
    ]);
    expect(frame.answers()).toEqual([
      { type: "wraps-canvas:saved", id, seq: expect.any(Number) },
    ]);
    expect(setInlines()).toHaveLength(1);
    expect(h.result.current.textEdit).toBeNull();
  });

  it("while its commit saves the session stays: one setInline, no render, and it ends on saved with the held render", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    await openEdit(h);
    const id = block();
    const release = holdNextOps();
    const renders = api.renders().length;
    frame.enter(RUNS);
    await tick();
    expect(h.result.current.textEdit).toEqual({ phase: "saving", id });
    // A second commit while saving is dropped.
    act(() => h.result.current.frameEdits.onCommit(id, RUNS, 1));
    await tick(RENDER_DEBOUNCE_MS);
    expect(setInlines()).toHaveLength(1);
    expect(frame.answers()).toEqual([]);
    expect(api.renders()).toHaveLength(renders);
    await act(async () => {
      release();
    });
    await tick();
    expect(frame.answers()).toEqual([
      { type: "wraps-canvas:saved", id, seq: expect.any(Number) },
    ]);
    expect(h.result.current.textEdit).toBeNull();
    expect(api.renders()).toHaveLength(renders + 1);
  });

  it("a block selected while the commit saves stays selected once it lands; a selection in the edited block follows it", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    await openEdit(h);
    await act(async () => {
      h.result.current.select(block());
    });
    let release = holdNextOps();
    frame.enter(RUNS);
    await tick();
    await selectHeading(h);
    await act(async () => {
      release();
    });
    await tick();
    expect(h.result.current.textEdit).toBeNull();
    expect(h.result.current.selectedId).toBe(`0.0#a${api.s.version}`);
    // Selected in the block (a mark inside it): the block is selected after.
    await tick(RENDER_DEBOUNCE_MS);
    await openEdit(h);
    await act(async () => {
      h.result.current.select(`0.1.0#m${api.s.version}`);
    });
    release = holdNextOps();
    frame.enter(RUNS);
    await tick();
    await act(async () => {
      release();
    });
    await tick();
    expect(h.result.current.selectedId).toBe(block());
  });

  it("a commit the engine refuses keeps the island open with the reason: no render, no reload, and flush resolves text without keeping", async () => {
    const h = await mount();
    await selectHeading(h);
    await styleSelected(h, "padding", "8px");
    await tick(RENDER_DEBOUNCE_MS);
    const frame = bindFrame(h);
    const renders = api.renders().length;
    const { id } = await refusedCommit(h);
    expect(frame.answers()).toEqual([
      {
        type: "wraps-canvas:refused",
        seq: expect.any(Number),
        id,
        reason: "<A> only takes plain text",
        retry: true,
      },
    ]);
    expect(h.result.current.textEdit).toEqual({ phase: "refused", id });
    expect(h.result.current.opError).toBeNull();
    expect(api.renders()).toHaveLength(renders);
    let flushed: Promise<FlushResult> = Promise.resolve("keep");
    await act(async () => {
      flushed = h.result.current.flush();
    });
    await tick();
    await expect(flushed).resolves.toBe("text");
    expect(h.result.current.notice?.message).toBe(NOTICES.fixText);
    // The unchanged runs aren't sent again, and the draft isn't kept without them.
    expect(setInlines()).toHaveLength(1);
    expect(api.keeps()).toHaveLength(0);
    expect(h.result.current.textEdit).toEqual({ phase: "refused", id });
  });

  it("after a refusal only Enter sends again: the retry saves, and the next flush keeps", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    const { id, accept } = await refusedCommit(h);
    // A press in the dashboard: the island holds the unchanged runs.
    await act(async () => {
      window.dispatchEvent(new Event("pointerdown"));
    });
    await tick(FINISH_TIMEOUT_MS);
    expect(setInlines()).toHaveLength(1);
    expect(h.result.current.textEdit).toEqual({ phase: "refused", id });
    accept();
    frame.enter(REFUSED_RUNS);
    await tick();
    expect(setInlines()).toHaveLength(2);
    expect(frame.answers().at(-1)).toEqual({
      type: "wraps-canvas:saved",
      id,
      seq: expect.any(Number),
    });
    expect(h.result.current.textEdit).toBeNull();
    let flushed: Promise<FlushResult> = Promise.resolve("keep");
    await act(async () => {
      flushed = h.result.current.flush();
    });
    await tick();
    await expect(flushed).resolves.toBe("saved");
    expect(api.keeps()).toHaveLength(1);
  });

  it("Escape after a refusal ends the session with no render and no new document: the island puts the template's text back", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    const renders = api.renders().length;
    await refusedCommit(h);
    frame.escape();
    await tick(RENDER_DEBOUNCE_MS);
    expect(h.result.current.textEdit).toBeNull();
    expect(api.renders()).toHaveLength(renders);
    expect(frame.edits()).toHaveLength(1);
  });

  const HELLO = [{ type: "text", text: "Hello", marks: [] }];

  /**
   * What the API answers after a 409: the tree read returns `body`, then the
   * block's text read at that tree has `runs` (by default the runs a session
   * opens with).
   */
  function refreshedTo(
    id: string,
    body: Record<string, unknown>,
    runs: unknown[] = HELLO
  ): Override {
    return (c) => {
      if (!c.path.startsWith("/tree")) {
        return undefined;
      }
      api.s.override = (d) => {
        if (!d.path.startsWith("/inline")) {
          return undefined;
        }
        api.s.override = undefined;
        return {
          status: 200,
          body: {
            ok: true,
            bundleHash: body.bundleHash,
            blockId: id,
            runs,
            stringOnly: false,
            plainOnly: false,
            stringOnlyKeys: [],
            newStringOnlyMarks: [],
            keyNodeIds: {},
            variables: [],
          },
        };
      };
      return { status: 200, body };
    };
  }

  /** Opens a session and commits it into a 409, then the API answers as `refreshedTo`. */
  async function conflictedCommit(
    h: Hook,
    tree: (id: string) => Record<string, unknown>,
    runs: unknown[] = HELLO
  ) {
    await openEdit(h);
    const id = block();
    api.s.override = (c) => {
      if (c.path !== "/ops") {
        return undefined;
      }
      api.s.override = refreshedTo(id, tree(id), runs);
      return CONFLICT;
    };
    await act(async () => {
      h.result.current.frameEdits.onCommit(id, RUNS, 1);
    });
    await tick();
    return id;
  }
  /** The template as another editor left it: the heading changed, and the text block is `blockId`. */
  const elsewhere = (blockId: string) => ({
    bundleHash: "hash-elsewhere",
    entry: "templates/t.tsx",
    codeOnly: false,
    codeOnlyReasons: [],
    codeNodes: [],
    issues: [],
    rootId: "0#rX",
    nodes: [
      {
        id: "0#rX",
        kind: "element",
        tag: "Html",
        childIds: ["0.0#aX", blockId],
      },
      { id: "0.0#aX", kind: "element", tag: "Heading", childIds: [] },
      { id: blockId, kind: "element", tag: "Text", childIds: [] },
    ],
  });

  it("a 409 with the block still in the refreshed tree: refused with retry, and Enter sends it again at the new bundleHash", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    const id = await conflictedCommit(h, (blockId) => elsewhere(blockId));
    expect(frame.answers()).toEqual([
      {
        type: "wraps-canvas:refused",
        seq: expect.any(Number),
        id,
        reason: CHANGED_ELSEWHERE,
        retry: true,
      },
    ]);
    expect(h.result.current.tree?.bundleHash).toBe("hash-elsewhere");
    expect(h.result.current.textEdit).toEqual({ phase: "refused", id });
    const renders = api.renders().length;
    frame.enter(RUNS);
    await tick();
    expect(setInlines()).toHaveLength(2);
    expect((api.ops().at(-1)?.body as { bundleHash: string }).bundleHash).toBe(
      "hash-elsewhere"
    );
    expect(frame.answers().at(-1)).toEqual({
      type: "wraps-canvas:saved",
      id,
      seq: expect.any(Number),
    });
    expect(h.result.current.textEdit).toBeNull();
    // The render held since the 409 runs once the session ends.
    expect(api.renders().length).toBeGreaterThan(renders);
  });

  it("a 409 whose tree no longer has the block: refused without retry, flush resolves text, and Escape closes and renders", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    const id = await conflictedCommit(h, () => elsewhere("0.1#gone"));
    expect(frame.answers()).toEqual([
      {
        type: "wraps-canvas:refused",
        seq: expect.any(Number),
        id,
        reason: CHANGED_ELSEWHERE,
        retry: false,
      },
    ]);
    let flushed: Promise<FlushResult> = Promise.resolve("keep");
    await act(async () => {
      flushed = h.result.current.flush();
    });
    await tick();
    await expect(flushed).resolves.toBe("text");
    expect(setInlines()).toHaveLength(1);
    const renders = api.renders().length;
    frame.escape();
    await tick();
    expect(h.result.current.textEdit).toBeNull();
    expect(api.renders()).toHaveLength(renders + 1);
  });

  it("a 409 whose block is still there but its text changed elsewhere: refused without retry, so Enter sends nothing over the other change", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    const id = await conflictedCommit(h, (blockId) => elsewhere(blockId), [
      { type: "text", text: "Hello from elsewhere", marks: [] },
    ]);
    expect(frame.answers()).toEqual([
      {
        type: "wraps-canvas:refused",
        seq: expect.any(Number),
        id,
        reason: CHANGED_ELSEWHERE,
        retry: false,
      },
    ]);
    expect(h.result.current.textEdit).toEqual({ phase: "refused", id });
    frame.escape();
    await tick();
    expect(setInlines()).toHaveLength(1);
    expect(h.result.current.textEdit).toBeNull();
  });

  it("a 409 whose tree read fails: refused with Couldn't save and retry, and Enter sends it again at the hash it held", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    await openEdit(h);
    const id = block();
    const held = h.result.current.tree?.bundleHash;
    api.s.override = (c) => {
      if (c.path === "/ops") {
        // Another editor saved: the server is at a hash this session never read.
        api.s.version++;
        api.s.override = (d) => {
          if (d.path.startsWith("/tree")) {
            api.s.override = undefined;
            return { status: 500, body: { error: "internal" } };
          }
          return undefined;
        };
        return CONFLICT;
      }
      return undefined;
    };
    frame.enter(RUNS);
    await tick();
    expect(frame.answers()).toEqual([
      {
        type: "wraps-canvas:refused",
        id,
        reason: COULDNT_SAVE,
        retry: true,
        seq: expect.any(Number),
      },
    ]);
    expect(h.result.current.textEdit).toEqual({ phase: "refused", id });
    frame.enter(RUNS);
    await tick();
    expect(setInlines()).toHaveLength(2);
    // Nothing was adopted: the retry sends the hash the session held.
    expect((api.ops().at(-1)?.body as { bundleHash: string }).bundleHash).toBe(
      held
    );
    expect(frame.answers().at(-1)).toEqual({
      type: "wraps-canvas:saved",
      id,
      seq: expect.any(Number),
    });
  });

  it("a 409 whose tree read lands but the block's text read fails: refused without retry", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    await openEdit(h);
    const id = block();
    api.s.override = (c) => {
      if (c.path !== "/ops") {
        return undefined;
      }
      api.s.override = (d) => {
        if (d.path.startsWith("/tree")) {
          return { status: 200, body: elsewhere(id) };
        }
        if (d.path.startsWith("/inline")) {
          api.s.override = undefined;
          return { status: 500, body: { error: "internal" } };
        }
        return undefined;
      };
      return CONFLICT;
    };
    frame.enter(RUNS);
    await tick();
    expect(frame.answers()).toEqual([
      {
        type: "wraps-canvas:refused",
        seq: expect.any(Number),
        id,
        reason: CHANGED_ELSEWHERE,
        retry: false,
      },
    ]);
    expect(h.result.current.tree?.bundleHash).toBe("hash-elsewhere");
  });

  describe("a 409 compares the block's runs with their marks' keys", () => {
    /** A link kept from the block's source: its key is where its element starts. */
    const linked = (key: string) => [
      { type: "text", text: "Read ", marks: [] },
      {
        type: "text",
        text: "the guide",
        marks: [{ type: "link", href: "https://example.com", key }],
      },
    ];

    /** The session opens on `linked("e12")`, then its commit 409s and the block reads `after`. */
    async function conflictOverLink(h: Hook, after: unknown[]) {
      const frame = bindFrame(h);
      api.s.override = (c) => {
        if (!c.path.startsWith("/inline")) {
          return undefined;
        }
        api.s.override = undefined;
        return {
          status: 200,
          body: {
            ok: true,
            bundleHash: `hash-${api.s.version}`,
            blockId: block(),
            runs: linked("e12"),
            stringOnly: false,
            plainOnly: false,
            stringOnlyKeys: [],
            newStringOnlyMarks: [],
            keyNodeIds: { e12: `0.1.0#l${api.s.version}` },
            variables: [],
          },
        };
      };
      const id = await conflictedCommit(
        h,
        (blockId) => elsewhere(blockId),
        after
      );
      return { frame, id };
    }

    it("only the mark's key moved (its element starts elsewhere now): refused without retry", async () => {
      const h = await mount();
      const { frame, id } = await conflictOverLink(h, linked("e14"));
      expect(frame.answers()).toEqual([
        {
          type: "wraps-canvas:refused",
          seq: expect.any(Number),
          id,
          reason: CHANGED_ELSEWHERE,
          retry: false,
        },
      ]);
    });

    it("the same runs and key: refused with retry", async () => {
      const h = await mount();
      const { frame, id } = await conflictOverLink(h, linked("e12"));
      expect(frame.answers()).toEqual([
        {
          type: "wraps-canvas:refused",
          seq: expect.any(Number),
          id,
          reason: CHANGED_ELSEWHERE,
          retry: true,
        },
      ]);
    });
  });

  /**
   * A commit queued behind a keep that 409s: the keep drops the draft and
   * takes in the template as another editor left it (the block still there,
   * with `runs`), which drops the commit's target before any `/ops` is sent.
   * The keep is the retry of one that got a 429 after the session started.
   */
  async function commitBehindAKeepConflict(h: Hook, runs: unknown[]) {
    const frame = bindFrame(h);
    await selectHeading(h);
    await styleSelected(h, "padding", "8px");
    await tick(RENDER_DEBOUNCE_MS);
    let answerKeep: (reply: Reply) => void = () => undefined;
    api.s.override = (c) =>
      c.path.endsWith("/keep")
        ? new Promise<Reply>((resolve) => {
            answerKeep = resolve;
          })
        : undefined;
    await tick(IDLE_KEEP_MS);
    expect(api.keeps()).toHaveLength(1);
    await act(async () => {
      h.result.current.requestEdit(block());
    });
    await act(async () => {
      answerKeep({ status: 429, body: { error: "rate_limited" } });
    });
    await tick();
    expect(h.result.current.textEdit?.phase).toBe("open");
    const id = block();
    await tick(KEEP_RETRY_MS);
    expect(api.keeps()).toHaveLength(2);
    frame.enter(RUNS);
    await tick();
    expect(h.result.current.textEdit?.phase).toBe("saving");
    api.s.override = refreshedTo(id, elsewhere(id), runs);
    await act(async () => {
      answerKeep(CONFLICT);
    });
    await tick();
    // The target was dropped: the commit never reached the API.
    expect(setInlines()).toHaveLength(0);
    return { frame, id };
  }

  it("a commit whose target a keep's conflict dropped, with the block's text changed elsewhere: refused without retry", async () => {
    const h = await mount();
    const { frame, id } = await commitBehindAKeepConflict(h, [
      { type: "text", text: "Hello from elsewhere", marks: [] },
    ]);
    expect(frame.answers()).toEqual([
      expect.objectContaining({
        type: "wraps-canvas:refused",
        id,
        retry: false,
      }),
    ]);
    expect(h.result.current.textEdit).toEqual({ phase: "refused", id });
  });

  it("a commit whose target a keep's conflict dropped, with the block's text unchanged: refused with retry, and Enter saves it", async () => {
    const h = await mount();
    const { frame, id } = await commitBehindAKeepConflict(h, HELLO);
    expect(frame.answers()).toEqual([
      expect.objectContaining({
        type: "wraps-canvas:refused",
        id,
        retry: true,
      }),
    ]);
    frame.enter(RUNS);
    await tick();
    expect(setInlines()).toHaveLength(1);
    expect(frame.answers().at(-1)).toEqual({
      type: "wraps-canvas:saved",
      id,
      seq: expect.any(Number),
    });
  });

  /**
   * A keep that 429ed as the session opened retries while it is open, and its
   * 409 takes in the template as another editor left it, before Enter: the
   * block's id still resolves, with `runs` as its text there.
   */
  async function keepConflictWhileOpen(h: Hook, runs: unknown[]) {
    const frame = bindFrame(h);
    await selectHeading(h);
    await styleSelected(h, "padding", "8px");
    await tick(RENDER_DEBOUNCE_MS);
    let answerKeep: (reply: Reply) => void = () => undefined;
    api.s.override = (c) =>
      c.path.endsWith("/keep")
        ? new Promise<Reply>((resolve) => {
            answerKeep = resolve;
          })
        : undefined;
    await tick(IDLE_KEEP_MS);
    await act(async () => {
      h.result.current.requestEdit(block());
    });
    await act(async () => {
      answerKeep({ status: 429, body: { error: "rate_limited" } });
    });
    await tick();
    expect(h.result.current.textEdit?.phase).toBe("open");
    const id = block();
    await tick(KEEP_RETRY_MS);
    expect(api.keeps()).toHaveLength(2);
    api.s.override = refreshedTo(id, elsewhere(id), runs);
    await act(async () => {
      answerKeep(CONFLICT);
    });
    await tick();
    expect(h.result.current.textEdit).toEqual({ phase: "open", id });
    return { frame, id };
  }

  it("a changed template taken in while the island is open, with the block's text changed elsewhere: Enter is refused without retry and sends nothing", async () => {
    const h = await mount();
    const { frame, id } = await keepConflictWhileOpen(h, [
      { type: "text", text: "Hello from elsewhere", marks: [] },
    ]);
    frame.enter(RUNS);
    await tick();
    expect(setInlines()).toHaveLength(0);
    expect(frame.answers()).toEqual([
      expect.objectContaining({
        type: "wraps-canvas:refused",
        id,
        reason: CHANGED_ELSEWHERE,
        retry: false,
      }),
    ]);
    expect(h.result.current.textEdit).toEqual({ phase: "refused", id });
  });

  it("a changed template taken in while the island is open, and the block's text can't be read: Couldn't save, with retry, and the next Enter compares again", async () => {
    const h = await mount();
    const { frame, id } = await keepConflictWhileOpen(h, HELLO);
    const unchanged = api.s.override;
    api.s.override = (c) =>
      c.path.startsWith("/inline")
        ? { status: 500, body: { error: "internal", message: "db timeout" } }
        : undefined;
    frame.enter(RUNS);
    await tick();
    expect(setInlines()).toHaveLength(0);
    expect(frame.answers()).toEqual([
      expect.objectContaining({
        type: "wraps-canvas:refused",
        id,
        reason: COULDNT_SAVE,
        retry: true,
      }),
    ]);
    api.s.override = unchanged;
    const reads = api.inlines().length;
    frame.enter(RUNS);
    await tick();
    expect(api.inlines()).toHaveLength(reads + 1);
    expect(setInlines()).toHaveLength(1);
    expect(frame.answers().at(-1)).toEqual({
      type: "wraps-canvas:saved",
      id,
      seq: expect.any(Number),
    });
  });

  it("a changed template taken in while the island is open, with the block's text unchanged: Enter saves at the new bundleHash", async () => {
    const h = await mount();
    const { frame, id } = await keepConflictWhileOpen(h, HELLO);
    frame.enter(RUNS);
    await tick();
    expect(setInlines()).toHaveLength(1);
    expect(api.ops().at(-1)?.body).toMatchObject({
      bundleHash: "hash-elsewhere",
    });
    expect(frame.answers()).toEqual([
      { type: "wraps-canvas:saved", id, seq: expect.any(Number) },
    ]);
  });

  it("refused, Enter, refused again, then Escape: each refusal keeps the island open, and Escape ends the session so exits go ahead", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    const { id } = await refusedCommit(h);
    frame.enter(REFUSED_RUNS);
    await tick();
    expect(setInlines()).toHaveLength(2);
    expect(frame.answers()).toEqual([
      expect.objectContaining({ type: "wraps-canvas:refused", id }),
      expect.objectContaining({ type: "wraps-canvas:refused", id }),
    ]);
    expect(h.result.current.textEdit).toEqual({ phase: "refused", id });
    frame.escape();
    expect(h.result.current.textEdit).toBeNull();
    let flushed: Promise<FlushResult> = Promise.resolve("keep");
    await act(async () => {
      flushed = h.result.current.flush();
    });
    await tick();
    await expect(flushed).resolves.toBe("saved");
    expect(setInlines()).toHaveLength(2);
  });

  /**
   * Every reason the island shows is written for the person: the engine's own
   * refusal of the runs, or one of these. No API or developer text.
   */
  it.each([
    [
      "a 429",
      {
        status: 429,
        body: { error: "Compile rate limit exceeded: 60 per minute" },
      },
      "Too many changes at once",
      true,
    ],
    [
      // The template with the runs in it didn't parse or hash: other text may
      // go in, so Enter may send again.
      "a 422 invalid_op naming no op (the template with the runs didn't parse)",
      {
        status: 422,
        body: {
          error: "invalid_op",
          message: 'Unexpected token, expected "}" (12:4)',
          opIndex: null,
        },
      },
      "The template can't take this edit",
      true,
    ],
    [
      // The route's own check of the op, before the engine: its text is the schema's.
      "a 422 invalid_op whose op didn't pass the op schema",
      {
        status: 422,
        body: {
          error: "invalid_op",
          message:
            "op 0 is invalid: Invalid input; Too big: expected string to have <=2048 characters",
          opIndex: 0,
        },
      },
      "The template can't take this edit",
      true,
    ],
    [
      "a 422 draft_limit with no draft open",
      {
        status: 422,
        body: {
          error: "draft_limit",
          message: "at most 20 open drafts per template; keep or discard one",
        },
      },
      "Too many unsaved edits are open on this template",
      false,
    ],
    [
      "another failure",
      { status: 422, body: { error: "validation", message: "Bad runs" } },
      COULDNT_SAVE,
      true,
    ],
    [
      "a 500",
      { status: 500, body: { error: "internal", message: "db timeout" } },
      COULDNT_SAVE,
      true,
    ],
  ] as const)(
    "%s keeps the island open with a reason for the person, and shows no op error",
    async (_name, reply, reason, retry) => {
      const h = await mount();
      const frame = bindFrame(h);
      api.s.override = (c) => (c.path === "/ops" ? reply : undefined);
      await openEdit(h);
      const id = block();
      const renders = api.renders().length;
      frame.enter(RUNS);
      await tick();
      expect(frame.answers()).toEqual([
        {
          type: "wraps-canvas:refused",
          id,
          reason,
          retry,
          seq: expect.any(Number),
        },
      ]);
      expect(h.result.current.textEdit).toEqual({ phase: "refused", id });
      expect(h.result.current.opError).toBeNull();
      expect(api.renders()).toHaveLength(renders);
      expect(api.keeps()).toHaveLength(0);
    }
  );

  it("a draft_limit whose keep fails: Couldn't save, with retry, and the island keeps the text", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    await selectHeading(h);
    await styleSelected(h, "padding", "8px");
    await tick(RENDER_DEBOUNCE_MS);
    api.s.override = (c) => {
      if (c.path === "/ops") {
        return {
          status: 422,
          body: {
            error: "draft_limit",
            message: "at most 100 changes per draft; keep or discard it",
          },
        };
      }
      if (c.path.endsWith("/keep")) {
        return { status: 500, body: { error: "internal" } };
      }
      return undefined;
    };
    await openEdit(h);
    const id = block();
    frame.enter(RUNS);
    await tick();
    expect(api.keeps()).toHaveLength(1);
    expect(frame.answers()).toEqual([
      {
        type: "wraps-canvas:refused",
        id,
        reason: COULDNT_SAVE,
        retry: true,
        seq: expect.any(Number),
      },
    ]);
    expect(h.result.current.textEdit).toEqual({ phase: "refused", id });
  });

  it("an ops reply that doesn't parse is refused as Couldn't save, and stays a refusal: nothing to undo", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    api.s.override = (c) =>
      c.path === "/ops"
        ? { status: 200, body: { unexpected: true } }
        : undefined;
    await openEdit(h);
    const id = block();
    frame.enter(RUNS);
    await tick();
    expect(frame.answers()).toEqual([
      expect.objectContaining({
        type: "wraps-canvas:refused",
        id,
        reason: COULDNT_SAVE,
      }),
    ]);
    expect(h.result.current.textEdit?.phase).toBe("refused");
    expect(h.result.current.canUndo).toBe(false);
  });

  it("an ops reply that doesn't parse, whose re-read takes in a moved template: refused without retry, the edit may have landed", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    await openEdit(h);
    const id = block();
    api.s.override = (c) => {
      if (c.path !== "/ops") {
        return undefined;
      }
      // The op landed (the hash moved), but the reply isn't one the editor reads.
      api.s.override = refreshedTo(id, elsewhere(id), [
        { type: "text", text: "Hello there", marks: [] },
      ]);
      return { status: 200, body: { unexpected: true } };
    };
    frame.enter(RUNS);
    await tick();
    expect(frame.answers()).toEqual([
      expect.objectContaining({
        type: "wraps-canvas:refused",
        id,
        reason: COULDNT_SAVE,
        retry: false,
      }),
    ]);
    expect(setInlines()).toHaveLength(1);
  });

  it("an ops reply that doesn't parse, whose re-read finds the template as it was: refused with retry", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    api.s.override = (c) =>
      c.path === "/ops"
        ? { status: 200, body: { unexpected: true } }
        : undefined;
    await openEdit(h);
    const id = block();
    frame.enter(RUNS);
    await tick();
    expect(frame.answers()).toEqual([
      expect.objectContaining({
        type: "wraps-canvas:refused",
        id,
        reason: COULDNT_SAVE,
        retry: true,
      }),
    ]);
  });

  it("an op that never answers times out into Couldn't save, never stuck saving", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    api.s.override = (c) =>
      c.path === "/ops" ? new Promise<Reply>(() => undefined) : undefined;
    await openEdit(h);
    const id = block();
    frame.enter(RUNS);
    await tick(EDITOR_TIMEOUT_MS - 1);
    expect(h.result.current.textEdit).toEqual({ phase: "saving", id });
    await tick(1);
    expect(frame.answers()).toEqual([
      {
        type: "wraps-canvas:refused",
        id,
        reason: COULDNT_SAVE,
        retry: true,
        seq: expect.any(Number),
      },
    ]);
    expect(h.result.current.textEdit).toEqual({ phase: "refused", id });
  });

  it("a first commit that times out after the API applied it is saved once when sent again", async () => {
    const store = draftApi();
    const h = await mount();
    const frame = bindFrame(h);
    store.loseNext(noAnswer);
    await openEdit(h);
    const id = block();
    frame.enter(RUNS);
    await tick(EDITOR_TIMEOUT_MS);
    expect(frame.answers()).toEqual([
      expect.objectContaining({
        type: "wraps-canvas:refused",
        id,
        reason: COULDNT_SAVE,
        retry: true,
      }),
    ]);
    frame.enter(RUNS);
    await tick();
    expect(frame.answers().at(-1)).toEqual(
      expect.objectContaining({ type: "wraps-canvas:saved", id })
    );
    await tick(IDLE_KEEP_MS);
    expect(store.saved()).toEqual([{ op: "setInline", id, runs: RUNS }]);
    expect(store.open()).toEqual([]);
  });

  it("a flush that drops a still-reading text edit, behind a lost first edit, resolves keep", async () => {
    const store = draftApi();
    const h = await mount();
    bindFrame(h);
    await selectHeading(h);
    store.loseNext(noAnswer);
    await styleSelected(h, "padding", "8px");
    await openEdit(h);
    expect(h.result.current.textEdit?.phase).toBe("pending");
    let left: FlushResult | null = null;
    await act(async () => {
      h.result.current.flush().then((r) => {
        left = r;
      });
    });
    await tick(EDITOR_TIMEOUT_MS);
    expect(left).toBe("keep");
  });

  it("a finish the frame never answers refuses with Couldn't save: no cancel, no keep, flush resolves text", async () => {
    const h = await mount();
    const frame = bindFrame(h, "silent");
    await selectHeading(h);
    await styleSelected(h, "textAlign", "center");
    await tick(RENDER_DEBOUNCE_MS);
    await openEdit(h);
    const id = block();
    let kept: Promise<FlushResult> = Promise.resolve("keep");
    await act(async () => {
      kept = h.result.current.flush();
    });
    await tick(FINISH_TIMEOUT_MS - 1);
    expect(frame.answers()).toEqual([]);
    await tick(1);
    await expect(kept).resolves.toBe("text");
    expect(frame.answers()).toEqual([
      { type: "wraps-canvas:refused", id, reason: COULDNT_SAVE, retry: true },
    ]);
    expect(frame.posted.some((c) => c.type === "wraps-canvas:cancel")).toBe(
      false
    );
    expect(api.keeps()).toHaveLength(0);
    expect(h.result.current.notice?.message).toBe(NOTICES.fixText);
    expect(h.result.current.textEdit).toEqual({ phase: "refused", id });
  });

  /** A flush whose finish wait runs out; resolves its outcome. */
  async function flushTimedOut(h: Hook) {
    let flushed: Promise<FlushResult> = Promise.resolve("keep");
    await act(async () => {
      flushed = h.result.current.flush();
    });
    await tick(FINISH_TIMEOUT_MS);
    return flushed;
  }

  it("each finish the frame never answers refuses again, so an island still waiting on a dropped commit hears back", async () => {
    const h = await mount();
    const frame = bindFrame(h, "silent");
    await openEdit(h);
    const refusal = {
      type: "wraps-canvas:refused",
      id: block(),
      reason: COULDNT_SAVE,
      retry: true,
    };
    await expect(flushTimedOut(h)).resolves.toBe("text");
    expect(frame.answers()).toEqual([refusal]);
    await expect(flushTimedOut(h)).resolves.toBe("text");
    expect(frame.answers()).toEqual([refusal, refusal]);
  });

  it("a finish the frame never answers after a refusal without retry refuses again without retry, for the same reason", async () => {
    const h = await mount();
    const frame = bindFrame(h, "silent");
    const id = await conflictedCommit(h, () => elsewhere("0.1#gone"));
    expect(frame.answers()).toHaveLength(1);
    await expect(flushTimedOut(h)).resolves.toBe("text");
    expect(frame.answers().slice(1)).toEqual([
      {
        type: "wraps-canvas:refused",
        id,
        reason: CHANGED_ELSEWHERE,
        retry: false,
      },
    ]);
  });

  it("a finish the frame answers held isn't refused again", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    await refusedCommit(h);
    expect(frame.answers()).toHaveLength(1);
    await expect(flushTimedOut(h)).resolves.toBe("text");
    expect(frame.answers()).toHaveLength(1);
  });

  it("an answer names the commit it answers: a refusal echoes its seq", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    api.s.override = (c) => (c.path === "/ops" ? REFUSAL : undefined);
    await openEdit(h);
    const id = block();
    act(() => h.result.current.frameEdits.onCommit(id, REFUSED_RUNS, 4));
    await tick();
    expect(frame.answers()).toEqual([
      expect.objectContaining({ type: "wraps-canvas:refused", id, seq: 4 }),
    ]);
  });

  it("a commit that reaches the editor after its finish timed out is saved under its own seq; the timeout's refusal names none", async () => {
    const h = await mount();
    const frame = bindFrame(h, "silent");
    await openEdit(h);
    const id = block();
    await act(async () => {
      h.result.current.flush();
    });
    // 1. The frame doesn't answer finish in time: refused, for no commit.
    await tick(FINISH_TIMEOUT_MS);
    expect(frame.answers()).toEqual([
      { type: "wraps-canvas:refused", id, reason: COULDNT_SAVE, retry: true },
    ]);
    // 2-4. The island took finish late and committed; the editor saves that commit and answers it by seq.
    act(() => h.result.current.frameEdits.onCommit(id, RUNS, 7));
    await tick();
    expect(setInlines()).toHaveLength(1);
    expect(frame.answers().at(-1)).toEqual({
      type: "wraps-canvas:saved",
      id,
      seq: 7,
    });
    expect(h.result.current.textEdit).toBeNull();
  });

  it("a press then an exit with a silent frame share one finish, and both learn it wasn't saved", async () => {
    const h = await mount();
    const frame = bindFrame(h, "silent");
    await openEdit(h);
    let kept: Promise<FlushResult> = Promise.resolve("keep");
    await act(async () => {
      window.dispatchEvent(new Event("pointerdown"));
      kept = h.result.current.flush();
    });
    await tick(FINISH_TIMEOUT_MS);
    await expect(kept).resolves.toBe("text");
    expect(
      frame.posted.filter((c) => c.type === "wraps-canvas:finish")
    ).toHaveLength(1);
    expect(frame.answers()).toHaveLength(1);
  });

  it("while a text edit is open, saving or refused, edit and undo are refused and edit requests ignored", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    await selectHeading(h);
    await styleSelected(h, "padding", "8px");
    await tick(RENDER_DEBOUNCE_MS);
    const opsBefore = api.ops().length;
    const tryAll = async () => {
      const { applied } = await queueEdit(h, padding);
      await expect(applied).resolves.toBe(false);
      expect(h.result.current.notice?.message).toBe(NOTICES.finishText);
      act(() => h.result.current.dismissNotice());
      await act(async () => {
        await h.result.current.undo();
      });
      expect(h.result.current.notice?.message).toBe(NOTICES.finishText);
      const reads = api.inlines().length;
      act(() => h.result.current.frameEdits.onEditRequest(block()));
      await tick();
      expect(api.inlines()).toHaveLength(reads);
      expect(api.undos()).toHaveLength(0);
    };
    // Open.
    await openEdit(h);
    await tryAll();
    // Saving.
    const release = holdNextOps();
    frame.enter(RUNS);
    await tick();
    expect(h.result.current.textEdit?.phase).toBe("saving");
    await tryAll();
    await act(async () => {
      release();
    });
    await tick(RENDER_DEBOUNCE_MS);
    expect(h.result.current.textEdit).toBeNull();
    // Refused.
    api.s.override = (c) => (c.path === "/ops" ? REFUSAL : undefined);
    await openEdit(h);
    frame.enter(RUNS);
    await tick();
    expect(h.result.current.textEdit?.phase).toBe("refused");
    await tryAll();
    // Only the two text commits reached the API.
    expect(opKinds().slice(opsBefore)).toEqual(["setInline", "setInline"]);
  });

  it("a block the read refuses is named with its reason, and a moved template is caught up instead of opened", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    api.s.override = (c) =>
      c.path.startsWith("/inline")
        ? {
            status: 200,
            body: {
              bundleHash: "hash-1",
              ok: false,
              reason: "contains <Img>",
              blockId: "0.1#b1",
            },
          }
        : undefined;
    await openEdit(h, "0.1.0#x1");
    expect(h.result.current.inlineRefusal).toEqual({
      ids: ["0.1.0#x1", "0.1#b1"],
      reason: "contains <Img>",
    });
    expect(h.result.current.textEdit).toBeNull();
    api.s.override = (c) => {
      if (c.path.startsWith("/inline")) {
        api.s.version = 5;
      }
      return undefined;
    };
    await openEdit(h);
    expect(frame.edits()).toHaveLength(0);
    expect(h.result.current.tree?.bundleHash).toBe("hash-5");
    expect(h.result.current.notice?.message).toBe(NOTICES.refreshed);
  });

  it("a request while a session is pending or open is ignored", async () => {
    const h = await mount();
    bindFrame(h);
    await act(async () => {
      h.result.current.requestEdit(block());
      h.result.current.requestEdit(block());
    });
    await tick();
    act(() => h.result.current.requestEdit(block()));
    await tick();
    expect(api.inlines()).toHaveLength(1);
    expect(h.result.current.textEdit?.phase).toBe("open");
  });

  it("no session opens before the frame's current document has loaded", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    frame.newDocument();
    await act(async () => {
      h.result.current.requestEdit(block());
    });
    await tick();
    expect(h.result.current.notice?.message).toBe(NOTICES.waitForPreview);
    expect(api.inlines()).toHaveLength(0);
    expect(h.result.current.textEdit).toBeNull();
    frame.load();
    await openEdit(h);
    expect(h.result.current.textEdit?.phase).toBe("open");
  });

  it("a request that is still reading when the frame takes a new document doesn't open", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    await act(async () => {
      h.result.current.requestEdit(block());
      frame.newDocument();
    });
    await tick();
    expect(api.inlines()).toHaveLength(1);
    expect(frame.edits()).toHaveLength(0);
    expect(h.result.current.textEdit).toBeNull();
    expect(h.result.current.notice?.message).toBe(NOTICES.waitForPreview);
  });

  it("a new frame document ends an open session and says the edit was lost", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    await openEdit(h);
    frame.newDocument();
    frame.load();
    expect(h.result.current.textEdit).toBeNull();
    expect(h.result.current.notice?.message).toBe(NOTICES.editLost);
    // Its commit, if one still arrives, is dropped.
    act(() => h.result.current.frameEdits.onCommit(block(), RUNS, 1));
    await tick();
    expect(setInlines()).toHaveLength(0);
  });

  it("a frame that unmounts ends the session as lost: the flush waiting on it resolves lost, the next one saved", async () => {
    const h = await mount();
    const frame = bindFrame(h, "silent");
    await openEdit(h);
    let waiting: Promise<FlushResult> = Promise.resolve("keep");
    await act(async () => {
      waiting = h.result.current.flush();
    });
    frame.unbind();
    await tick();
    await expect(waiting).resolves.toBe("lost");
    expect(h.result.current.textEdit).toBeNull();
    expect(h.result.current.notice?.message).toBe(NOTICES.editLost);
    let next: Promise<FlushResult> = Promise.resolve("keep");
    await act(async () => {
      next = h.result.current.flush();
    });
    await tick();
    await expect(next).resolves.toBe("saved");
  });

  it("a 409 that leaves the template code-only unmounts the frame: the refused session ends as lost and edits unlock", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    const id = await conflictedCommit(h, (blockId) => ({
      ...elsewhere(blockId),
      codeOnly: true,
    }));
    expect(h.result.current.textEdit?.phase).toBe("refused");
    // A render asked for while the refused session holds renders.
    const renders = api.renders().length;
    act(() => h.result.current.retryRender());
    await tick(RENDER_DEBOUNCE_MS);
    expect(api.renders()).toHaveLength(renders);
    // The view shows "only as code" in place of the frame.
    frame.unbind();
    expect(h.result.current.textEdit).toBeNull();
    expect(h.result.current.notice?.message).toBe(NOTICES.editLost);
    await tick(RENDER_DEBOUNCE_MS);
    expect(api.renders()).toHaveLength(renders + 1);
    act(() => h.result.current.select(id));
    const ops = api.ops().length;
    const { applied } = await queueEdit(h, padding);
    await tick();
    await expect(applied).resolves.toBe(true);
    expect(api.ops()).toHaveLength(ops + 1);
    let flushed: Promise<FlushResult> = Promise.resolve("keep");
    await act(async () => {
      flushed = h.result.current.flush();
    });
    await tick();
    await expect(flushed).resolves.toBe("saved");
  });

  it("a save the frame unmounts during shows the loss only if the save fails", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    await openEdit(h);
    const release = holdNextOps();
    frame.enter(RUNS);
    await tick();
    frame.unbind();
    expect(h.result.current.textEdit).toBeNull();
    expect(h.result.current.notice).toBeNull();
    release();
    await tick();
    expect(setInlines()).toHaveLength(1);
    expect(h.result.current.notice).toBeNull();
  });

  it("a save the frame unmounts during that then fails shows the loss", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    await openEdit(h);
    // The save's answer never comes, so it times out after the unbind.
    api.s.override = (c) =>
      c.path === "/ops" ? new Promise<Reply>(() => undefined) : undefined;
    frame.enter(RUNS);
    await tick();
    expect(h.result.current.textEdit?.phase).toBe("saving");
    frame.unbind();
    expect(h.result.current.textEdit).toBeNull();
    expect(h.result.current.notice).toBeNull();
    await tick(EDITOR_TIMEOUT_MS);
    expect(h.result.current.notice?.message).toBe(NOTICES.editLost);
  });

  it("an editor unmounting with a flush waiting on its session resolves that flush lost and sends nothing more", async () => {
    const h = await mount();
    bindFrame(h, "silent");
    await openEdit(h);
    let waiting: Promise<FlushResult> = Promise.resolve("keep");
    await act(async () => {
      waiting = h.result.current.flush();
    });
    const calls = api.s.calls.length;
    h.unmount();
    await tick(FINISH_TIMEOUT_MS + EDITOR_TIMEOUT_MS);
    await expect(waiting).resolves.toBe("lost");
    expect(api.s.calls.slice(calls).filter((c) => !c.keepalive)).toEqual([]);
  });

  it("an island mounted for no open session is told to stand down", async () => {
    const h = await mount();
    const frame = bindFrame(h);
    await openEdit(h);
    act(() => h.result.current.frameEdits.onEditing(block()));
    expect(frame.posted.at(-1)?.type).toBe("wraps-canvas:edit");
    act(() => h.result.current.frameEdits.onCancelled(block()));
    act(() => h.result.current.frameEdits.onEditing(block()));
    expect(frame.posted.at(-1)).toEqual({ type: "wraps-canvas:cancel" });
  });

  /**
   * The session as a table: each phase it can be in, each event that can
   * reach it there, and the phase it settles in. "refused" names whether
   * Enter may send again; "n/a" is an event the row can't drive in that
   * phase (see the last tests). After every cell, whatever is left of the
   * session still lets every exit go ahead (see `exitsWork`).
   */
  describe("a text session, phase x event", () => {
    type Phase = "pending" | "open" | "saving" | "refused";
    type Settled =
      | Phase
      | "refused, retry"
      | "refused, no retry"
      | "ended"
      | "unmounted"
      | "n/a";
    type Session = {
      h: Hook;
      frame: ReturnType<typeof bindFrame>;
      id: string;
      /** The save out (saving only): answer it, or never, so it times out. */
      answerOp: (reply?: Reply) => void;
    };

    /** Brings a session to `phase`; the frame answers `finish` as `onFinish` says. */
    async function reach(
      phase: Phase,
      onFinish: "commit" | "silent"
    ): Promise<Session> {
      const h = await mount();
      const frame = bindFrame(h, onFinish);
      let answerOp: (reply?: Reply) => void = () => undefined;
      if (phase === "pending") {
        // The block's text read never answers within the cell.
        api.s.override = (c) =>
          c.path.startsWith("/inline")
            ? new Promise<Reply>(() => undefined)
            : undefined;
        await act(async () => {
          h.result.current.requestEdit(block());
        });
        return { h, frame, id: block(), answerOp };
      }
      await openEdit(h);
      const id = block();
      if (phase === "saving") {
        api.s.override = (c) => {
          if (c.path !== "/ops") {
            return undefined;
          }
          api.s.override = undefined;
          return new Promise<Reply>((resolve) => {
            answerOp = (reply) => {
              if (reply) {
                resolve(reply);
              } else {
                api.s.version++;
                api.s.seq++;
                resolve({
                  status: 200,
                  body: {
                    seq: api.s.seq,
                    turnId: (c.body as { turnId: string }).turnId,
                    bundleHash: `hash-${api.s.version}`,
                  },
                });
              }
            };
          });
        };
        frame.enter(RUNS);
        await tick();
      }
      if (phase === "refused") {
        api.s.override = (c) => {
          if (c.path !== "/ops") {
            return undefined;
          }
          api.s.override = undefined;
          return REFUSAL;
        };
        frame.enter(REFUSED_RUNS);
        await tick();
      }
      expect(h.result.current.textEdit?.phase).toBe(phase);
      return { h, frame, id, answerOp: (reply) => answerOp(reply) };
    }

    /** Starts a flush; `done` is its outcome. */
    const flush = async (s: Session) => {
      let done: Promise<FlushResult> = Promise.resolve("keep");
      await act(async () => {
        done = s.h.result.current.flush();
      });
      return { done };
    };

    const EVENTS: Record<
      string,
      { finish?: "silent"; run: (s: Session) => Promise<void> | void }
    > = {
      commit: {
        run: (s) =>
          act(() => s.h.result.current.frameEdits.onCommit(s.id, RUNS, 1)),
      },
      saved: { run: (s) => s.answerOp() },
      "refused, retry": { run: (s) => s.answerOp(REFUSAL) },
      "refused, no retry (409, text changed)": {
        run: (s) => {
          api.s.override = refreshedTo(s.id, elsewhere(s.id), [
            { type: "text", text: "Changed elsewhere", marks: [] },
          ]);
          s.answerOp(CONFLICT);
        },
      },
      "finish timeout": {
        finish: "silent",
        run: async (s) => {
          await flush(s);
          await tick(FINISH_TIMEOUT_MS);
        },
      },
      // The save's answer never comes: `callEditor` gives up.
      "op timeout": { run: () => tick(EDITOR_TIMEOUT_MS) },
      Escape: { run: (s) => s.frame.escape() },
      Enter: { run: (s) => s.frame.enter(RUNS) },
      // A press in the dashboard, which also stands for the frame's blur.
      blur: {
        run: () =>
          act(() => {
            window.dispatchEvent(new Event("pointerdown"));
          }),
      },
      flush: {
        run: async (s) => {
          await flush(s);
        },
      },
      "frame unbind": { run: (s) => s.frame.unbind() },
      "frame load": {
        run: (s) => {
          s.frame.newDocument();
          s.frame.load();
        },
      },
      // The 409's tree is code-only, so the view swaps the frame for "only as code".
      // Only a save has a 409, so the row is driven while saving. A code-only tree
      // can reach the other phases too (a keep queued before the session, the
      // tree-retry timer); there its effect is the same unbind, which the
      // "frame unbind" row covers in every phase.
      "tree not editable": {
        run: async (s) => {
          api.s.override = refreshedTo(s.id, {
            ...elsewhere(s.id),
            codeOnly: true,
          });
          s.answerOp(CONFLICT);
          await tick();
          s.frame.unbind();
        },
      },
      "editor unmount": { run: (s) => s.h.unmount() },
    };

    const op = (settled: Settled): Settled[] => ["n/a", "n/a", settled, "n/a"];
    // Columns: pending, open, saving, refused.
    const TABLE: Record<keyof typeof EVENTS, Settled[]> = {
      commit: ["pending", "ended", "saving", "ended"],
      saved: op("ended"),
      "refused, retry": op("refused, retry"),
      "refused, no retry (409, text changed)": op("refused, no retry"),
      "finish timeout": ["ended", "refused, retry", "saving", "refused, retry"],
      "op timeout": op("refused, retry"),
      Escape: ["pending", "ended", "saving", "ended"],
      Enter: ["pending", "ended", "saving", "ended"],
      blur: ["pending", "ended", "saving", "refused, retry"],
      flush: ["ended", "ended", "saving", "refused, retry"],
      "frame unbind": ["ended", "ended", "ended", "ended"],
      "frame load": ["ended", "ended", "ended", "ended"],
      "tree not editable": op("ended"),
      "editor unmount": ["unmounted", "unmounted", "unmounted", "unmounted"],
    };
    const PHASES: Phase[] = ["pending", "open", "saving", "refused"];

    const settledOf = (s: Session): Settled => {
      const edit = s.h.result.current.textEdit;
      if (edit === null) {
        return "ended";
      }
      if (edit.phase !== "refused") {
        return edit.phase;
      }
      const last = s.frame.answers().at(-1) as { retry?: boolean } | undefined;
      return last?.retry ? "refused, retry" : "refused, no retry";
    };

    /**
     * Every exit still goes ahead: a save still out ends on its own (its
     * timeout at the latest), Escape closes an island, and then a flush
     * resolves true. A flush queued behind a save that is then lost with its
     * turn (`lost`) says so, once.
     */
    async function exitsWork(s: Session, lost: boolean) {
      if (s.h.result.current.textEdit?.phase === "saving") {
        await tick(EDITOR_TIMEOUT_MS);
      }
      expect(s.h.result.current.textEdit?.phase).not.toBe("saving");
      s.frame.escape();
      const { done } = await flush(s);
      // A text read still out for a pending session gives up first.
      await tick(EDITOR_TIMEOUT_MS);
      await expect(done).resolves.toBe(lost ? "keep" : "saved");
      if (lost) {
        await expect((await flush(s)).done).resolves.toBe("saved");
      }
      expect(s.h.result.current.textEdit).toBeNull();
    }

    const cells = Object.entries(TABLE).flatMap(([event, row]) =>
      PHASES.map((phase, i) => ({ event, phase, settled: row[i] as Settled }))
    );

    it.each(cells.filter((c) => c.settled !== "n/a"))(
      "$phase + $event -> $settled",
      async ({ event, phase, settled }) => {
        const e = EVENTS[event] as (typeof EVENTS)[string];
        const s = await reach(phase, e.finish ?? "commit");
        const before = api.s.calls.length;
        await e.run(s);
        await tick();
        if (settled === "unmounted") {
          await tick(EDITOR_TIMEOUT_MS);
          // Nothing but a page-leaving keep goes out after the editor is gone.
          expect(api.s.calls.slice(before).filter((c) => !c.keepalive)).toEqual(
            []
          );
          return;
        }
        expect(settledOf(s)).toBe(settled);
        // The island went with its save still out, and no reply ever comes.
        const lost =
          phase === "saving" &&
          (event === "frame unbind" || event === "frame load");
        await exitsWork(s, lost);
      }
    );

    const OP_ANSWERS = [
      "saved",
      "refused, retry",
      "refused, no retry (409, text changed)",
      "op timeout",
    ];

    it("an n/a cell is an op's answer outside saving, or a code-only tree outside saving, whose unbind the frame unbind row covers", () => {
      const na = cells.filter((c) => c.settled === "n/a");
      expect(na.every((c) => c.phase !== "saving")).toBe(true);
      expect(
        na.every(
          (c) => OP_ANSWERS.includes(c.event) || c.event === "tree not editable"
        )
      ).toBe(true);
      const unbind = TABLE["frame unbind"] as Settled[];
      expect(unbind.every((settled) => settled !== "n/a")).toBe(true);
    });

    it.each(PHASES)(
      "%s: a save is out only while saving, so an op's answer has nothing to reach in any other phase",
      async (phase) => {
        const s = await reach(phase, "commit");
        // Each save sent has had its answer, but the one a saving session waits on.
        const out = api.ops().length - s.frame.answers().length;
        expect(out).toBe(phase === "saving" ? 1 : 0);
      }
    );
  });
});
