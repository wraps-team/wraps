/**
 * @vitest-environment jsdom
 */

import { act, cleanup, render } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CanvasFrame,
  type FrameChannel,
  type FrameEditHandlers,
  type SlashAnchor,
} from "../canvas-frame";
import { canvasScriptSource, withCanvasScript } from "../canvas-script";

const IDS = new Set(["0#r", "0.0#h", "0.1#t"]);
/** Like the view: an id in the tree, or a stale frame's id for the heading's path. */
const resolveId = (id: string) =>
  IDS.has(id) ? id : id === "0.0#old" ? "0.0#h" : null;

function editHandlers() {
  return {
    onEditRequest: vi.fn(),
    onEditing: vi.fn(),
    onCommit: vi.fn(),
    onCancelled: vi.fn(),
    onHeld: vi.fn(),
    onIslandError: vi.fn(),
    onFrameLoad: vi.fn(),
    bindChannel: vi.fn<(c: FrameChannel | null) => void>(),
  } satisfies FrameEditHandlers;
}

function mount(selectedId: string | null = null) {
  const props = {
    html: '<html><body><h1 data-node-id="0.0#h">Hi</h1></body></html>',
    resolveId,
    selectedId,
    width: 600,
    onSelect: vi.fn(),
    onHover: vi.fn(),
    onUndo: vi.fn(),
    onSlash: vi.fn<(id: string, anchor: SlashAnchor) => void>(),
    onSlashUnresolved: vi.fn<(anchor: SlashAnchor) => void>(),
    edits: editHandlers(),
  };
  const view = render(<CanvasFrame {...props} />);
  const iframe = view.container.querySelector("iframe") as HTMLIFrameElement;
  /** A message from the frame's current document (its nonce added). */
  const send = (data: Record<string, unknown>) =>
    post({ ...data, nonce: nonceOf(iframe) }, iframe.contentWindow);
  return { ...view, props, iframe, send };
}

/** The nonce baked into the frame's current `srcDoc`. */
function nonceOf(iframe: HTMLIFrameElement): string {
  const m = /var NONCE = "([^"]+)"/.exec(iframe.getAttribute("srcdoc") ?? "");
  if (!m?.[1]) {
    throw new Error("no nonce in srcdoc");
  }
  return m[1];
}

const heightOf = (iframe: HTMLIFrameElement) =>
  iframe.parentElement?.style.getPropertyValue("--canvas-h");

function post(data: unknown, source: MessageEventSource | null) {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data, source }));
  });
}

afterEach(cleanup);

describe("CanvasFrame", () => {
  it("sandboxes the frame with scripts only, never same-origin", () => {
    const { iframe } = mount();
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
  });

  it("puts the rendered html in the frame's srcdoc with the canvas script, not in the page", () => {
    const { iframe, container } = mount();
    const srcdoc = iframe.getAttribute("srcdoc") ?? "";
    expect(srcdoc).toContain('<h1 data-node-id="0.0#h">Hi</h1>');
    expect(srcdoc).toContain(
      canvasScriptSource(window.location.origin, nonceOf(iframe))
    );
    expect(srcdoc.indexOf("<script>")).toBeLessThan(srcdoc.indexOf("</body>"));
    expect(container.querySelector("[data-node-id]")).toBeNull();
  });

  it("calls onSelect for a select from the frame naming a node in the tree", () => {
    const { send, props } = mount();
    send({ type: "wraps-canvas:select", id: "0.0#h" });
    expect(props.onSelect).toHaveBeenCalledWith("0.0#h");
  });

  it("selects the id resolveId gives for a stale frame's id", () => {
    const { send, props } = mount();
    send({ type: "wraps-canvas:select", id: "0.0#old" });
    expect(props.onSelect).toHaveBeenCalledWith("0.0#h");
  });

  it("drops a message without this render's nonce, or with a previous render's", () => {
    const { iframe, props, rerender } = mount();
    const w = iframe.contentWindow;
    post({ type: "wraps-canvas:select", id: "0.0#h" }, w);
    post({ type: "wraps-canvas:select", id: "0.0#h", nonce: "guess" }, w);
    const old = nonceOf(iframe);
    rerender(<CanvasFrame {...props} html="<p data-node-id='0.1#t'>b</p>" />);
    expect(nonceOf(iframe)).not.toBe(old);
    post({ type: "wraps-canvas:select", id: "0.0#h", nonce: old }, w);
    post(
      {
        type: "wraps-canvas:commit",
        id: "0.0#h",
        runs: [{ type: "text", text: "x", marks: [] }],
        seq: 1,
        nonce: old,
      },
      w
    );
    expect(props.onSelect).not.toHaveBeenCalled();
    expect(props.edits.onCommit).not.toHaveBeenCalled();
    post(
      { type: "wraps-canvas:select", id: "0.0#h", nonce: nonceOf(iframe) },
      w
    );
    expect(props.onSelect).toHaveBeenCalledWith("0.0#h");
  });

  it("passes an edit request on with its resolved id, the island's messages with the id it sent, and drops runs that don't parse or a commit with no seq", () => {
    const { send, props } = mount();
    const runs = [
      { type: "text", text: "Hi ", marks: [] },
      { type: "text", text: "you", marks: [{ type: "bold" }] },
    ];
    send({ type: "wraps-canvas:edit-request", id: "0.0#old" });
    send({ type: "wraps-canvas:editing", id: "0.0#h" });
    send({ type: "wraps-canvas:commit", id: "0.0#h", runs, seq: 1 });
    send({ type: "wraps-canvas:cancelled", id: "0.0#h" });
    send({ type: "wraps-canvas:island-error", message: "boom" });
    // A run the inline schema doesn't know, and an id that isn't in the tree.
    send({
      type: "wraps-canvas:commit",
      id: "0.0#h",
      runs: [{ type: "html", html: "<b>x</b>", marks: [] }],
      seq: 2,
    });
    // A commit must say which it is, so the answer can name it.
    send({ type: "wraps-canvas:commit", id: "0.0#h", runs });
    send({ type: "wraps-canvas:commit", id: "0.0#h", runs, seq: "3" });
    send({ type: "wraps-canvas:island-error", message: "x".repeat(201) });
    send({ type: "wraps-canvas:held", id: "0.0#h", extra: true });
    // An edit request for an id the tree doesn't have is dropped; the island's messages name the session's block
    // even once the tree moved on (after a 409), and the session checks them.
    send({ type: "wraps-canvas:edit-request", id: "9.9#zz" });
    send({ type: "wraps-canvas:commit", id: "9.9#zz", runs, seq: 4 });
    send({ type: "wraps-canvas:cancelled", id: "9.9#zz" });
    send({ type: "wraps-canvas:held", id: "9.9#zz" });
    expect(props.edits.onEditRequest.mock.calls).toEqual([["0.0#h"]]);
    expect(props.edits.onEditing.mock.calls).toEqual([["0.0#h"]]);
    expect(props.edits.onCommit.mock.calls).toEqual([
      ["0.0#h", runs, 1],
      ["9.9#zz", runs, 4],
    ]);
    expect(props.edits.onCancelled.mock.calls).toEqual([["0.0#h"], ["9.9#zz"]]);
    expect(props.edits.onHeld.mock.calls).toEqual([["9.9#zz"]]);
    expect(props.edits.onIslandError.mock.calls).toEqual([["boom"]]);
  });

  it("binds a channel that posts commands to the frame with target '*' and the current document's nonce, and tells the editor when the frame loads", () => {
    const { iframe, props, unmount } = mount();
    const channel = props.edits.bindChannel.mock.calls[0]?.[0];
    expect(channel).toBeTruthy();
    const spy = vi.spyOn(iframe.contentWindow as Window, "postMessage");
    channel?.post({ type: "wraps-canvas:finish" });
    expect(spy).toHaveBeenCalledWith(
      { type: "wraps-canvas:finish", nonce: nonceOf(iframe) },
      "*"
    );
    channel?.post({
      type: "wraps-canvas:refused",
      id: "0.0#h",
      reason: "r",
      retry: true,
    });
    expect(spy).toHaveBeenLastCalledWith(
      {
        type: "wraps-canvas:refused",
        id: "0.0#h",
        reason: "r",
        retry: true,
        nonce: nonceOf(iframe),
      },
      "*"
    );
    iframe.dispatchEvent(new Event("load"));
    expect(props.edits.onFrameLoad).toHaveBeenCalledTimes(1);
    unmount();
    expect(props.edits.bindChannel).toHaveBeenLastCalledWith(null);
  });

  it("the channel is ready only once the current srcDoc's document has loaded", () => {
    const { iframe, props, rerender } = mount();
    const channel = props.edits.bindChannel.mock.calls[0]?.[0];
    expect(channel?.ready()).toBe(false);
    iframe.dispatchEvent(new Event("load"));
    expect(channel?.ready()).toBe(true);
    const first = nonceOf(iframe);
    rerender(
      <CanvasFrame
        {...props}
        html='<html><body><h1 data-node-id="0.0#h">Bye</h1></body></html>'
      />
    );
    expect(nonceOf(iframe)).not.toBe(first);
    expect(channel?.ready()).toBe(false);
    iframe.dispatchEvent(new Event("load"));
    expect(channel?.ready()).toBe(true);
    expect(props.edits.onFrameLoad).toHaveBeenCalledTimes(2);
  });

  it("ignores a message from any other source", () => {
    const { props } = mount();
    post({ type: "wraps-canvas:select", id: "0.0#h" }, window);
    post({ type: "wraps-canvas:select", id: "0.0#h" }, null);
    post({ type: "wraps-canvas:undo" }, window);
    expect(props.onSelect).not.toHaveBeenCalled();
    expect(props.onUndo).not.toHaveBeenCalled();
  });

  it("ignores an id that isn't in the current tree", () => {
    const { send, props } = mount();
    send({ type: "wraps-canvas:select", id: "9.9#zz" });
    send({ type: "wraps-canvas:hover", id: "9.9#zz" });
    expect(props.onSelect).not.toHaveBeenCalled();
    expect(props.onHover).not.toHaveBeenCalled();
  });

  it("ignores a message whose shape doesn't parse", () => {
    const { iframe, props, send } = mount();
    const w = iframe.contentWindow;
    send({ type: "wraps-canvas:select", id: "0.0#h", extra: 1 });
    send({ type: "wraps-canvas:select", id: 4 });
    send({ type: "select", id: "0.0#h" });
    post("wraps-canvas:select", w);
    send({ type: "wraps-canvas:height", px: 10_000_000 });
    expect(props.onSelect).not.toHaveBeenCalled();
    expect(heightOf(iframe)).toBe("480px");
  });

  it("passes hover (and its clear), height and undo from the frame", () => {
    const { iframe, props, send } = mount();
    send({ type: "wraps-canvas:hover", id: "0.1#t" });
    send({ type: "wraps-canvas:hover", id: null });
    send({ type: "wraps-canvas:height", px: 1234 });
    send({ type: "wraps-canvas:undo" });
    expect(props.onHover.mock.calls).toEqual([["0.1#t"], [null]]);
    expect(heightOf(iframe)).toBe("1234px");
    expect(props.onUndo).toHaveBeenCalledTimes(1);
  });

  it("posts the selection to the frame as a highlight, target '*'", () => {
    const { iframe, rerender, props } = mount();
    const spy = vi.spyOn(iframe.contentWindow as Window, "postMessage");
    rerender(<CanvasFrame {...props} selectedId="0.1#t" />);
    expect(spy).toHaveBeenCalledWith(
      { type: "wraps-canvas:highlight", id: "0.1#t" },
      "*"
    );
  });

  const RECT = { x: 10, y: 20, width: 300, height: 40 };

  it("passes a slash on with the resolved id and an anchor on the frame", () => {
    const { iframe, props, send } = mount();
    send({ type: "wraps-canvas:slash", id: "0.0#old", rect: RECT });
    expect(props.onSlash).toHaveBeenCalledTimes(1);
    const [id, anchor] = props.onSlash.mock.calls[0] ?? [];
    expect(id).toBe("0.0#h");
    expect(anchor?.frame()).toBe(iframe);
  });

  it("drops a slash that doesn't parse, from another render, or for a block that isn't there", () => {
    const { iframe, props, send } = mount();
    const slash = { type: "wraps-canvas:slash", id: "0.0#h", rect: RECT };
    send({ ...slash, extra: 1 });
    send({ ...slash, rect: { ...RECT, extra: 1 } });
    send({ ...slash, rect: { ...RECT, x: Number.NaN } });
    send({ ...slash, rect: { ...RECT, y: Number.POSITIVE_INFINITY } });
    send({ ...slash, rect: { ...RECT, x: -100_001 } });
    send({ ...slash, rect: { ...RECT, y: 100_001 } });
    send({ ...slash, rect: { ...RECT, width: -1 } });
    send({ ...slash, rect: { ...RECT, height: 100_001 } });
    send({ type: "wraps-canvas:slash", id: "0.0#h" });
    send({ ...slash, id: "9.9#zz" });
    post({ ...slash, nonce: "guess" }, iframe.contentWindow);
    post({ ...slash, nonce: nonceOf(iframe) }, window);
    expect(props.onSlash).not.toHaveBeenCalled();
    send(slash);
    expect(props.onSlash).toHaveBeenCalledTimes(1);
  });

  it("reports a slash from this render whose block it can't name, without an id", () => {
    const { iframe, props, send } = mount();
    const slash = { type: "wraps-canvas:slash", id: "9.9#zz", rect: RECT };
    post({ ...slash, nonce: "guess" }, iframe.contentWindow);
    send({ ...slash, extra: 1 });
    expect(props.onSlashUnresolved).not.toHaveBeenCalled();
    send(slash);
    expect(props.onSlash).not.toHaveBeenCalled();
    const [anchor] = props.onSlashUnresolved.mock.calls[0] ?? [];
    expect(anchor?.frame()).toBe(iframe);
  });

  /** The anchor passed for a slash with `rect`, and the box of the frame it reads. */
  function anchorFor(rect: typeof RECT) {
    const view = mount();
    const box = vi
      .spyOn(view.iframe, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(100, 50, 600, 400));
    view.send({ type: "wraps-canvas:slash", id: "0.0#h", rect });
    const anchor = view.props.onSlash.mock.calls[0]?.[1] as SlashAnchor;
    const read = () => {
      const r = anchor.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    };
    return { box, read };
  }

  it("places the anchor on the block, reading where the frame is each time", () => {
    const { box, read } = anchorFor(RECT);
    expect(read()).toEqual({ x: 110, y: 70, width: 300, height: 40 });
    // The canvas pane scrolled.
    box.mockReturnValue(new DOMRect(100, -30, 600, 400));
    expect(read()).toEqual({ x: 110, y: -10, width: 300, height: 40 });
  });

  it("keeps the anchor inside the frame's box, whatever the frame reports", () => {
    expect(
      anchorFor({ x: -5000, y: -5000, width: 100_000, height: 100_000 }).read()
    ).toEqual({ x: 100, y: 50, width: 600, height: 400 });
    expect(
      anchorFor({ x: 90_000, y: 90_000, width: 10, height: 10 }).read()
    ).toEqual({ x: 700, y: 450, width: 0, height: 0 });
    expect(anchorFor({ x: 590, y: 390, width: 50, height: 50 }).read()).toEqual(
      { x: 690, y: 440, width: 10, height: 10 }
    );
  });
});

describe("the canvas script", () => {
  const NONCE = "n-1";
  // A test that fails before its own `done` must not leave its script listening.
  const running: Array<() => void> = [];
  afterEach(() => {
    for (const done of running.splice(0)) {
      done();
    }
  });
  const ISLAND_URL = `${window.location.origin}/canvas/island-abcd1234.js`;

  /**
   * Runs the script in this document, where `window.parent === window`, so
   * what it posts to the parent arrives here as message events. Its window
   * listeners are removed by `done`.
   */
  function runScript(body: string) {
    document.head.innerHTML = "";
    document.body.innerHTML = body;
    const sent: Record<string, unknown>[] = [];
    const onMessage = (e: MessageEvent) => {
      if (e.data?.nonce === NONCE) {
        sent.push(e.data);
      }
    };
    window.addEventListener("message", onMessage);
    const added: Parameters<typeof window.addEventListener>[] = [];
    const add = window.addEventListener.bind(window);
    const spy = vi
      .spyOn(window, "addEventListener")
      .mockImplementation((...args: Parameters<typeof add>) => {
        added.push(args);
        add(...args);
      });
    try {
      new Function(canvasScriptSource(window.location.origin, NONCE))();
    } finally {
      spy.mockRestore();
    }
    const done = () => {
      window.removeEventListener("message", onMessage);
      for (const [type, listener, options] of added) {
        window.removeEventListener(type, listener, options);
      }
    };
    running.push(done);
    return {
      sent,
      /**
       * What the script posted, less its height, hover and geometry reports
       * (sent on the script's own schedule) and the nonce each carries.
       */
      posted: () =>
        sent
          .filter(
            (m) =>
              m.type !== "wraps-canvas:height" &&
              m.type !== "wraps-canvas:hover" &&
              m.type !== "wraps-canvas:geometry"
          )
          .map(({ nonce: _n, ...m }) => m),
      done,
    };
  }
  const flush = () => new Promise((r) => setTimeout(r, 0));
  /** A message from the parent (jsdom's own postMessage sends `source: null`). */
  const fromParent = (data: unknown) =>
    window.dispatchEvent(new MessageEvent("message", { data, source: window }));

  it("selects the nearest node on click and stops link navigation; every message carries the nonce", async () => {
    const s = runScript(
      '<a data-node-id="0.2#b" href="https://example.com"><span>Go</span></a>'
    );
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    document.querySelector("span")?.dispatchEvent(click);
    await flush();
    expect(click.defaultPrevented).toBe(true);
    expect(s.sent).toContainEqual({
      type: "wraps-canvas:select",
      id: "0.2#b",
      nonce: NONCE,
    });
    s.done();
  });

  it("stops form submission, and sends undo for Cmd+Z", async () => {
    const s = runScript('<form data-node-id="0.3#f"></form>');
    const submit = new Event("submit", { bubbles: true, cancelable: true });
    document.querySelector("form")?.dispatchEvent(submit);
    const key = new KeyboardEvent("keydown", {
      key: "z",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(key);
    await flush();
    expect(submit.defaultPrevented).toBe(true);
    expect(key.defaultPrevented).toBe(true);
    expect(s.posted()).toContainEqual({ type: "wraps-canvas:undo" });
    s.done();
  });

  it("outlines every element with the highlighted id, read by getAttribute despite a clobbering name", () => {
    const s = runScript(
      '<img name="querySelectorAll"><p data-node-id="0.1#t">a</p><p data-node-id="0.2#u">b</p>'
    );
    const highlight = (source: Window | null) =>
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { type: "wraps-canvas:highlight", id: "0.1#t" },
          source,
        })
      );
    highlight(null);
    expect(document.querySelector("[data-wraps-canvas-selected]")).toBeNull();
    highlight(window);
    const [a, b] = Array.from(document.querySelectorAll("p"));
    expect(a?.hasAttribute("data-wraps-canvas-selected")).toBe(true);
    expect(b?.hasAttribute("data-wraps-canvas-selected")).toBe(false);
    s.done();
  });

  it("asks to edit on a double-click, and on Enter with a block selected", async () => {
    const s = runScript('<p data-node-id="0.1#t"><b>a</b></p>');
    const enter = () => {
      const e = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(e);
      return e;
    };
    expect(enter().defaultPrevented).toBe(false);
    document
      .querySelector("b")
      ?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    fromParent({ type: "wraps-canvas:highlight", id: "0.1#t" });
    expect(enter().defaultPrevented).toBe(true);
    await flush();
    expect(s.posted()).toEqual([
      { type: "wraps-canvas:edit-request", id: "0.1#t" },
      { type: "wraps-canvas:edit-request", id: "0.1#t" },
    ]);
    s.done();
  });

  /** A stand-in for the island, active from `start` until `finish` or `cancel`. */
  function fakeIsland() {
    let block: Element | null = null;
    const island = {
      start: vi.fn((el: Element) => {
        block = el;
      }),
      finish: vi.fn(() => {
        block = null;
      }),
      cancel: vi.fn(() => {
        block = null;
      }),
      answer: vi.fn(),
      active: () => block !== null,
      owns: (n: Node) => block?.contains(n) ?? false,
    };
    return island;
  }

  /** Answers the edit with the island's script loading: the hand-off set, then `onload`. */
  function loadIsland(api: unknown) {
    const script = document.head.querySelector("script") as HTMLScriptElement;
    if (api !== undefined) {
      Object.defineProperty(window, "__wrapsCanvasIsland", {
        value: api,
        configurable: true,
      });
    }
    try {
      script.onload?.(new Event("load"));
    } finally {
      Reflect.deleteProperty(window, "__wrapsCanvasIsland");
    }
    return script;
  }

  const editMessage = (id: string, islandUrl = ISLAND_URL) => ({
    type: "wraps-canvas:edit",
    id,
    runs: [{ type: "text", text: "a", marks: [] }],
    variables: [],
    stringOnly: false,
    plainOnly: false,
    stringOnlyKeys: [],
    newStringOnlyMarks: ["link"],
    keyNodeIds: {},
    islandUrl,
  });

  it("loads the island only from the dashboard's /canvas/island-*.js, once, and mounts it on the block", () => {
    const s = runScript('<p data-node-id="0.1#t">a</p>');
    fromParent(editMessage("0.1#t", "https://evil.test/canvas/island-x.js"));
    fromParent(
      editMessage("0.1#t", `${window.location.origin}/somewhere/island-x.js`)
    );
    expect(document.head.querySelector("script")).toBeNull();
    fromParent(editMessage("0.1#t"));
    const island = fakeIsland();
    const script = loadIsland(island);
    expect(script.src).toBe(ISLAND_URL);
    expect(island.start).toHaveBeenCalledTimes(1);
    const [el, payload] = island.start.mock.calls[0] as unknown as [
      Element,
      Record<string, unknown>,
    ];
    expect(el).toBe(document.querySelector("p"));
    expect(payload).toMatchObject({
      id: "0.1#t",
      plainOnly: false,
      newStringOnlyMarks: ["link"],
    });
    // A second edit while one is open is ignored; after it ends, the loaded island is reused.
    fromParent(editMessage("0.1#t"));
    fromParent({ type: "wraps-canvas:finish" });
    fromParent(editMessage("0.1#t"));
    expect(island.finish).toHaveBeenCalledTimes(1);
    expect(island.start).toHaveBeenCalledTimes(2);
    expect(document.head.querySelectorAll("script")).toHaveLength(1);
    s.done();
  });

  it("an element with the island's id doesn't pass for it: the edit reports an error", async () => {
    const s = runScript(
      '<p data-node-id="0.1#t">a</p><div id="__wrapsCanvasIsland"></div>'
    );
    fromParent(editMessage("0.1#t"));
    loadIsland(undefined);
    await flush();
    expect(s.posted()).toEqual([
      {
        type: "wraps-canvas:island-error",
        message: "The text editor couldn't load",
      },
    ]);
    s.done();
  });

  it("while editing: clicks in the block stay with the island, a click outside finishes first, and Cmd+Z is the island's", async () => {
    const s = runScript(
      '<p data-node-id="0.1#t"><a href="https://x.test">a</a></p><p data-node-id="0.2#u">b</p>'
    );
    fromParent(editMessage("0.1#t"));
    const island = fakeIsland();
    loadIsland(island);
    const inside = new MouseEvent("click", { bubbles: true, cancelable: true });
    document.querySelector("a")?.dispatchEvent(inside);
    const undo = new KeyboardEvent("keydown", {
      key: "z",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(undo);
    expect(inside.defaultPrevented).toBe(true);
    expect(undo.defaultPrevented).toBe(false);
    const other = document.querySelectorAll("p")[1] as HTMLElement;
    other.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(island.finish).toHaveBeenCalledTimes(1);
    other.dispatchEvent(
      new MouseEvent("click", { bubbles: true, cancelable: true })
    );
    await flush();
    expect(s.posted()).toEqual([{ type: "wraps-canvas:select", id: "0.2#u" }]);
    s.done();
  });

  it("cancel goes to the island; an edit for a block that isn't there is cancelled", async () => {
    const s = runScript('<p data-node-id="0.1#t">a</p>');
    fromParent(editMessage("0.1#t"));
    const island = fakeIsland();
    loadIsland(island);
    fromParent({ type: "wraps-canvas:cancel" });
    expect(island.cancel).toHaveBeenCalledTimes(1);
    fromParent(editMessage("0.9#gone"));
    await flush();
    expect(s.posted()).toEqual([
      { type: "wraps-canvas:cancelled", id: "0.9#gone" },
    ]);
    s.done();
  });

  it("hands the parent's answer to a commit to the island only with this document's nonce", () => {
    const s = runScript('<p data-node-id="0.1#t">a</p>');
    const saved = { type: "wraps-canvas:saved", id: "0.1#t" };
    const refused = {
      type: "wraps-canvas:refused",
      id: "0.1#t",
      reason: "r",
      retry: true,
    };
    // No island yet: nothing to hand on.
    fromParent({ ...saved, nonce: NONCE });
    fromParent(editMessage("0.1#t"));
    const island = fakeIsland();
    loadIsland(island);
    fromParent({ ...refused, nonce: "another document's" });
    fromParent(refused);
    fromParent({ ...saved, nonce: "another document's" });
    expect(island.answer).not.toHaveBeenCalled();
    fromParent({ ...refused, nonce: NONCE });
    fromParent({ ...saved, nonce: NONCE });
    expect(island.answer.mock.calls).toEqual([
      [{ ...refused, nonce: NONCE }],
      [{ ...saved, nonce: NONCE }],
    ]);
    s.done();
  });

  /** Each element reports its own place, as if laid out. */
  function placed() {
    return vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: Element) {
        return this.getAttribute("data-node-id") === "0.2#u"
          ? new DOMRect(8, 60, 200, 30)
          : new DOMRect(1, 2, 3, 4);
      });
  }
  const TWO = '<p data-node-id="0.1#t">a</p><p data-node-id="0.2#u">b</p>';
  const highlight = (id: string | null) =>
    fromParent({ type: "wraps-canvas:highlight", id });
  const slashKey = (init: KeyboardEventInit = {}) => {
    const e = new KeyboardEvent("keydown", {
      key: "/",
      bubbles: true,
      cancelable: true,
      ...init,
    });
    window.dispatchEvent(e);
    return e;
  };
  const SLASH = {
    type: "wraps-canvas:slash",
    id: "0.2#u",
    rect: { x: 8, y: 60, width: 200, height: 30 },
  };

  /** The slashes posted: this window also hears what `fromParent` sends. */
  const slashes = (s: ReturnType<typeof runScript>) =>
    s.posted().filter((m) => m.type === "wraps-canvas:slash");

  it("posts a slash with the selected block's place, and takes the key", async () => {
    const spy = placed();
    const s = runScript(TWO);
    highlight("0.2#u");
    expect(slashKey().defaultPrevented).toBe(true);
    // A layout where "/" needs Shift.
    expect(slashKey({ shiftKey: true }).defaultPrevented).toBe(true);
    await flush();
    expect(slashes(s)).toEqual([SLASH, SLASH]);
    expect(s.sent.at(-1)?.nonce).toBe(NONCE);
    spy.mockRestore();
  });

  it("posts no slash with nothing selected, with a modifier, or while composing", async () => {
    const s = runScript(TWO);
    expect(slashKey().defaultPrevented).toBe(false);
    highlight("0.2#u");
    for (const init of [
      { ctrlKey: true },
      { metaKey: true },
      { altKey: true },
      { isComposing: true },
    ]) {
      expect(slashKey(init).defaultPrevented).toBe(false);
    }
    // A selection this document doesn't hold.
    highlight("0.9#gone");
    slashKey();
    await flush();
    expect(slashes(s)).toEqual([]);
  });

  it("leaves a slash to the text being edited", async () => {
    const s = runScript(TWO);
    highlight("0.2#u");
    fromParent(editMessage("0.1#t"));
    loadIsland(fakeIsland());
    expect(slashKey().defaultPrevented).toBe(false);
    fromParent({ type: "wraps-canvas:slash-request", nonce: NONCE });
    await flush();
    expect(slashes(s)).toEqual([]);
  });

  it("answers a slash request only with this document's nonce", async () => {
    const spy = placed();
    const s = runScript(TWO);
    fromParent({ type: "wraps-canvas:slash-request", nonce: NONCE });
    highlight("0.2#u");
    fromParent({ type: "wraps-canvas:slash-request" });
    fromParent({ type: "wraps-canvas:slash-request", nonce: "another" });
    await flush();
    expect(slashes(s)).toEqual([]);
    fromParent({ type: "wraps-canvas:slash-request", nonce: NONCE });
    await flush();
    expect(slashes(s)).toEqual([SLASH]);
    spy.mockRestore();
  });

  it("losing focus finishes the edit", () => {
    const s = runScript('<p data-node-id="0.1#t">a</p>');
    fromParent(editMessage("0.1#t"));
    const island = fakeIsland();
    loadIsland(island);
    window.dispatchEvent(new Event("blur"));
    expect(island.finish).toHaveBeenCalledTimes(1);
    s.done();
  });

  /** Past the animation frame the script measures on, and the delivery of what it posts. */
  const measured = () =>
    new Promise<void>((resolve) => {
      requestAnimationFrame(() => setTimeout(resolve, 0));
    });
  // A frame an earlier test's script still waits on posts before this one listens.
  beforeEach(measured);
  /** The geometry the script posted, as `[id, rect]`. */
  const geometries = (s: ReturnType<typeof runScript>) =>
    s.sent
      .filter((m) => m.type === "wraps-canvas:geometry")
      .map((m) => [m.id, m.rect]);
  const PLACE = { x: 8, y: 60, width: 200, height: 30 };
  const NOWHERE = [null, null];

  it("answers each highlight with where the selected block is", async () => {
    const spy = placed();
    const s = runScript(TWO);
    highlight("0.2#u");
    await measured();
    highlight("0.2#u");
    await measured();
    highlight(null);
    await measured();
    expect(geometries(s)).toEqual([
      ["0.2#u", PLACE],
      ["0.2#u", PLACE],
      NOWHERE,
    ]);
    expect(s.sent.at(-1)?.nonce).toBe(NONCE);
    spy.mockRestore();
  });

  it("answers null for a block that isn't there, or has no size", async () => {
    const spy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(5, 5, 0, 0));
    const s = runScript(TWO);
    highlight("9.9#gone");
    await measured();
    highlight("0.1#t");
    await measured();
    expect(geometries(s)).toEqual([NOWHERE, NOWHERE]);
    spy.mockRestore();
  });

  it("measures the first copy that has a size of a block rendered more than once", async () => {
    const spy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: Element) {
        const places: Record<string, DOMRect> = {
          hidden: new DOMRect(0, 0, 0, 0),
          first: new DOMRect(8, 60, 200, 30),
          second: new DOMRect(8, 160, 200, 30),
        };
        return places[this.className] ?? new DOMRect();
      });
    const copy = (name: string) =>
      `<p data-node-id="0.1#t" class="${name}">a</p>`;
    const s = runScript(`${copy("hidden")}${copy("first")}${copy("second")}`);
    highlight("0.1#t");
    await measured();
    expect(geometries(s)).toEqual([["0.1#t", PLACE]]);
    spy.mockRestore();
  });

  it("on a resize, a scroll or a late load, sends only a place that moved", async () => {
    let at = new DOMRect(8, 60, 200, 30);
    const spy = vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockImplementation(() => at);
    const s = runScript(TWO);
    const events = ["resize", "scroll", "load"];
    const all = async () => {
      for (const type of events) {
        window.dispatchEvent(new Event(type));
        await measured();
      }
    };
    highlight("0.1#t");
    await measured();
    await all();
    // Less than a pixel is no move.
    at = new DOMRect(8.2, 60.4, 200, 30);
    await all();
    expect(geometries(s)).toHaveLength(1);
    for (const [i, type] of events.entries()) {
      at = new DOMRect(8, 100 + i * 10, 200, 30);
      window.dispatchEvent(new Event(type));
      await measured();
      expect(geometries(s).at(-1)).toEqual([
        "0.1#t",
        { x: 8, y: 100 + i * 10, width: 200, height: 30 },
      ]);
    }
    expect(geometries(s)).toHaveLength(4);
    spy.mockRestore();
  });

  it("reports nothing on a resize before a block is selected", async () => {
    const s = runScript(TWO);
    window.dispatchEvent(new Event("resize"));
    await measured();
    expect(geometries(s)).toEqual([]);
  });
});

describe("withCanvasScript", () => {
  it("appends the script when the html has no </body>", () => {
    expect(withCanvasScript("<p>x</p>", "https://app.test", "n")).toMatch(
      /^<p>x<\/p><style>/
    );
  });

  it("posts to the parent origin, never the wildcard", () => {
    const spy = vi.spyOn(window.parent, "postMessage");
    try {
      new Function(canvasScriptSource("https://app.test", "n"))();
      expect(spy).toHaveBeenCalled();
      for (const call of spy.mock.calls) {
        expect(call[1]).toBe("https://app.test");
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("an origin containing </script> can't close the script tag", () => {
    const html = withCanvasScript(
      "<p>x</p>",
      'https://a.test"</script><b>',
      '"</script><i>'
    );
    // One script element: the only </script> is the closing one.
    expect(html.match(/<\/script>/gi)).toHaveLength(1);
    expect(html).not.toContain("<b>");
    expect(html).not.toContain("<i>");
  });
});

describe("the selected block's place", () => {
  const PLACE = { x: 10, y: 20, width: 300, height: 40 };

  /** The frame with what its overlay is given written out. */
  function mountPlaced(selectedId = "0.0#h") {
    const view = mount(selectedId);
    const props = {
      ...view.props,
      overlay: (block: unknown) => <output>{JSON.stringify(block)}</output>,
    };
    const show = (more: Partial<ComponentProps<typeof CanvasFrame>> = {}) =>
      view.rerender(<CanvasFrame {...props} {...more} />);
    show();
    const given = () =>
      JSON.parse(view.container.querySelector("output")?.textContent ?? "");
    const report = (more: Record<string, unknown> = {}) =>
      view.send({
        type: "wraps-canvas:geometry",
        id: "0.0#h",
        rect: PLACE,
        pad: null,
        cells: null,
        ...more,
      });
    return { ...view, show, given, report };
  }

  it("gives the overlay, before the frame, the place the frame reports for the selected block", () => {
    const { given, report, container, iframe } = mountPlaced();
    expect(given()).toBeNull();
    report();
    expect(given()).toEqual(PLACE);
    expect(
      container.querySelector("output")?.compareDocumentPosition(iframe)
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("takes a stale id for the block it now is", () => {
    const { given, report } = mountPlaced();
    report({ id: "0.0#old" });
    expect(given()).toEqual(PLACE);
  });

  it("keeps the place inside the frame's box", () => {
    const { given, report } = mountPlaced();
    report({ rect: { x: -40, y: 90_000, width: 100_000, height: 40 } });
    expect(given()).toEqual({ x: 0, y: 480, width: 600, height: 0 });
  });

  it.each([
    ["a wrong nonce", { nonce: "guess" }],
    ["an extra key", { extra: 1 }],
    ["an extra key in the rect", { rect: { ...PLACE, extra: 1 } }],
    ["a rect out of range", { rect: { ...PLACE, x: 100_001 } }],
    ["a negative size", { rect: { ...PLACE, height: -1 } }],
    ["an id that isn't in the tree", { id: "9.9#zz" }],
    ["a block that isn't selected", { id: "0.1#t" }],
  ])("ignores %s", (_name, wrong) => {
    const { given, report, iframe } = mountPlaced();
    report();
    post(
      {
        type: "wraps-canvas:geometry",
        id: "0.0#h",
        rect: { ...PLACE, y: 200 },
        pad: null,
        cells: null,
        nonce: nonceOf(iframe),
        ...wrong,
      },
      iframe.contentWindow
    );
    expect(given()).toEqual(PLACE);
  });

  it("forgets the place when the frame has none for the block", () => {
    const { given, report } = mountPlaced();
    report();
    report({ id: null, rect: null });
    expect(given()).toBeNull();
  });

  it("forgets the place with a new html, until that document reports", () => {
    const { given, report, show } = mountPlaced();
    report();
    show({ html: '<p data-node-id="0.0#h">new</p>' });
    expect(given()).toBeNull();
    report();
    expect(given()).toEqual(PLACE);
  });

  it("gives no place for another selection, another layout or an unread tree", () => {
    const { given, report, show } = mountPlaced();
    report();
    show({ selectedId: "0.1#t" });
    expect(given()).toBeNull();
    // The same block, though an edit changed its id.
    show({ selectedId: "0.0#edited" });
    expect(given()).toEqual(PLACE);
    show({ layoutRev: 1 });
    expect(given()).toBeNull();
    show({ treeStale: true });
    expect(given()).toBeNull();
  });

  it("ignores every report while the frame is behind, a null one too", () => {
    const { given, report, show } = mountPlaced();
    report();
    show({ behind: true });
    report({ id: null, rect: null });
    report({ rect: { ...PLACE, y: 200 } });
    show({ behind: false });
    expect(given()).toEqual(PLACE);
  });

  it("asks the frame again once it has caught up, or blocks may have moved", () => {
    const { iframe, show } = mountPlaced();
    const spy = vi.spyOn(iframe.contentWindow as Window, "postMessage");
    const asked = () => spy.mock.calls.length;
    show({ behind: true });
    expect(asked()).toBe(0);
    show({ behind: false });
    expect(spy.mock.calls).toEqual([
      [{ type: "wraps-canvas:highlight", id: "0.0#h" }, "*"],
    ]);
    show({ layoutRev: 1 });
    expect(asked()).toBe(2);
  });
});

describe("the selected block's padding", () => {
  const PLACE = { x: 10, y: 20, width: 300, height: 40 };
  const PAD = { rect: PLACE, top: 10, right: 20, bottom: 10, left: 20 };

  function mountPadded() {
    const view = mount("0.0#h");
    const props = {
      ...view.props,
      overlay: (block: unknown, _focusFrame: unknown, pad: unknown) => (
        <output>{JSON.stringify({ block, pad })}</output>
      ),
    };
    const show = (more: Partial<ComponentProps<typeof CanvasFrame>> = {}) =>
      view.rerender(<CanvasFrame {...props} {...more} />);
    show();
    const given = () =>
      JSON.parse(view.container.querySelector("output")?.textContent ?? "");
    const message = (more: Record<string, unknown> = {}) => ({
      type: "wraps-canvas:geometry",
      id: "0.0#h",
      rect: PLACE,
      pad: PAD,
      cells: null,
      ...more,
    });
    const report = (more: Record<string, unknown> = {}) =>
      view.send(message(more));
    return { ...view, show, given, message, report };
  }

  it("gives the overlay the padding beside the block's place", () => {
    const { given, report } = mountPadded();
    report();
    expect(given()).toEqual({ block: PLACE, pad: PAD });
  });

  it("keeps the padding box inside the frame's box", () => {
    const { given, report } = mountPadded();
    report({
      pad: { ...PAD, rect: { x: -5, y: 470, width: 9000, height: 40 } },
    });
    expect(given().pad.rect).toEqual({ x: 0, y: 470, width: 600, height: 10 });
  });

  it.each([
    ["a missing key", { pad: { rect: PLACE, top: 1, right: 1, bottom: 1 } }],
    ["an extra key", { pad: { ...PAD, extra: 1 } }],
    ["a negative side", { pad: { ...PAD, top: -1 } }],
    ["a fractional side", { pad: { ...PAD, left: 1.5 } }],
    ["a side over 2000", { pad: { ...PAD, right: 2001 } }],
    ["no padding key at all", { pad: undefined }],
    ["a wrong nonce", { nonce: "guess" }],
  ])("drops a message with %s", (_name, wrong) => {
    const { given, report, message, iframe } = mountPadded();
    report();
    post(
      {
        ...message({ rect: { ...PLACE, y: 200 } }),
        nonce: nonceOf(iframe),
        ...wrong,
      },
      iframe.contentWindow
    );
    expect(given()).toEqual({ block: PLACE, pad: PAD });
  });

  it("gives no padding while the frame is behind, though the block stays", () => {
    const { given, report, show } = mountPadded();
    report();
    show({ behind: true });
    expect(given()).toEqual({ block: PLACE, pad: null });
    show({ behind: false });
    expect(given()).toEqual({ block: PLACE, pad: PAD });
  });

  it("forgets the padding with another selection, layout or render", () => {
    const { given, report, show } = mountPadded();
    report();
    show({ layoutRev: 1 });
    expect(given()).toEqual({ block: null, pad: null });
    report();
    show({ layoutRev: 1, html: '<p data-node-id="0.0#h">new</p>' });
    expect(given()).toEqual({ block: null, pad: null });
  });
});

describe("the canvas script's padding", () => {
  const NONCE = "n-pad";
  let stop: () => void = () => {};
  afterEach(() => stop());

  /** Runs the script on `body`; `measure` selects `id` and answers its `pad`. */
  function runScript(body: string) {
    document.head.innerHTML = "";
    document.body.innerHTML = body;
    const pads: unknown[] = [];
    const cells: unknown[] = [];
    const onMessage = (e: MessageEvent) => {
      if (e.data?.nonce === NONCE && e.data.type === "wraps-canvas:geometry") {
        pads.push(e.data.pad);
        cells.push(e.data.cells);
      }
    };
    window.addEventListener("message", onMessage);
    const added: Parameters<typeof window.addEventListener>[] = [];
    const add = window.addEventListener.bind(window);
    const spy = vi
      .spyOn(window, "addEventListener")
      .mockImplementation((...args: Parameters<typeof add>) => {
        added.push(args);
        add(...args);
      });
    try {
      new Function(canvasScriptSource(window.location.origin, NONCE))();
    } finally {
      spy.mockRestore();
    }
    stop = () => {
      window.removeEventListener("message", onMessage);
      for (const [type, listener, options] of added) {
        window.removeEventListener(type, listener, options);
      }
    };
    const measured = () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => setTimeout(resolve, 0));
      });
    return {
      pads,
      cells,
      measured,
      async measure(id: string) {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: { type: "wraps-canvas:highlight", id },
            source: window,
          })
        );
        await measured();
        return pads.at(-1);
      },
    };
  }

  const placed = () =>
    vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(8, 60, 200, 30));

  it("measures the padding box, less the borders, and the sides rounded", async () => {
    const rects = placed();
    const s = runScript(
      '<div data-node-id="0#a" style="display:block;padding:10.4px 20.6px 30px 40px;border-style:solid;border-width:1px 2px 3px 4px">a</div>'
    );
    expect(await s.measure("0#a")).toEqual({
      rect: { x: 12, y: 61, width: 194, height: 26 },
      top: 10,
      right: 21,
      bottom: 30,
      left: 40,
    });
    rects.mockRestore();
  });

  it("sends a padding change alone, reported by a resize", async () => {
    const rects = placed();
    const s = runScript(
      '<div data-node-id="0#a" style="display:block;padding:10px">a</div>'
    );
    await s.measure("0#a");
    window.dispatchEvent(new Event("resize"));
    await s.measured();
    expect(s.pads).toHaveLength(1);
    (document.querySelector("div") as HTMLElement).style.padding = "12px";
    window.dispatchEvent(new Event("resize"));
    await s.measured();
    expect(s.pads).toHaveLength(2);
    expect(s.pads[1]).toMatchObject({ top: 12, left: 12 });
    rects.mockRestore();
  });

  it.each([
    "inline",
    "contents",
    "table-row",
    "table-row-group",
    "table-header-group",
    "table-footer-group",
  ])("sends null for display: %s, which draws no padding", async (display) => {
    const rects = placed();
    const s = runScript(
      `<div data-node-id="0#a" style="display:${display};padding:10px">a</div>`
    );
    expect(await s.measure("0#a")).toBeNull();
    rects.mockRestore();
  });

  it("sends null for a table with collapsed borders, and measures one without", async () => {
    const rects = placed();
    const cell = "<tbody><tr><td>a</td></tr></tbody>";
    const s = runScript(
      `<table data-node-id="0#a" style="display:table;border-collapse:collapse;padding:10px">${cell}</table><table data-node-id="1#b" style="display:table;border-collapse:separate;padding:10px">${cell}</table>`
    );
    expect(await s.measure("0#a")).toBeNull();
    expect(await s.measure("1#b")).toMatchObject({ top: 10 });
    rects.mockRestore();
  });

  it("sends null when a side is over 2000, and measures one at 2000", async () => {
    const rects = placed();
    const s = runScript(
      '<div data-node-id="0#a" style="display:block;padding-top:2001px">a</div><div data-node-id="1#b" style="display:block;padding-top:2000px">b</div>'
    );
    expect(await s.measure("0#a")).toBeNull();
    expect(await s.measure("1#b")).toMatchObject({ top: 2000 });
    rects.mockRestore();
  });

  it("measures Body on its first cell with no id", async () => {
    const rects = placed();
    // As `<Body>` renders: the id on <body>, the style on a cell inside it.
    document.body.setAttribute("data-node-id", "0#body");
    const s = runScript(
      '<table><tbody><tr><td style="display:table-cell;padding:24px 6px"><table><tbody><tr><td data-node-id="0.0#c" style="padding:1px">a</td></tr></tbody></table></td></tr></tbody></table>'
    );
    expect(await s.measure("0#body")).toMatchObject({ top: 24, left: 6 });
    document.body.removeAttribute("data-node-id");
    rects.mockRestore();
  });

  /** Elements measure what their `data-box` says, `x y width height`. */
  const boxed = () =>
    vi
      .spyOn(Element.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: Element) {
        const [x, y, width, height] = (
          this.getAttribute("data-box") ?? "0 0 300 40"
        )
          .split(" ")
          .map(Number);
        return new DOMRect(x, y, width, height);
      });
  const td = (box: string, inner = "a", attrs = "") =>
    `<td data-box="${box}" ${attrs}>${inner}</td>`;
  /** A `<Row>` as it renders: the id on the table, one row of cells. */
  const rowOf = (cells: string, id = "0#row") =>
    `<table data-node-id="${id}"><tbody><tr>${cells}</tr></tbody></table>`;
  const cellsAt = async (body: string, id: string) => {
    const rects = boxed();
    const s = runScript(body);
    await s.measure(id);
    rects.mockRestore();
    // Off the window: a test here may run the script twice.
    stop();
    return s.cells.at(-1);
  };

  it("sends a selected Row the cells of its first row, edges rounded so they still touch", async () => {
    const cells = ["8", "202.67", "397.33"].map((x) =>
      td(`${x} 60 194.67 30.5`)
    );
    expect(await cellsAt(rowOf(cells.join("")), "0#row")).toEqual([
      { x: 8, y: 60, width: 195, height: 31 },
      { x: 203, y: 60, width: 194, height: 31 },
      { x: 397, y: 60, width: 195, height: 31 },
    ]);
  });

  const TWO_COLUMNS = [
    { x: 8, y: 60, width: 100, height: 30 },
    { x: 108, y: 60, width: 200, height: 30 },
  ];

  it("sends a selected Column the cells of its own row, not those of a Row nested beside it", async () => {
    const nested = rowOf(td("120 60 50 20") + td("170 60 50 20"), "0.1#in");
    const body = rowOf(
      td("8 60 100 30", "a", 'data-node-id="0.0#a"') +
        td("108 60 200 30", nested)
    );
    expect(await cellsAt(body, "0.0#a")).toEqual(TWO_COLUMNS);
    expect(await cellsAt(body, "0#row")).toEqual(TWO_COLUMNS);
  });

  it("sends four cells, and null past four", async () => {
    const cells = (n: number) =>
      rowOf(
        Array.from({ length: n }, (_, i) => td(`${i * 10} 0 10 30`)).join("")
      );
    expect(await cellsAt(cells(4), "0#row")).toHaveLength(4);
    expect(await cellsAt(cells(5), "0#row")).toBeNull();
  });

  it.each([
    [
      "a block that is neither a cell nor a table",
      '<p data-node-id="0#p">a</p>',
    ],
    ["a table with no row", '<table data-node-id="0#p"></table>'],
  ])("sends no cells for %s", async (_name, body) => {
    expect(await cellsAt(body, "0#p")).toBeNull();
  });

  it("sends a change of the cells alone, reported by a resize", async () => {
    const rects = boxed();
    const s = runScript(rowOf(td("0 0 150 30") + td("150 0 150 30")));
    await s.measure("0#row");
    window.dispatchEvent(new Event("resize"));
    await s.measured();
    expect(s.cells).toHaveLength(1);
    document.querySelector("td")?.setAttribute("data-box", "0 0 120 30");
    window.dispatchEvent(new Event("resize"));
    await s.measured();
    expect(s.cells).toHaveLength(2);
    rects.mockRestore();
  });

  it("sends null for a Body with no cell of its own", async () => {
    const rects = placed();
    document.body.setAttribute("data-node-id", "0#body");
    const s = runScript('<p data-node-id="0.0#p">a</p>');
    expect(await s.measure("0#body")).toBeNull();
    document.body.removeAttribute("data-node-id");
    rects.mockRestore();
  });
});

describe("the cells of the selected block's row", () => {
  const PLACE = { x: 10, y: 20, width: 300, height: 40 };
  const CELLS = [
    { x: 10, y: 20, width: 150, height: 40 },
    { x: 160, y: 20, width: 150, height: 40 },
  ];

  function mountRow() {
    const view = mount("0.0#h");
    const props = {
      ...view.props,
      overlay: (
        block: unknown,
        _focusFrame: unknown,
        _pad: unknown,
        cells: unknown,
        box: unknown
      ) => <output>{JSON.stringify({ block, cells, box })}</output>,
    };
    const show = (more: Partial<ComponentProps<typeof CanvasFrame>> = {}) =>
      view.rerender(<CanvasFrame {...props} {...more} />);
    show();
    const given = () =>
      JSON.parse(view.container.querySelector("output")?.textContent ?? "");
    const message = (more: Record<string, unknown> = {}) => ({
      type: "wraps-canvas:geometry",
      id: "0.0#h",
      rect: PLACE,
      pad: null,
      cells: CELLS,
      ...more,
    });
    const report = (more: Record<string, unknown> = {}) =>
      view.send(message(more));
    return { ...view, show, given, message, report };
  }

  it("gives the overlay the cells as measured, past the frame's edge too, and the frame's size", () => {
    const { given, report } = mountRow();
    const wide = [
      { x: -8, y: 20, width: 260, height: 40 },
      { x: 252, y: 20, width: 900, height: 40 },
    ];
    report({ cells: wide });
    expect(given()).toEqual({
      block: PLACE,
      cells: wide,
      box: { width: 600, height: 480 },
    });
  });

  it.each([
    ["a cell with a missing key", { cells: [{ x: 1, y: 1, width: 1 }] }],
    ["a cell with an extra key", { cells: [{ ...CELLS[0], extra: 1 }] }],
    ["a negative width", { cells: [{ ...CELLS[0], width: -1 }] }],
    ["a cell out of range", { cells: [{ ...CELLS[0], x: 100_001 }] }],
    ["five cells", { cells: Array.from({ length: 5 }, () => CELLS[0]) }],
    ["cells that aren't a list", { cells: CELLS[0] }],
    ["no cells key at all", { cells: undefined }],
  ])("drops a message with %s", (_name, wrong) => {
    const { given, report, message, iframe } = mountRow();
    report();
    post(
      {
        ...message({ rect: { ...PLACE, y: 200 } }),
        nonce: nonceOf(iframe),
        ...wrong,
      },
      iframe.contentWindow
    );
    expect(given()).toMatchObject({ block: PLACE, cells: CELLS });
  });

  it("gives no cells while the frame is behind, or for another layout", () => {
    const { given, report, show } = mountRow();
    report();
    show({ behind: true });
    expect(given()).toMatchObject({ block: PLACE, cells: null });
    show({ behind: false });
    expect(given()).toMatchObject({ cells: CELLS });
    show({ layoutRev: 1 });
    expect(given()).toMatchObject({ block: null, cells: null });
  });
});
