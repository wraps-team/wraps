/**
 * @vitest-environment jsdom
 */

// The column grips on their own, then in the real Visual view: the real editor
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
import type { ModuleSet } from "@wraps/template-engine";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pathOf } from "../canvas-api";
import type { BlockRect } from "../canvas-frame";
import { CanvasView } from "../canvas-view";
import { ColumnHandles } from "../column-handles";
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

const half = `style={{ width: "50%" }}`;
const column = (attrs: string, text: string) =>
  `<Column ${attrs}><Text>${text}</Text></Column>`;
const HALVES = `<Row>${column(half, "a")}${column(half, "b")}</Row>`;
const THIRDS = `<Row>${["a", "b", "c"].map((t) => column(`className="w-1/3"`, t)).join("")}</Row>`;
const FIXED = `<Row>${column("width={40}", "a")}${column("", "b")}</Row>`;

const BOX = { width: 600, height: 480 };
/** Cells side by side from `x = 0`, 100px down. */
const cellsOf = (...widths: number[]): BlockRect[] =>
  widths.map((width, i) => ({
    x: widths.slice(0, i).reduce((sum, w) => sum + w, 0),
    y: 100,
    width,
    height: 60,
  }));
const HALF_CELLS = cellsOf(300, 300);
const HIDDEN: BlockRect = { x: 0, y: 0, width: 0, height: 0 };

const grips = () => [
  ...document.querySelectorAll<HTMLElement>('[data-slot="column-grip"]'),
];
const edges = () => grips().map((g) => Number(g.dataset.edge));
const grip = (edge = 0) =>
  grips().find((g) => g.dataset.edge === `${edge}`) as HTMLElement;
const value = () =>
  document.querySelector('[data-slot="column-value"]')?.textContent ?? null;
/** A box as its classes read it, in pixels. */
const boxOf = (el: HTMLElement) =>
  ["--x", "--y", "--w", "--h"].map((v) =>
    Number.parseFloat(el.style.getPropertyValue(v))
  );
const line = () => {
  const el = document.querySelector<HTMLElement>('[data-slot="column-line"]');
  return el ? boxOf(el) : null;
};
const takesPointer = (el: HTMLElement) =>
  el.classList.contains("pointer-events-auto");

/** A pointer with its primary button down, as a press or a move under capture has it. */
const at = (x: number, y = 120) => ({
  button: 0,
  buttons: 1,
  pointerId: 1,
  clientX: x,
  clientY: y,
});
const press = (el: HTMLElement, x = 300) => fireEvent.pointerDown(el, at(x));
const move = (el: HTMLElement, x: number) => fireEvent.pointerMove(el, at(x));
const release = (el: HTMLElement, x: number) => fireEvent.pointerUp(el, at(x));
/** Press, travel, release. */
function drag(dx: number, edge = 0) {
  const el = grip(edge);
  press(el);
  move(el, 300 + dx);
  release(el, 300 + dx);
}

describe("ColumnHandles", () => {
  const halves = canvasTree(template(HALVES));
  const row = byTag(halves, "Row").id;
  const second = byTag(halves, "Column", 1).id;

  function mount(props: Partial<ComponentProps<typeof ColumnHandles>> = {}) {
    const all = {
      cells: HALF_CELLS,
      box: BOX,
      tree: halves,
      selectedId: row,
      edit: vi.fn(() => Promise.resolve(true)),
      hidden: false,
      focusFrame: vi.fn(),
      onDragging: vi.fn(),
      ...props,
    } satisfies ComponentProps<typeof ColumnHandles>;
    const view = render(<ColumnHandles {...all} />);
    const show = (more: Partial<ComponentProps<typeof ColumnHandles>> = {}) =>
      view.rerender(<ColumnHandles {...all} {...more} />);
    /** The nth edit, built as the queue would build it, and its options. */
    const sent = (n = 0) => {
      const [build, options] = vi.mocked(all.edit).mock.calls[n] as unknown as [
        (ctx: object) => unknown,
        unknown,
      ];
      return {
        edit: build({ targetId: all.selectedId, tree: all.tree }),
        options,
      };
    };
    return { ...all, ...view, show, sent };
  }

  const wrote = (widths: number[], selected = row) => ({
    edit: {
      ops: [{ op: "setColumns", id: row, widths }],
      select: { kind: "path", path: pathOf(selected) },
    },
    options: { structural: true },
  });

  it("puts an 8px grip on the line between two cells, as tall as the cells", () => {
    mount();
    expect(edges()).toEqual([0]);
    expect(boxOf(grip())).toEqual([296, 100, 8, 60]);
    expect(grip().classList.contains("cursor-col-resize")).toBe(true);
  });

  it("puts one on every edge, between cells that don't touch too", () => {
    const tree = canvasTree(template(THIRDS));
    const cells = [
      { x: 0, y: 100, width: 190, height: 60 },
      { x: 200, y: 100, width: 190, height: 60 },
      { x: 400, y: 100, width: 190, height: 60 },
    ];
    mount({ tree, selectedId: byTag(tree, "Row").id, cells });
    expect(edges()).toEqual([0, 1]);
    expect(boxOf(grip(0))).toEqual([191, 100, 8, 60]);
    expect(boxOf(grip(1))).toEqual([391, 100, 8, 60]);
  });

  it("is hidden from assistive technology, no grip is a tab stop, and nothing is drawn outside the frame", () => {
    mount();
    const layer = grip().closest('[data-slot="column-handles"]') as HTMLElement;
    expect(layer.ariaHidden).toBe("true");
    expect(layer.classList.contains("overflow-hidden")).toBe(true);
    expect(layer.classList.contains("inset-0")).toBe(true);
    expect(layer.classList.contains("pointer-events-none")).toBe(true);
    expect(grip().hasAttribute("tabindex")).toBe(false);
    expect(grip().tagName).toBe("DIV");
  });

  const fixed = canvasTree(template(FIXED));
  const thirds = canvasTree(template(THIRDS));
  const THREE = { tree: thirds, selectedId: byTag(thirds, "Row").id };
  it.each<[string, Partial<ComponentProps<typeof ColumnHandles>>]>([
    ["no cells", { cells: null }],
    ["fewer cells than Columns", { cells: cellsOf(600) }],
    ["more cells than Columns", { cells: cellsOf(200, 200, 200) }],
    [
      "cells that run right to left",
      { cells: [HALF_CELLS[1], HALF_CELLS[0]] as BlockRect[] },
    ],
    [
      "cells that overlap",
      { cells: [HALF_CELLS[0], { ...HALF_CELLS[1], x: 299 }] as BlockRect[] },
    ],
    ["cells with no width", { cells: cellsOf(0, 0) }],
    // As a Column whose content is all hidden at this width measures.
    [
      "no width on the first cell, its Column not empty",
      { cells: cellsOf(0, 600) },
    ],
    [
      "no width on the last cell, its Column not empty",
      { cells: cellsOf(600, 0) },
    ],
    // As a hidden Column's cell measures.
    ["a hidden first cell", { cells: [HIDDEN, cellsOf(600)[0] as BlockRect] }],
    [
      "a hidden first cell of three",
      { ...THREE, cells: [HIDDEN, ...cellsOf(300, 300)] },
    ],
    ["nothing selected", { selectedId: null }],
    [
      "a block inside a Column selected",
      { selectedId: byTag(halves, "Text").id },
    ],
    [
      "a Column with a fixed width",
      { tree: fixed, selectedId: byTag(fixed, "Row").id },
    ],
    ["something else having the block", { hidden: true }],
  ])("has no grip with %s", (_name, props) => {
    mount(props);
    expect(edges()).toEqual([]);
  });

  it("keeps the grip of an empty column, which has no width but its row's height", () => {
    const tree = canvasTree(
      template(`<Row><Column></Column>${column("", "b")}</Row>`)
    );
    mount({ tree, selectedId: byTag(tree, "Row").id, cells: cellsOf(0, 600) });
    expect(edges()).toEqual([0]);
  });

  it.each([
    [15, []],
    [16, [0]],
  ])("has a grip on cells %ipx tall: %o", (height, shown) => {
    mount({ cells: HALF_CELLS.map((c) => ({ ...c, height })) });
    expect(edges()).toEqual(shown);
  });

  it("has no grip on an edge outside the frame's box", () => {
    const tree = canvasTree(template(THIRDS));
    const selectedId = byTag(tree, "Row").id;
    const view = mount({ tree, selectedId, cells: cellsOf(400, 400, 400) });
    expect(edges()).toEqual([0]);
    view.show({
      tree,
      selectedId,
      cells: cellsOf(200, 200, 200).map((c) => ({ ...c, x: c.x - 300 })),
    });
    expect(edges()).toEqual([1]);
    view.show({
      tree,
      selectedId,
      cells: cellsOf(200, 200, 200).map((c) => ({ ...c, y: 480 })),
    });
    expect(edges()).toEqual([]);
  });

  it("takes the pointer only 300ms after the grips appear, and again after they move", () => {
    vi.useFakeTimers();
    const view = mount();
    expect(takesPointer(grip())).toBe(false);
    act(() => vi.advanceTimersByTime(299));
    expect(takesPointer(grip())).toBe(false);
    act(() => vi.advanceTimersByTime(1));
    expect(takesPointer(grip())).toBe(true);
    view.show({ cells: cellsOf(200, 400) });
    expect(takesPointer(grip())).toBe(false);
    act(() => vi.advanceTimersByTime(300));
    expect(takesPointer(grip())).toBe(true);
  });

  it("shows a thin line on the edge while its grip is hovered", () => {
    const view = mount();
    expect(line()).toBeNull();
    fireEvent.pointerEnter(grip());
    expect(line()).toEqual([299, 100, 2, 60]);
    fireEvent.pointerLeave(grip());
    expect(line()).toBeNull();
    // Gone with the grips, and not back with them.
    fireEvent.pointerEnter(grip());
    view.show({ hidden: true });
    view.show();
    expect(line()).toBeNull();
    expect(value()).toBeNull();
  });

  it("shows the line and both widths while dragging, then writes them once", () => {
    const view = mount();
    const el = grip();
    press(el);
    move(el, 372);
    expect(line()).toEqual([371, 100, 2, 60]);
    expect(value()).toBe("62% / 38%");
    // The grip keeps its element through the re-renders: it holds capture.
    expect(grip()).toBe(el);
    expect(view.edit).not.toHaveBeenCalled();
    release(el, 372);
    expect(view.edit).toHaveBeenCalledTimes(1);
    expect(view.sent()).toEqual(wrote([62, 38]));
    expect(value()).toBeNull();
    // The browser lets go of the capture after the release.
    fireEvent.lostPointerCapture(el, { pointerId: 1 });
    expect(view.edit).toHaveBeenCalledTimes(1);
  });

  it("keeps a selected Column selected", () => {
    const view = mount({ selectedId: second });
    drag(-60);
    expect(view.sent()).toEqual(wrote([40, 60], second));
  });

  it("stops the line and the numbers 5% from either end", () => {
    const view = mount();
    const el = grip();
    press(el);
    move(el, -900);
    expect(line()).toEqual([29, 100, 2, 60]);
    expect(value()).toBe("5% / 95%");
    release(el, -900);
    expect(view.sent()).toEqual(wrote([5, 95]));
  });

  it("keeps the number inside the frame, and it takes no pointer", () => {
    mount();
    press(grip());
    const label = document.querySelector(
      '[data-slot="column-value"]'
    ) as HTMLElement;
    for (const held of [
      "left-[max(0px,min(var(--x),calc(100%-6rem)))]",
      "top-[max(0px,min(var(--y),calc(100%-1.5rem)))]",
    ]) {
      expect(label.classList.contains(held)).toBe(true);
    }
    expect(label.closest(".pointer-events-auto")).toBeNull();
    expect(label.style.getPropertyValue("--x")).toBe("312px");
  });

  it.each([
    ["no travel", 0],
    ["travel under 3px", 2],
  ])("writes nothing after %s", (_name, dx) => {
    const view = mount();
    drag(dx);
    expect(view.edit).not.toHaveBeenCalled();
  });

  it("writes nothing when the widths come out as they were", () => {
    // 3px of 3000px is a tenth of a percent.
    const view = mount({
      cells: cellsOf(1500, 1500),
      box: { width: 3000, height: 480 },
    });
    drag(3);
    expect(view.edit).not.toHaveBeenCalled();
  });

  it("starts from the declared thirds, so the undragged Column keeps its number", () => {
    const tree = canvasTree(template(THIRDS));
    const view = mount({
      tree,
      selectedId: byTag(tree, "Row").id,
      cells: cellsOf(195, 194, 195),
    });
    drag(58);
    const { edit } = view.sent() as { edit: { ops: { widths: number[] }[] } };
    expect(edit.ops[0]?.widths).toEqual([43, 24, 33]);
  });

  it("reads the cells once, at the press", () => {
    const view = mount();
    const el = grip();
    press(el);
    move(el, 360);
    expect(value()).toBe("60% / 40%");
    // A late image moves the cells under the drag.
    view.show({ cells: cellsOf(200, 400) });
    move(el, 360);
    expect(value()).toBe("60% / 40%");
    release(el, 360);
    expect(view.sent()).toEqual(wrote([60, 40]));
  });

  it.each([
    ["another width", `style={{ width: "40%" }}`],
    ["a width gone", ""],
  ])("drops the write when the queue finds %s", (_name, attrs) => {
    const view = mount();
    drag(60);
    const [build] = vi.mocked(view.edit).mock.calls[0] as unknown as [
      (ctx: object) => unknown,
    ];
    const tree = canvasTree(
      template(`<Row>${column(attrs, "a")}${column(half, "b")}</Row>`)
    );
    expect(build({ targetId: byTag(tree, "Row").id, tree })).toBeNull();
  });

  type Mounted = ReturnType<typeof mount>;
  it.each<[string, (view: Mounted, el: HTMLElement) => void]>([
    ["Escape", () => fireEvent.keyDown(document.body, { key: "Escape" })],
    ["pointercancel", (_v, el) => fireEvent.pointerCancel(el, at(360))],
    [
      "capture lost before the release",
      (_v, el) => fireEvent.lostPointerCapture(el, { pointerId: 1 }),
    ],
    [
      "a move with the primary button up",
      (_v, el) => fireEvent.pointerMove(el, { ...at(360), buttons: 0 }),
    ],
    [
      "the window losing focus",
      () => act(() => void window.dispatchEvent(new Event("blur"))),
    ],
    ["something else taking the block", (v) => v.show({ hidden: true })],
    ["a render that lands", (v) => v.show({ cells: null })],
    ["another block selected", (v) => v.show({ selectedId: second })],
    ["the Row no longer having the edge", (v) => v.show({ tree: fixed })],
  ])("ends without a write on %s", (_name, cancel) => {
    const view = mount();
    const el = grip();
    press(el);
    move(el, 360);
    cancel(view, el);
    expect(value()).toBeNull();
    move(el, 370);
    release(el, 370);
    // And the drag doesn't come back with the grips.
    view.show();
    expect(value()).toBeNull();
    release(grip(), 370);
    expect(view.edit).not.toHaveBeenCalled();
  });

  it.each([
    ["a secondary button", { button: 2 }],
    ["Control, which opens the context menu on a Mac", { ctrlKey: true }],
  ])("starts no drag on a press with %s", (_name, how) => {
    const view = mount();
    const el = grip();
    fireEvent.pointerDown(el, { ...at(300), ...how });
    move(el, 360);
    release(el, 360);
    expect(capture).not.toHaveBeenCalled();
    expect(value()).toBeNull();
    expect(view.edit).not.toHaveBeenCalled();
  });

  it("takes capture at the press, leaves its default alone, and selects no page text", () => {
    mount();
    expect(press(grip())).toBe(true);
    expect(capture).toHaveBeenCalledWith(1);
    for (const type of ["selectstart", "dragstart"]) {
      expect(
        fireEvent(
          document.body,
          new Event(type, { bubbles: true, cancelable: true })
        )
      ).toBe(false);
    }
  });

  it("says when a drag starts and ends, and when its grips go with it", () => {
    const view = mount();
    drag(60);
    expect(vi.mocked(view.onDragging).mock.calls).toEqual([[true], [false]]);
    press(grip());
    view.unmount();
    expect(vi.mocked(view.onDragging).mock.calls.at(-1)).toEqual([false]);
    expect(vi.mocked(view.onDragging)).toHaveBeenCalledTimes(4);
  });

  it("gives focus back to the frame it took it from", () => {
    vi.useFakeTimers();
    const view = mount();
    const frame = document.body.appendChild(document.createElement("iframe"));
    frame.focus();
    const el = grip();
    press(el);
    expect(document.activeElement).toBe(document.body);
    release(el, 360);
    act(() => vi.runAllTimers());
    expect(view.focusFrame).toHaveBeenCalledTimes(1);
  });
});

describe("the column grips in the Visual view", () => {
  const RECT = { x: 0, y: 100, width: 600, height: 60 };
  const flush = () =>
    act(() => new Promise<void>((resolve) => setTimeout(resolve)));
  const frame = () => screen.getByTitle("Template canvas") as HTMLIFrameElement;
  const srcdoc = () => frame().getAttribute("srcdoc") ?? "";
  const outlineRow = (name: string) =>
    within(screen.getByRole("tree", { name: "Outline" })).getAllByRole(
      "treeitem",
      { name }
    )[0] as HTMLElement;
  const paddingGrips = () => [
    ...document.querySelectorAll<HTMLElement>('[data-slot="padding-grip"]'),
  ];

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

  async function mount(ms: ModuleSet = template(HALVES)) {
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
    /** The frame's report of the Row and the cells it measured. */
    const reportCells = (cells: BlockRect[]) =>
      frameSays({
        type: "wraps-canvas:geometry",
        id: id("Row"),
        rect: RECT,
        pad: { rect: RECT, top: 0, right: 0, bottom: 0, left: 0 },
        cells,
      });
    /** The same, for two cells as wide as they are now. */
    const report = (left = 300) => reportCells(cellsOf(left, 600 - left));
    fireEvent.click(outlineRow("Row"));
    await flush();
    report();
    return {
      ...api,
      id,
      report,
      reportCells,
      /** The next render to arrive, loaded. */
      async rendered(before: string) {
        await waitFor(() => expect(srcdoc()).not.toBe(before));
        loadFrame();
        await flush();
      },
    };
  }

  it("draws the padding grips over the column grips", async () => {
    await mount();
    expect(edges()).toEqual([0]);
    expect(paddingGrips()).toHaveLength(4);
    expect(
      grip().compareDocumentPosition(paddingGrips()[0] as Node) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("a Stack on phones press that lands late leaves the block picked since", async () => {
    const view = await mount();
    const send = view.hold();
    fireEvent.click(screen.getByRole("switch", { name: "Stack on phones" }));
    await flush();
    fireEvent.click(outlineRow("Text a"));
    await flush();
    await send();
    await waitFor(() => expect(view.source()).toContain("max-[480px]:block"));
    await flush();
    expect(outlineRow("Text a").getAttribute("aria-selected")).toBe("true");
    expect(outlineRow("Row").getAttribute("aria-selected")).toBe("false");
  });

  it("one drag is one write and one Undo, and the grips wait for the new render", async () => {
    const view = await mount();
    const original = view.source();
    const send = view.hold();
    const before = srcdoc();
    drag(60);
    await waitFor(() => expect(view.sent()).toHaveLength(1));
    expect(view.sent()[0]).toMatchObject({
      op: "setColumns",
      widths: [60, 40],
    });
    // Nothing to press again while the edit is out, whatever the frame says.
    expect(edges()).toEqual([]);
    view.report();
    expect(edges()).toEqual([]);
    await send();
    expect(edges()).toEqual([]);
    await view.rendered(before);
    expect(edges()).toEqual([]);
    view.report(360);
    expect(edges()).toEqual([0]);
    // The Row is still the selected block, and its fields read the new widths.
    expect(
      screen.getByLabelText<HTMLInputElement>("Column 1 width").value
    ).toBe("60%");
    // A second drag starts from the new widths.
    drag(30);
    await waitFor(() => expect(view.sent()).toHaveLength(2));
    expect(view.sent()[1]).toMatchObject({ widths: [65, 35] });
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

  it("hides the padding grips during a column drag, and brings them back", async () => {
    await mount();
    const el = grip();
    press(el);
    expect(paddingGrips()).toEqual([]);
    move(el, 360);
    expect(value()).toBe("60% / 40%");
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(paddingGrips()).toHaveLength(4);
    expect(edges()).toEqual([0]);
  });

  it("hides the column grips during a padding drag, and brings them back", async () => {
    await mount();
    const el = paddingGrips()[0] as HTMLElement;
    press(el);
    expect(edges()).toEqual([]);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(edges()).toEqual([0]);
    expect(paddingGrips()).toHaveLength(4);
  });

  it("is away while the insert menu is open, and while a text edit is wanted", async () => {
    const view = await mount();
    frameSays({ type: "wraps-canvas:edit-request", id: view.id("Row") });
    expect(edges()).toEqual([]);
    // The read's answer doesn't parse, so the session ends.
    await flush();
    await flush();
    view.report();
    expect(edges()).toEqual([0]);
    act(() => frame().focus());
    frameSays({ type: "wraps-canvas:slash", id: view.id("Row"), rect: RECT });
    await flush();
    expect(screen.getByRole("dialog", { name: "Insert block" })).toBeTruthy();
    expect(edges()).toEqual([]);
  });

  it.each([0, 1, 2])(
    "has no grip while the cell at %i of three is hidden",
    async (hidden) => {
      const view = await mount(template(THIRDS));
      view.reportCells(cellsOf(200, 200, 200));
      expect(edges()).toEqual([0, 1]);
      const shown = cellsOf(300, 300);
      shown.splice(hidden, 0, HIDDEN);
      view.reportCells(shown);
      expect(edges()).toEqual([]);
    }
  );

  it("sends no edit for anything the frame reports", async () => {
    const view = await mount();
    for (const left of [200, 0, 450, 300]) {
      view.report(left);
      await flush();
    }
    view.reportCells([HIDDEN, ...cellsOf(600)]);
    await flush();
    expect(view.sent()).toEqual([]);
  });

  it("keeps the widths of the press when the frame reports other cells mid-drag", async () => {
    const view = await mount();
    const el = grip();
    press(el);
    move(el, 360);
    view.report(200);
    expect(grip()).toBe(el);
    move(el, 360);
    expect(value()).toBe("60% / 40%");
    expect(view.sent()).toEqual([]);
    release(el, 360);
    await waitFor(() => expect(view.sent()).toHaveLength(1));
    expect(view.sent()[0]).toMatchObject({ widths: [60, 40] });
  });

  // Rightwards, so that the left side's padding grows.
  it.each<[string, () => HTMLElement]>([
    ["column", () => grip()],
    [
      "padding",
      () =>
        paddingGrips().find((g) => g.dataset.side === "left") as HTMLElement,
    ],
  ])(
    "ends a %s drag without a write when the preview width changes",
    async (kind, pick) => {
      const view = await mount();
      const el = pick();
      press(el);
      move(el, 360);
      const shown = () => document.querySelector(`[data-slot="${kind}-value"]`);
      expect(shown()).not.toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Mobile" }));
      expect(shown()).toBeNull();
      release(el, 360);
      await flush();
      expect(view.sent()).toEqual([]);
      // Both kinds are back.
      expect(edges()).toEqual([0]);
      expect(paddingGrips()).toHaveLength(4);
    }
  );

  it("draws the toolbar over both kinds of grip", async () => {
    await mount();
    const toolbar = screen.getByRole("toolbar", { name: "Block actions" })
      .parentElement as HTMLElement;
    expect(toolbar.classList.contains("z-10")).toBe(true);
    for (const kind of ["column", "padding"]) {
      const layer = document.querySelector(
        `[data-slot="${kind}-handles"]`
      ) as HTMLElement;
      expect(layer.classList.contains("z-5")).toBe(true);
      expect(
        layer.compareDocumentPosition(toolbar) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
    }
  });

  it("sends nothing once another edit goes out mid-drag", async () => {
    const view = await mount();
    const before = srcdoc();
    // An edit on its way from elsewhere: the drag is over when it starts.
    const el = grip();
    press(el);
    move(el, 360);
    const field = screen.getByLabelText("Column 1 width");
    fireEvent.focus(field);
    fireEvent.change(field, { target: { value: "30%" } });
    fireEvent.blur(field);
    await view.rendered(before);
    expect(value()).toBeNull();
    move(el, 370);
    release(el, 370);
    expect(view.sent()).toEqual([
      expect.objectContaining({ op: "setColumns", widths: [30, 70] }),
    ]);
  });
});
