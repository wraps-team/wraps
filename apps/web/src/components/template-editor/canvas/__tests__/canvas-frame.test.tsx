/**
 * @vitest-environment jsdom
 */

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CanvasFrame,
  type FrameChannel,
  type FrameEditHandlers,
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

  it("passes an edit request on with its resolved id, the island's messages with the id it sent, and drops runs that don't parse", () => {
    const { send, props } = mount();
    const runs = [
      { type: "text", text: "Hi ", marks: [] },
      { type: "text", text: "you", marks: [{ type: "bold" }] },
    ];
    send({ type: "wraps-canvas:edit-request", id: "0.0#old" });
    send({ type: "wraps-canvas:editing", id: "0.0#h" });
    send({ type: "wraps-canvas:commit", id: "0.0#h", runs });
    send({ type: "wraps-canvas:cancelled", id: "0.0#h" });
    send({ type: "wraps-canvas:island-error", message: "boom" });
    // A run the inline schema doesn't know, and an id that isn't in the tree.
    send({
      type: "wraps-canvas:commit",
      id: "0.0#h",
      runs: [{ type: "html", html: "<b>x</b>", marks: [] }],
    });
    send({ type: "wraps-canvas:island-error", message: "x".repeat(201) });
    send({ type: "wraps-canvas:held", id: "0.0#h", extra: true });
    // An edit request for an id the tree doesn't have is dropped; the island's messages name the session's block
    // even once the tree moved on (after a 409), and the session checks them.
    send({ type: "wraps-canvas:edit-request", id: "9.9#zz" });
    send({ type: "wraps-canvas:commit", id: "9.9#zz", runs });
    send({ type: "wraps-canvas:cancelled", id: "9.9#zz" });
    send({ type: "wraps-canvas:held", id: "9.9#zz" });
    expect(props.edits.onEditRequest.mock.calls).toEqual([["0.0#h"]]);
    expect(props.edits.onEditing.mock.calls).toEqual([["0.0#h"]]);
    expect(props.edits.onCommit.mock.calls).toEqual([
      ["0.0#h", runs],
      ["9.9#zz", runs],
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

  it("a new render with the same html is still a new document", () => {
    const { iframe, props, rerender } = mount();
    iframe.dispatchEvent(new Event("load"));
    const first = nonceOf(iframe);
    rerender(<CanvasFrame {...props} />);
    expect(nonceOf(iframe)).toBe(first);
    rerender(<CanvasFrame {...props} revision={1} />);
    expect(nonceOf(iframe)).not.toBe(first);
    const channel = props.edits.bindChannel.mock.calls[0]?.[0];
    expect(channel?.ready()).toBe(false);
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
      /** What the script posted, less its height and hover reports and the nonce each carries. */
      posted: () =>
        sent
          .filter(
            (m) =>
              m.type !== "wraps-canvas:height" &&
              m.type !== "wraps-canvas:hover"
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

  it("losing focus finishes the edit", () => {
    const s = runScript('<p data-node-id="0.1#t">a</p>');
    fromParent(editMessage("0.1#t"));
    const island = fakeIsland();
    loadIsland(island);
    window.dispatchEvent(new Event("blur"));
    expect(island.finish).toHaveBeenCalledTimes(1);
    s.done();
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
