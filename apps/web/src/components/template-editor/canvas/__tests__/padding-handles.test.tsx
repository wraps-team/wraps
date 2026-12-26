/**
 * @vitest-environment jsdom
 */

// The padding grips on their own, then in the real Visual view: the real editor
// hook, outline, inspector and engine, with the API and the frame as stand-ins.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ModuleSet } from "@wraps/template-engine";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BlockPad } from "../canvas-frame";
import { CanvasView } from "../canvas-view";
import { PaddingHandles } from "../padding-handles";
import { engineApi } from "./engine-api";
import { byTag, canvasTree, template } from "./engine-tree";

/** jsdom has no pointer capture. */
const capture = vi.fn();
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, "setPointerCapture", {
    configurable: true,
    value: capture,
  });
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(HTMLElement.prototype, "setPointerCapture");
  capture.mockReset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

const BLOCKS = `<Section style={{ padding: "10px 20px" }}><Text>one</Text></Section>
<Section className="pt-4 p-6"><Text>two</Text></Section>`;
const BLOCK = { x: 10, y: 100, width: 300, height: 90 };
const PAD: BlockPad = {
  rect: BLOCK,
  top: 10,
  right: 20,
  bottom: 10,
  left: 20,
};

const grips = () => [
  ...document.querySelectorAll<HTMLElement>('[data-slot="padding-grip"]'),
];
const sides = () => grips().map((g) => g.dataset.side);
const grip = (side: string) =>
  grips().find((g) => g.dataset.side === side) as HTMLElement;
const value = () =>
  document.querySelector('[data-slot="padding-value"]')?.textContent ?? null;
/** A box as its classes read it, in pixels. */
const boxOf = (el: HTMLElement) =>
  ["--x", "--y", "--w", "--h"].map((v) =>
    Number.parseFloat(el.style.getPropertyValue(v))
  );
const bands = () =>
  Object.fromEntries(
    [
      ...document.querySelectorAll<HTMLElement>('[data-slot="padding-band"]'),
    ].map((b) => [b.dataset.side, boxOf(b)])
  );
const takesPointer = (el: HTMLElement) =>
  el.classList.contains("pointer-events-auto");

/** A pointer with its primary button down, as a press or a move under capture has it. */
const at = (x: number, y: number) => ({
  button: 0,
  buttons: 1,
  pointerId: 1,
  clientX: x,
  clientY: y,
});
const press = (el: HTMLElement, x = 100, y = 100) =>
  fireEvent.pointerDown(el, at(x, y));
const move = (el: HTMLElement, x: number, y: number) =>
  fireEvent.pointerMove(el, at(x, y));
const release = (el: HTMLElement, x: number, y: number) =>
  fireEvent.pointerUp(el, at(x, y));
/** Press, travel, release. */
function drag(side: string, dx: number, dy: number) {
  const el = grip(side);
  press(el);
  move(el, 100 + dx, 100 + dy);
  release(el, 100 + dx, 100 + dy);
}

describe("PaddingHandles", () => {
  const tree = canvasTree(template(BLOCKS));
  const section = byTag(tree, "Section").id;
  const overridden = byTag(tree, "Section", 1).id;

  function mount(props: Partial<ComponentProps<typeof PaddingHandles>> = {}) {
    const all = {
      block: BLOCK,
      pad: PAD,
      tree,
      selectedId: section,
      edit: vi.fn(() => Promise.resolve(true)),
      hidden: false,
      focusFrame: vi.fn(),
      ...props,
    } satisfies ComponentProps<typeof PaddingHandles>;
    const view = render(<PaddingHandles {...all} />);
    const show = (more: Partial<ComponentProps<typeof PaddingHandles>> = {}) =>
      view.rerender(<PaddingHandles {...all} {...more} />);
    /** The ops of the nth edit, built as the queue would build them. */
    const ops = (n = 0) =>
      (
        vi.mocked(all.edit).mock.calls[n] as unknown as [
          (ctx: object) => { ops: unknown },
        ]
      )[0]({ targetId: section, tree }).ops;
    return { ...all, ...view, show, ops };
  }

  const wrote = (side: string, px: number) => [
    { op: "setStyle", id: section, key: `padding${side}`, value: `${px}px` },
  ];

  it("puts a grip in the middle of each side, 8px deep and at most 32 long", () => {
    mount();
    expect(sides()).toEqual(["top", "right", "bottom", "left"]);
    expect(boxOf(grip("top"))).toEqual([144, 96, 32, 8]);
    expect(boxOf(grip("bottom"))).toEqual([144, 186, 32, 8]);
    // A third of a 90px side.
    expect(boxOf(grip("left"))).toEqual([6, 130, 8, 30]);
    expect(boxOf(grip("right"))).toEqual([306, 130, 8, 30]);
  });

  it("is hidden from assistive technology, and no grip is a tab stop", () => {
    mount();
    expect(
      grip("top").closest('[data-slot="padding-handles"]')?.ariaHidden
    ).toBe("true");
    for (const el of grips()) {
      expect(el.hasAttribute("tabindex")).toBe(false);
      expect(el.tagName).toBe("DIV");
    }
  });

  it.each([
    ["no block", { block: null }],
    ["no padding", { pad: null }],
    ["nothing selected", { selectedId: null }],
    ["a block that isn't in the tree", { selectedId: "9.9#zz" }],
    ["something else having the block", { hidden: true }],
  ])("has no grip with %s", (_name, props) => {
    mount(props);
    expect(sides()).toEqual([]);
  });

  it("has no grip on a side whose write is overridden", () => {
    mount({ selectedId: overridden });
    expect(sides()).toEqual(["right", "bottom", "left"]);
  });

  it("has no grip on a side that already measures more than 400px", () => {
    mount({ pad: { ...PAD, top: 401, left: 400 } });
    expect(sides()).toEqual(["right", "bottom", "left"]);
  });

  it.each([
    [{ width: 47 }, ["right", "left"]],
    [{ width: 48 }, ["top", "right", "bottom", "left"]],
    [{ height: 31 }, ["top", "bottom"]],
    [{ height: 32 }, ["top", "right", "bottom", "left"]],
  ])("leaves out the grips a block of %o is too small for", (size, shown) => {
    mount({ block: { ...BLOCK, ...size } });
    expect(sides()).toEqual(shown);
  });

  it("takes the pointer only 300ms after the grips appear, and again after they move", () => {
    vi.useFakeTimers();
    const view = mount();
    expect(grips().map(takesPointer)).toEqual([false, false, false, false]);
    act(() => vi.advanceTimersByTime(299));
    expect(takesPointer(grip("top"))).toBe(false);
    act(() => vi.advanceTimersByTime(1));
    expect(grips().map(takesPointer)).toEqual([true, true, true, true]);
    view.show({ block: { ...BLOCK, y: 120 } });
    expect(takesPointer(grip("top"))).toBe(false);
    act(() => vi.advanceTimersByTime(300));
    expect(takesPointer(grip("top"))).toBe(true);
  });

  it("tints the four measured paddings while a grip is hovered", () => {
    mount();
    expect(bands()).toEqual({});
    fireEvent.pointerEnter(grip("left"));
    expect(bands()).toEqual({
      top: [10, 100, 300, 10],
      right: [290, 110, 20, 70],
      bottom: [10, 180, 300, 10],
      left: [10, 110, 20, 70],
    });
    expect(value()).toBeNull();
    fireEvent.pointerLeave(grip("left"));
    expect(bands()).toEqual({});
  });

  it("takes capture at the press and leaves its default alone", () => {
    mount();
    expect(press(grip("top"))).toBe(true);
    expect(capture).toHaveBeenCalledWith(1);
  });

  it.each([
    ["top", 0, 14, "Top", 24],
    ["bottom", 0, 14, "Bottom", 24],
    ["left", 14, 0, "Left", 34],
    ["right", -14, 0, "Right", 34],
  ])(
    "dragging %s shows the number it then writes, once",
    (side, dx, dy, key, px) => {
      const view = mount();
      const el = grip(side);
      press(el);
      move(el, 100 + dx, 100 + dy);
      expect(value()).toBe(`${px}px`);
      // The grip keeps its element through the re-renders: it holds capture.
      expect(grip(side)).toBe(el);
      expect(view.edit).not.toHaveBeenCalled();
      release(el, 100 + dx, 100 + dy);
      expect(view.edit).toHaveBeenCalledTimes(1);
      expect(view.ops()).toEqual(wrote(key, px));
      expect(value()).toBeNull();
      // The browser lets go of the capture after the release.
      fireEvent.lostPointerCapture(el, { pointerId: 1 });
      expect(view.edit).toHaveBeenCalledTimes(1);
    }
  );

  it("moves the dragged band with the value", () => {
    mount();
    const el = grip("top");
    press(el);
    move(el, 100, 130);
    expect(bands().top).toEqual([10, 100, 300, 40]);
    release(el, 100, 130);
    // The bottom one grows down from where the content ends.
    const bottom = grip("bottom");
    press(bottom);
    move(bottom, 100, 130);
    expect(bands().bottom).toEqual([10, 180, 300, 40]);
  });

  it.each([
    ["no travel", 0, 0],
    ["travel under 3px", 0, 2],
    ["travel across the side", 40, 0],
  ])("writes nothing after %s", (_name, dx, dy) => {
    const view = mount();
    drag("top", dx, dy);
    expect(view.edit).not.toHaveBeenCalled();
  });

  it("writes nothing for a drag past 0 on a side that is 0", () => {
    const view = mount({ pad: { ...PAD, top: 0 } });
    drag("top", 0, -60);
    expect(view.edit).not.toHaveBeenCalled();
  });

  it("starts no drag on a press with Control, which opens the context menu on a Mac", () => {
    const view = mount();
    const el = grip("top");
    fireEvent.pointerDown(el, { ...at(100, 100), ctrlKey: true });
    move(el, 100, 130);
    release(el, 100, 130);
    expect(capture).not.toHaveBeenCalled();
    expect(value()).toBeNull();
    expect(view.edit).not.toHaveBeenCalled();
  });

  it("ends without a write on a move with the primary button up: its release was lost", () => {
    const view = mount();
    const el = grip("top");
    press(el);
    move(el, 100, 130);
    fireEvent.pointerMove(el, { ...at(100, 140), buttons: 0 });
    expect(value()).toBeNull();
    // The next click starts a drag of its own, which writes nothing by itself.
    press(el, 100, 140);
    release(el, 100, 140);
    expect(view.edit).not.toHaveBeenCalled();
  });

  it("leaves a drag to the pointer that began it", () => {
    const view = mount();
    const el = grip("top");
    press(el);
    move(el, 100, 130);
    const other = (x: number, y: number) => ({ ...at(x, y), pointerId: 2 });
    fireEvent.pointerDown(grip("bottom"), other(100, 100));
    expect(capture).toHaveBeenCalledTimes(1);
    fireEvent.pointerMove(el, other(100, 190));
    fireEvent.pointerCancel(el, other(100, 190));
    fireEvent.lostPointerCapture(el, { pointerId: 2 });
    fireEvent.pointerUp(el, other(100, 190));
    expect(value()).toBe("40px");
    expect(view.edit).not.toHaveBeenCalled();
    release(el, 100, 130);
    expect(view.edit).toHaveBeenCalledTimes(1);
    expect(view.ops()).toEqual(wrote("Top", 40));
  });

  it("clips the bands and the number to the frame, and neither takes a pointer", () => {
    mount();
    const el = grip("top");
    press(el);
    move(el, 100, 130);
    const guides = [
      ...document.querySelectorAll(
        '[data-slot="padding-band"], [data-slot="padding-value"]'
      ),
    ];
    expect(guides).toHaveLength(5);
    const layer = el.closest('[data-slot="padding-handles"]') as HTMLElement;
    expect(layer.classList.contains("pointer-events-none")).toBe(true);
    for (const guide of guides) {
      const clip = guide.closest(".overflow-hidden") as HTMLElement;
      // The clip is the layer's own box, which lies over the frame.
      expect(clip.classList.contains("inset-0")).toBe(true);
      expect(clip.parentElement).toBe(layer);
      expect(guide.closest(".pointer-events-auto")).toBeNull();
    }
  });

  it("starts a drag only with the primary button", () => {
    const view = mount();
    const el = grip("top");
    fireEvent.pointerDown(el, { ...at(100, 100), button: 2 });
    move(el, 100, 130);
    release(el, 100, 130);
    expect(capture).not.toHaveBeenCalled();
    expect(value()).toBeNull();
    expect(view.edit).not.toHaveBeenCalled();
  });

  type Mounted = ReturnType<typeof mount>;
  it.each<[string, (view: Mounted, el: HTMLElement) => void]>([
    ["Escape", () => fireEvent.keyDown(document.body, { key: "Escape" })],
    ["pointercancel", (_v, el) => fireEvent.pointerCancel(el, at(100, 130))],
    [
      "capture lost before the release",
      (_v, el) => fireEvent.lostPointerCapture(el, { pointerId: 1 }),
    ],
    [
      "the window losing focus",
      () => act(() => void window.dispatchEvent(new Event("blur"))),
    ],
    ["something else taking the block", (v) => v.show({ hidden: true })],
    ["the padding going out of date", (v) => v.show({ pad: null })],
    ["the block's place going", (v) => v.show({ block: null })],
    ["another block selected", (v) => v.show({ selectedId: overridden })],
  ])("ends without a write on %s", (_name, cancel) => {
    const view = mount();
    const el = grip("top");
    press(el);
    move(el, 100, 130);
    cancel(view, el);
    expect(value()).toBeNull();
    move(el, 100, 140);
    release(el, 100, 140);
    // And the drag doesn't come back with the grips.
    view.show();
    expect(value()).toBeNull();
    release(grip("top"), 100, 140);
    expect(view.edit).not.toHaveBeenCalled();
  });

  // A selection the pointer paints becomes a native drag at the next press, and no keydown is heard during one.
  it.each(["selectstart", "dragstart"])(
    "lets no %s through while dragging",
    (type) => {
      mount();
      const goes = () =>
        fireEvent(
          document.body,
          new Event(type, { bubbles: true, cancelable: true })
        );
      const el = grip("top");
      press(el);
      expect(goes()).toBe(false);
      release(el, 100, 130);
      expect(goes()).toBe(true);
    }
  );

  it("takes Escape for itself only while dragging", () => {
    mount();
    const heard = vi.fn();
    document.addEventListener("keydown", heard);
    const el = grip("top");
    press(el);
    expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(false);
    expect(heard).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(true);
    expect(heard).toHaveBeenCalledTimes(1);
    document.removeEventListener("keydown", heard);
  });

  /** The canvas's frame, with focus. */
  function focusedFrame() {
    const frame = document.body.appendChild(document.createElement("iframe"));
    frame.focus();
    expect(document.activeElement).toBe(frame);
    return frame;
  }

  it.each(["released", "cancelled"])(
    "takes focus out of the frame at the press, and gives it back when %s",
    (how) => {
      vi.useFakeTimers();
      const view = mount();
      focusedFrame();
      const el = grip("top");
      press(el);
      expect(document.activeElement).toBe(document.body);
      move(el, 100, 130);
      if (how === "released") {
        release(el, 100, 130);
      } else {
        fireEvent.keyDown(document.body, { key: "Escape" });
      }
      expect(view.focusFrame).not.toHaveBeenCalled();
      act(() => vi.runAllTimers());
      expect(view.focusFrame).toHaveBeenCalledTimes(1);
    }
  );

  it("leaves focus to whatever else took it, and to a press that found it elsewhere", () => {
    vi.useFakeTimers();
    const view = mount();
    focusedFrame();
    const input = document.body.appendChild(document.createElement("input"));
    const el = grip("top");
    press(el);
    release(el, 100, 130);
    input.focus();
    act(() => vi.runAllTimers());
    // Pressed again, with focus where it was.
    drag("top", 0, 20);
    act(() => vi.runAllTimers());
    expect(view.focusFrame).not.toHaveBeenCalled();
  });
});

describe("the grips in the Visual view", () => {
  const RECT = { x: 10, y: 100, width: 300, height: 90 };
  const flush = () =>
    act(() => new Promise<void>((resolve) => setTimeout(resolve)));
  const frame = () => screen.getByTitle("Template canvas") as HTMLIFrameElement;
  const srcdoc = () => frame().getAttribute("srcdoc") ?? "";
  const row = (name: string) =>
    within(screen.getByRole("tree", { name: "Outline" })).getAllByRole(
      "treeitem",
      { name }
    )[0] as HTMLElement;

  function frameSays(data: Record<string, unknown>) {
    const nonce = /var NONCE = "([^"]+)"/.exec(srcdoc())?.[1];
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: { ...data, nonce },
          source: frame().contentWindow,
        })
      );
    });
  }

  async function mount(ms: ModuleSet = template(BLOCKS)) {
    const api = engineApi(ms);
    api.renderBySource();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <CanvasView
          flushRef={{ current: null }}
          onKept={() => true}
          onOpenCode={() => undefined}
          onRefusedTextEnded={() => undefined}
          orgSlug="acme"
          templateId="tpl_1"
        />
      </QueryClientProvider>
    );
    await screen.findByRole("tree", { name: "Outline" });
    await screen.findByTitle("Template canvas");
    const loadFrame = () =>
      act(() => {
        frame().dispatchEvent(new Event("load"));
      });
    loadFrame();
    const id = (tag: string) => byTag(canvasTree(api.ms()), tag).id;
    /** The frame's report of the first Section. */
    const report = (top = 10) =>
      frameSays({
        type: "wraps-canvas:geometry",
        id: id("Section"),
        rect: RECT,
        pad: { rect: RECT, top, right: 20, bottom: 10, left: 20 },
        cells: null,
      });
    fireEvent.click(row("Section"));
    await flush();
    report();
    return {
      ...api,
      id,
      report,
      /** The next render to arrive, loaded. */
      async rendered(before: string) {
        await waitFor(() => expect(srcdoc()).not.toBe(before));
        loadFrame();
        await flush();
      },
    };
  }

  it("one drag is one write and one Undo, and the grips wait for the new render", async () => {
    const view = await mount();
    const original = view.source();
    const send = view.hold();
    const before = srcdoc();
    drag("top", 0, 14);
    await waitFor(() => expect(view.sent()).toHaveLength(1));
    expect(view.sent()[0]).toMatchObject({
      op: "setStyle",
      key: "paddingTop",
      value: "24px",
    });
    // Nothing to press again while the edit is out, whatever the frame says.
    expect(grips()).toEqual([]);
    view.report();
    expect(grips()).toEqual([]);
    await send();
    // Landed, and the old render still up.
    expect(grips()).toEqual([]);
    await view.rendered(before);
    expect(grips()).toEqual([]);
    view.report(24);
    expect(sides()).toEqual(["top", "right", "bottom", "left"]);
    // A second drag starts from the new value.
    drag("top", 0, 6);
    await waitFor(() => expect(view.sent()).toHaveLength(2));
    expect(view.sent()[1]).toMatchObject({ value: "30px" });
    const undo = () =>
      screen.getByRole<HTMLButtonElement>("button", { name: "Undo" });
    for (const left of [1, 0]) {
      await waitFor(() => expect(undo().disabled).toBe(false));
      fireEvent.click(undo());
      await waitFor(() => expect(view.undos()).toBe(2 - left));
      await flush();
    }
    await waitFor(() => expect(view.source()).toBe(original));
  });

  it("a value typed in the inspector, then a drag while it is out, sends the typed value only", async () => {
    const view = await mount();
    const user = userEvent.setup();
    const field = screen.getByLabelText("Padding");
    await user.clear(field);
    await user.type(field, "30px");
    const send = view.hold();
    const el = grip("top");
    // The press blurs the field, which commits it.
    await user.pointer({
      keys: "[MouseLeft>]",
      target: el,
      coords: { clientX: 500, clientY: 500 },
    });
    await waitFor(() => expect(view.sent()).toHaveLength(1));
    expect(grips()).toEqual([]);
    fireEvent.pointerMove(el, {
      buttons: 1,
      pointerId: 1,
      clientX: 500,
      clientY: 540,
    });
    fireEvent.pointerUp(el, {
      button: 0,
      pointerId: 1,
      clientX: 500,
      clientY: 540,
    });
    await send();
    await flush();
    expect(view.sent()).toEqual([
      expect.objectContaining({ key: "padding", value: "30px" }),
    ]);
  });

  it("comes back over the old padding after a refused write, with the inspector's error", async () => {
    const view = await mount();
    const send = view.hold();
    drag("top", 0, 14);
    await waitFor(() => expect(view.sent()).toHaveLength(1));
    expect(grips()).toEqual([]);
    await send({
      status: 422,
      body: { error: "invalid_op", message: "nope", opIndex: 0 },
    });
    await flush();
    expect(screen.getByRole("alert").textContent).toBe("nope");
    expect(sides()).toEqual(["top", "right", "bottom", "left"]);
    // From the padding the block still has.
    drag("top", 0, 6);
    await waitFor(() => expect(view.sent()).toHaveLength(2));
    expect(view.sent()[1]).toMatchObject({ value: "16px" });
  });

  it("is away while an Undo is out", async () => {
    const view = await mount();
    const before = srcdoc();
    drag("top", 0, 14);
    await view.rendered(before);
    view.report(24);
    expect(sides()).toHaveLength(4);
    const answer = view.holdUndo();
    const undo = screen.getByRole<HTMLButtonElement>("button", {
      name: "Undo",
    });
    await waitFor(() => expect(undo.disabled).toBe(false));
    fireEvent.click(undo);
    await waitFor(() => expect(view.undos()).toBe(1));
    expect(grips()).toEqual([]);
    view.report(24);
    expect(grips()).toEqual([]);
    await answer();
  });

  it("is away while the insert menu is open, and while a text edit is wanted", async () => {
    const view = await mount();
    expect(sides()).toHaveLength(4);
    frameSays({ type: "wraps-canvas:edit-request", id: view.id("Section") });
    expect(grips()).toEqual([]);
    // The read's answer doesn't parse, so the session ends.
    await flush();
    await flush();
    view.report();
    expect(sides()).toHaveLength(4);
    act(() => frame().focus());
    frameSays({
      type: "wraps-canvas:slash",
      id: view.id("Section"),
      rect: RECT,
    });
    await flush();
    expect(screen.getByRole("dialog", { name: "Insert block" })).toBeTruthy();
    expect(grips()).toEqual([]);
  });
});
