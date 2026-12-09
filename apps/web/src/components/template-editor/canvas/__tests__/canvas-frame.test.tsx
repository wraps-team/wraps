/**
 * @vitest-environment jsdom
 */

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CanvasFrame } from "../canvas-frame";
import { canvasScriptSource, withCanvasScript } from "../canvas-script";

const IDS = new Set(["0#r", "0.0#h", "0.1#t"]);
/** Like the view: an id in the tree, or a stale frame's id for the heading's path. */
const resolveId = (id: string) =>
  IDS.has(id) ? id : id === "0.0#old" ? "0.0#h" : null;

function mount(selectedId: string | null = null) {
  const props = {
    html: '<html><body><h1 data-node-id="0.0#h">Hi</h1></body></html>',
    resolveId,
    selectedId,
    width: 600,
    onSelect: vi.fn(),
    onHover: vi.fn(),
    onUndo: vi.fn(),
  };
  const view = render(<CanvasFrame {...props} />);
  const iframe = view.container.querySelector("iframe") as HTMLIFrameElement;
  return { ...view, props, iframe };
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
    expect(srcdoc).toContain(canvasScriptSource(window.location.origin));
    expect(srcdoc.indexOf("<script>")).toBeLessThan(srcdoc.indexOf("</body>"));
    expect(container.querySelector("[data-node-id]")).toBeNull();
  });

  it("calls onSelect for a select from the frame naming a node in the tree", () => {
    const { iframe, props } = mount();
    post({ type: "wraps-canvas:select", id: "0.0#h" }, iframe.contentWindow);
    expect(props.onSelect).toHaveBeenCalledWith("0.0#h");
  });

  it("selects the id resolveId gives for a stale frame's id", () => {
    const { iframe, props } = mount();
    post({ type: "wraps-canvas:select", id: "0.0#old" }, iframe.contentWindow);
    expect(props.onSelect).toHaveBeenCalledWith("0.0#h");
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
    const { iframe, props } = mount();
    post({ type: "wraps-canvas:select", id: "9.9#zz" }, iframe.contentWindow);
    post({ type: "wraps-canvas:hover", id: "9.9#zz" }, iframe.contentWindow);
    expect(props.onSelect).not.toHaveBeenCalled();
    expect(props.onHover).not.toHaveBeenCalled();
  });

  it("ignores a message whose shape doesn't parse", () => {
    const { iframe, props } = mount();
    const w = iframe.contentWindow;
    post({ type: "wraps-canvas:select", id: "0.0#h", extra: 1 }, w);
    post({ type: "wraps-canvas:select", id: 4 }, w);
    post({ type: "select", id: "0.0#h" }, w);
    post("wraps-canvas:select", w);
    post({ type: "wraps-canvas:height", px: 10_000_000 }, w);
    expect(props.onSelect).not.toHaveBeenCalled();
    expect(heightOf(iframe)).toBe("480px");
  });

  it("passes hover (and its clear), height and undo from the frame", () => {
    const { iframe, props } = mount();
    const w = iframe.contentWindow;
    post({ type: "wraps-canvas:hover", id: "0.1#t" }, w);
    post({ type: "wraps-canvas:hover", id: null }, w);
    post({ type: "wraps-canvas:height", px: 1234 }, w);
    post({ type: "wraps-canvas:undo" }, w);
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
  /**
   * Runs the script in this document, where `window.parent === window`, so
   * what it posts to the parent arrives here as message events.
   */
  function runScript(body: string) {
    document.body.innerHTML = body;
    const sent: unknown[] = [];
    const onMessage = (e: MessageEvent) => sent.push(e.data);
    window.addEventListener("message", onMessage);
    new Function(canvasScriptSource(window.location.origin))();
    return {
      sent,
      done: () => window.removeEventListener("message", onMessage),
    };
  }
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("selects the nearest node on click and stops link navigation", async () => {
    const s = runScript(
      '<a data-node-id="0.2#b" href="https://example.com"><span>Go</span></a>'
    );
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    document.querySelector("span")?.dispatchEvent(click);
    await flush();
    expect(click.defaultPrevented).toBe(true);
    expect(s.sent).toContainEqual({ type: "wraps-canvas:select", id: "0.2#b" });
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
    expect(s.sent).toContainEqual({ type: "wraps-canvas:undo" });
    s.done();
  });

  it("outlines every element with the highlighted id, read by getAttribute despite a clobbering name", async () => {
    const s = runScript(
      '<img name="querySelectorAll"><p data-node-id="0.1#t">a</p><p data-node-id="0.2#u">b</p>'
    );
    // jsdom's postMessage sends `source: null`; a real parent's is the parent window.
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
});

describe("withCanvasScript", () => {
  it("appends the script when the html has no </body>", () => {
    expect(withCanvasScript("<p>x</p>", "https://app.test")).toMatch(
      /^<p>x<\/p><style>/
    );
  });

  it("posts to the parent origin, never the wildcard", () => {
    const spy = vi.spyOn(window.parent, "postMessage");
    try {
      new Function(canvasScriptSource("https://app.test"))();
      expect(spy).toHaveBeenCalled();
      for (const call of spy.mock.calls) {
        expect(call[1]).toBe("https://app.test");
      }
    } finally {
      spy.mockRestore();
    }
  });

  it("an origin containing </script> can't close the script tag", () => {
    const html = withCanvasScript("<p>x</p>", 'https://a.test"</script><b>');
    // One script element: the only </script> is the closing one.
    expect(html.match(/<\/script>/gi)).toHaveLength(1);
    expect(html).not.toContain("<b>");
  });
});
