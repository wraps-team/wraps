/**
 * @vitest-environment jsdom
 */

// The selection toolbar in the real Visual view: the real editor hook, outline,
// inspector and engine, with the API and the frame as stand-ins.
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CanvasTree, pathOf } from "../canvas-api";
import { CanvasView } from "../canvas-view";
import { RENDER_DEBOUNCE_MS } from "../use-canvas-editor";
import { engineApi } from "./engine-api";
import { byTag, canvasTree, template } from "./engine-tree";

/** `performance.now`, which only `later` moves: the press guard reads it. */
let clock = 1000;

beforeEach(() => {
  vi.spyOn(performance, "now").mockImplementation(() => clock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const later = (ms = 1000) => {
  clock += ms;
};

const BLOCKS = `<Text>one</Text>
<Text>two</Text>
<Text>three</Text>`;
const RECT = { x: 10, y: 100, width: 200, height: 20 };
const NAMES = [
  "Align left",
  "Align center",
  "Align right",
  "Move up",
  "Move down",
  "Duplicate",
  "Delete",
];

const flush = () =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve)));
/** Long enough for a deferred focus to have happened, or not. */
const settle = async () => {
  await flush();
  await flush();
};

const frame = () => screen.getByTitle("Template canvas") as HTMLIFrameElement;
const outline = () => screen.getByRole("tree", { name: "Outline" });
const row = (name: string) =>
  within(outline()).getAllByRole("treeitem", { name })[0] as HTMLElement;
const selected = () =>
  within(outline()).queryByRole("treeitem", { selected: true })?.textContent ??
  null;
const toolbar = () => screen.queryByRole("toolbar", { name: "Block actions" });
const button = (name: string) =>
  within(toolbar() as HTMLElement).getByRole("button", { name });
/** The toolbar buttons that are off. */
const off = () =>
  NAMES.filter((name) => button(name).getAttribute("aria-disabled") === "true");
const focused = () => document.activeElement as HTMLElement;
const focusedName = () =>
  focused().getAttribute("aria-label") ?? focused().getAttribute("title");

/** A message from the frame's current document. */
function frameSays(data: Record<string, unknown>) {
  const nonce = /var NONCE = "([^"]+)"/.exec(
    frame().getAttribute("srcdoc") ?? ""
  )?.[1];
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

  const tree = (): CanvasTree => canvasTree(api.ms());
  const id = (tag: string, nth = 0) => byTag(tree(), tag, nth).id;
  /** The frame's geometry for a block. */
  const report = (blockId: string | null, rect = RECT) =>
    frameSays({
      type: "wraps-canvas:geometry",
      id: blockId,
      rect: blockId === null ? null : rect,
      pad: null,
      cells: null,
    });
  /** Selects the outline row and has the frame place it: the toolbar is up. */
  const select = async (name: string, blockId: string) => {
    fireEvent.click(row(name));
    await flush();
    report(blockId);
    later();
  };
  const srcdoc = () => frame().getAttribute("srcdoc");
  return {
    ...api,
    tree,
    id,
    report,
    select,
    loadFrame,
    srcdoc,
    /** The id at this path as the template is now. */
    at: (path: string) =>
      tree().nodes.find((n) => pathOf(n.id) === path)?.id as string,
    /** Presses it, then waits for the edit to land and its render to load. */
    async landing(press: () => Promise<unknown> | unknown) {
      const before = srcdoc();
      await press();
      await waitFor(() => expect(srcdoc()).not.toBe(before));
      loadFrame();
      await settle();
    },
  };
}

/** The Container's blocks are at `0.0.1.0.n` in these Tailwind templates. */
const block = (n: number) => `0.0.1.0.${n}`;

/**
 * A press with a mouse, away from the top left corner: jsdom lays everything out
 * there, and the panels' resize handles would take the press.
 */
const click = (name: string) =>
  userEvent.setup().pointer({
    keys: "[MouseLeft]",
    target: button(name),
    coords: { clientX: 500, clientY: 500 },
  });

/** Focuses the toolbar button and presses it with a key. */
async function enter(name: string) {
  act(() => button(name).focus());
  await userEvent.setup().keyboard("{Enter}");
}

describe("when the toolbar shows", () => {
  it("is up over the selected block once the frame has placed it, its actions named", async () => {
    const view = await mount();
    expect(toolbar()).toBeNull();
    fireEvent.click(row("Text one"));
    await flush();
    expect(toolbar()).toBeNull();
    view.report(view.id("Text"));
    expect(
      within(toolbar() as HTMLElement)
        .getAllByRole("button")
        .map((b) => [b.getAttribute("aria-label"), b.title])
    ).toEqual(NAMES.map((name) => [name, name]));
    // Before the frame, so Tab reaches it from the bar above the canvas.
    expect(toolbar()?.compareDocumentPosition(frame())).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
    view.report(null);
    expect(toolbar()).toBeNull();
  });

  it.each(["Html", "Tailwind", "Body"])(
    "is not offered for %s",
    async (tag) => {
      const view = await mount();
      await view.select(tag, view.id(tag));
      expect(selected()).toBe(tag);
      expect(toolbar()).toBeNull();
    }
  );

  it("is not offered for a code block", async () => {
    const view = await mount(
      template("<Text>one</Text>\n{x ? <Text>two</Text> : null}")
    );
    const code = view.tree().nodes.find((n) => n.kind === "code")?.id as string;
    const name = within(outline()).getAllByRole("treeitem").at(-1)
      ?.textContent as string;
    expect(name).toMatch(/^Code/);
    await view.select(name, code);
    expect(toolbar()).toBeNull();
  });

  it("is offered for a Container", async () => {
    const view = await mount();
    await view.select("Container", view.id("Container"));
    expect(toolbar()).toBeTruthy();
  });

  it("is away while a text edit is wanted", async () => {
    const view = await mount();
    const one = view.id("Text");
    await view.select("Text one", one);
    frameSays({ type: "wraps-canvas:edit-request", id: one });
    expect(toolbar()).toBeNull();
    // The read's answer doesn't parse, so the session ends.
    await settle();
    expect(toolbar()).toBeTruthy();
  });

  it("is away while the insert menu is open", async () => {
    const view = await mount();
    const one = view.id("Text");
    await view.select("Text one", one);
    act(() => button("Move up").focus());
    fireEvent.keyDown(focused(), { key: "/" });
    frameSays({ type: "wraps-canvas:slash", id: one, rect: RECT });
    await settle();
    expect(screen.getByRole("dialog", { name: "Insert block" })).toBeTruthy();
    expect(toolbar()).toBeNull();
  });

  it("stays, off, while a structural edit is applying", async () => {
    const view = await mount();
    await view.select("Text two", view.id("Text", 1));
    const release = view.hold();
    await click("Move down");
    expect(off()).toEqual(NAMES);
    later();
    await click("Delete");
    await click("Align center");
    expect(view.sent()).toHaveLength(1);
    await release();
  });

  it("stays up after an align until the new render, then waits for its report", async () => {
    const view = await mount();
    await view.select("Text one", view.id("Text"));
    const before = view.srcdoc();
    const releaseRender = view.holdRenders();
    await click("Align center");
    await waitFor(() => expect(view.renders()).toBe(2));
    // The old document doesn't know the block's new id.
    view.report(null);
    expect(toolbar()).toBeTruthy();
    releaseRender();
    await waitFor(() => expect(view.srcdoc()).not.toBe(before));
    expect(toolbar()).toBeNull();
    view.loadFrame();
    view.report(view.id("Text"));
    expect(button("Align center").getAttribute("aria-pressed")).toBe("true");
  });

  it("is not put over a look-alike after a move, until the new render reports", async () => {
    // Neither `src` is a literal, so both images have the same hash.
    const view = await mount(template("<Img src={x} />\n<Img src={s} />"));
    const images = () => [view.id("Img", 0), view.id("Img", 1)];
    const ids = images();
    await view.select("Img", ids[0] as string);
    const releaseRender = view.holdRenders();
    await click("Move down");
    await waitFor(() => expect(view.renders()).toBe(2));
    expect(images()).toEqual(ids);
    expect(toolbar()).toBeNull();
    // The old document still has that id: on the other image.
    view.report(ids[1] as string);
    view.report(ids[0] as string);
    expect(toolbar()).toBeNull();
    const before = view.srcdoc();
    releaseRender();
    await waitFor(() => expect(view.srcdoc()).not.toBe(before));
    view.loadFrame();
    expect(toolbar()).toBeNull();
    view.report(ids[1] as string);
    expect(off()).toContain("Move down");
  });

  const inInspector = (name: string) =>
    fireEvent.click(screen.getByRole("button", { name }));

  /**
   * Holds the render an edit asks for next, however slow the machine: sending
   * it would discard the one already out. The result sends it.
   */
  function holdNextRender() {
    const real = globalThis.setTimeout.bind(globalThis);
    let due: (() => void) | undefined;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      ms?: number
    ) => {
      if (ms === RENDER_DEBOUNCE_MS) {
        due = run;
        return 0;
      }
      return real(run, ms);
    }) as typeof setTimeout);
    return () => {
      spy.mockRestore();
      expect(due).toBeDefined();
      act(() => due?.());
    };
  }

  it.each([
    { when: "moves again", again: () => inInspector("Move down"), place: 2 },
    { when: "is undone", again: () => inInspector("Undo"), place: 1 },
    {
      when: "moves again, its reply unread",
      again: (api: ReturnType<typeof engineApi>) => {
        api.garbleNextOp();
        inInspector("Move down");
      },
      place: 1,
    },
  ])(
    "does not take a render that was out when a look-alike $when",
    async ({ again, place }) => {
      const view = await mount(
        template("<Img src={a} />\n<Img src={b} />\n<Img src={c} />")
      );
      const ids = [0, 1, 2].map((n) => view.id("Img", n));
      await view.select("Img", ids[0] as string);
      const releaseRender = view.holdRenders();
      await click("Move down");
      await waitFor(() => expect(view.renders()).toBe(2));
      const was = view.source();
      const sendNext = holdNextRender();
      again(view);
      await waitFor(() => expect(view.source()).not.toBe(was));
      // The editor is done with the change once the inspector's buttons are on.
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "Move up" }).closest("fieldset")
            ?.disabled
        ).toBe(false)
      );
      const before = view.srcdoc();
      releaseRender();
      await waitFor(() => expect(view.srcdoc()).not.toBe(before));
      view.loadFrame();
      // The document that loaded shows the blocks as they were a change ago.
      view.report(ids[place] as string);
      expect(toolbar()).toBeNull();
      const old = view.srcdoc();
      sendNext();
      await waitFor(() => expect(view.srcdoc()).not.toBe(old));
      view.loadFrame();
      view.report(ids[place] as string);
      expect(toolbar()).toBeTruthy();
    }
  );
});

describe("what the toolbar does", () => {
  it.each([
    ["Align left", "left"],
    ["Align center", "center"],
    ["Align right", "right"],
  ])("%s writes the block's text alignment", async (name, value) => {
    const view = await mount();
    const one = view.id("Text");
    await view.select("Text one", one);
    await view.landing(() => click(name));
    expect(view.sent()).toEqual([
      { op: "setStyle", id: one, key: "textAlign", value },
    ]);
  });

  it("sends nothing for the alignment that is already pressed", async () => {
    const view = await mount(
      template('<Text style={{ textAlign: "center" }}>one</Text>')
    );
    await view.select("Text one", view.id("Text"));
    expect(button("Align center").getAttribute("aria-pressed")).toBe("true");
    expect(button("Align left").getAttribute("aria-pressed")).toBe("false");
    await click("Align center");
    await settle();
    expect(view.sent()).toEqual([]);
  });

  it.each([
    ["Move up", 0, block(0)],
    ["Move down", 2, block(2)],
  ])(
    "%s moves the block one place, and it stays selected",
    async (name, index, to) => {
      const view = await mount();
      const two = view.id("Text", 1);
      await view.select("Text two", two);
      await view.landing(() => click(name));
      expect(view.sent()).toEqual([
        expect.objectContaining({ op: "move", id: two, index }),
      ]);
      expect(selected()).toBe("Text two");
      view.report(view.at(to));
      expect(toolbar()).toBeTruthy();
    }
  );

  it("Duplicate inserts a copy after the block, and selects the copy", async () => {
    const view = await mount();
    const two = view.id("Text", 1);
    await view.select("Text two", two);
    await view.landing(() => click("Duplicate"));
    expect(view.sent()).toEqual([
      expect.objectContaining({
        op: "insert",
        index: 2,
        node: { cloneOf: two },
      }),
    ]);
    const rows = within(outline()).getAllByRole("treeitem");
    expect(rows.map((r) => r.textContent).slice(4)).toEqual([
      "Text one",
      "Text two",
      "Text two",
      "Text three",
    ]);
    expect(rows[6]?.getAttribute("aria-selected")).toBe("true");
  });

  it("Delete removes the block and clears the selection", async () => {
    const view = await mount();
    const two = view.id("Text", 1);
    await view.select("Text two", two);
    await view.landing(() => click("Delete"));
    expect(view.sent()).toEqual([{ op: "remove", id: two }]);
    expect(selected()).toBeNull();
    expect(toolbar()).toBeNull();
  });

  it.each([
    ["the first block", "Text one", 0, ["Move up"]],
    ["the last block", "Text three", 2, ["Move down"]],
    ["a block in between", "Text two", 1, []],
  ])("is off at the ends: %s", async (_case, name, nth, expected) => {
    const view = await mount();
    await view.select(name, view.id("Text", nth));
    expect(off()).toEqual(expected);
    for (const item of expected) {
      await click(item);
    }
    expect(view.sent()).toEqual([]);
  });

  it("does not offer a copy of a Column", async () => {
    const view = await mount(
      template(
        "<Row>\n<Column><Text>a</Text></Column>\n<Column><Text>b</Text></Column>\n</Row>"
      )
    );
    await view.select("Column", view.id("Column"));
    expect(off()).toEqual(["Move up", "Duplicate"]);
    await click("Duplicate");
    expect(view.sent()).toEqual([]);
  });

  it("can't align a library component, and says why", async () => {
    const view = await mount(
      template(
        "<Card />\n<Text>two</Text>",
        true,
        "function Card() {\n  return <Text>card</Text>;\n}\n"
      )
    );
    const card = view.tree().nodes.find((n) => n.kind === "libraryComponent");
    await view.select("Card", card?.id as string);
    const why = "Styles of this component live in its own file";
    expect(off()).toEqual([
      "Align left",
      "Align center",
      "Align right",
      "Move up",
    ]);
    const group = within(toolbar() as HTMLElement).getByRole("group", {
      name: "Align",
    });
    expect(group.getAttribute("aria-description")).toBe(why);
    expect(button("Align left").title).toBe(`Align left. ${why}`);
    await click("Align center");
    expect(view.sent()).toEqual([]);
  });

  it("says that a Button's alignment moves its neighbours", async () => {
    const view = await mount(
      template('<Button href="https://a.dev">go</Button>')
    );
    await view.select("Button go", view.id("Button"));
    const why = "Aligns everything in this container.";
    const group = within(toolbar() as HTMLElement).getByRole("group", {
      name: "Align",
    });
    expect(group.getAttribute("aria-description")).toBe(why);
    expect(NAMES.slice(0, 3).map((name) => button(name).title)).toEqual(
      NAMES.slice(0, 3).map((name) => `${name}. ${why}`)
    );
  });
});

describe("the toolbar by keyboard", () => {
  it("is one tab stop, moved by Left, Right, Home and End", async () => {
    const view = await mount();
    await view.select("Text one", view.id("Text"));
    const tabbable = () => NAMES.filter((name) => button(name).tabIndex === 0);
    expect(tabbable()).toEqual(["Align left"]);
    act(() => button("Align left").focus());
    const user = userEvent.setup();
    const steps: (string | null)[] = [];
    for (const key of [
      "ArrowRight",
      "ArrowRight",
      "ArrowRight",
      "ArrowLeft",
      "End",
      "ArrowRight",
      "ArrowLeft",
      "Home",
    ]) {
      await user.keyboard(`{${key}}`);
      steps.push(focusedName());
      expect(tabbable()).toEqual([focusedName()]);
    }
    expect(steps).toEqual([
      "Align center",
      "Align right",
      // Off, and still reached.
      "Move up",
      "Align right",
      "Delete",
      "Align left",
      "Delete",
      "Align left",
    ]);
  });

  it("gives Escape the canvas", async () => {
    const view = await mount();
    await view.select("Text one", view.id("Text"));
    act(() => button("Delete").focus());
    fireEvent.keyDown(focused(), { key: "Escape" });
    // Not while the key is being handled.
    expect(focused()).toBe(button("Delete"));
    await settle();
    expect(focused()).toBe(frame());
    expect(view.sent()).toEqual([]);
  });
});

describe("the pointer guard", () => {
  it("ignores a press for 300 ms after the toolbar appears or moves, never a key", async () => {
    const view = await mount();
    const two = view.id("Text", 1);
    fireEvent.click(row("Text two"));
    await flush();
    view.report(two);
    await click("Delete");
    expect(view.sent()).toEqual([]);
    later(301);
    // The frame slides the toolbar under the pointer.
    view.report(two, { ...RECT, y: 140 });
    await click("Delete");
    later(200);
    await click("Delete");
    expect(view.sent()).toEqual([]);
    view.report(two, { ...RECT, x: 60, y: 140 });
    await enter("Delete");
    await waitFor(() => expect(view.sent()).toHaveLength(1));
  });

  it("takes a press once the toolbar has sat still", async () => {
    const view = await mount();
    const two = view.id("Text", 1);
    await view.select("Text two", two);
    // The same place again is no move.
    view.report(two);
    await click("Delete");
    await waitFor(() => expect(view.sent()).toHaveLength(1));
  });
});

describe("the toolbar's focus", () => {
  it("returns to the same item after an align", async () => {
    const view = await mount();
    await view.select("Text one", view.id("Text"));
    await view.landing(() => enter("Align center"));
    expect(toolbar()).toBeNull();
    view.report(view.id("Text"));
    await settle();
    expect(focusedName()).toBe("Align center");
    expect(toolbar()?.contains(focused())).toBe(true);
  });

  it("returns to Move down after a move that reaches the end, though it is off", async () => {
    const view = await mount();
    await view.select("Text two", view.id("Text", 1));
    await view.landing(() => enter("Move down"));
    view.report(view.at(block(2)));
    await settle();
    expect(focusedName()).toBe("Move down");
    expect(off()).toContain("Move down");
  });

  it("returns to Duplicate, over the copy", async () => {
    const view = await mount();
    await view.select("Text two", view.id("Text", 1));
    await view.landing(() => enter("Duplicate"));
    view.report(view.at(block(2)));
    await settle();
    expect(focusedName()).toBe("Duplicate");
  });

  it("goes to the canvas after a delete that landed", async () => {
    const view = await mount();
    await view.select("Text two", view.id("Text", 1));
    await view.landing(() => enter("Delete"));
    expect(focused()).toBe(frame());
  });

  it("goes to the canvas when an undo clears the selection", async () => {
    const view = await mount();
    await view.select("Text one", view.id("Text"));
    await view.landing(() => enter("Align center"));
    view.report(view.id("Text"));
    await settle();
    await view.landing(() =>
      fireEvent.keyDown(focused(), { key: "z", metaKey: true })
    );
    expect(view.undos()).toBe(1);
    expect(selected()).toBeNull();
    expect(focused()).toBe(frame());
  });

  /** What the focus that came back asked of the browser. */
  async function comingBack(view: Awaited<ReturnType<typeof mount>>) {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    view.report(view.id("Text"));
    await settle();
    expect(toolbar()?.contains(focused())).toBe(true);
    return focus.mock.calls;
  }
  const scrollPane = (top: number) => {
    const pane = document.querySelector(
      '[data-slot="canvas-pane"]'
    ) as HTMLElement;
    pane.scrollTop = top;
    expect(pane.scrollTop).toBe(top);
  };

  it.each([
    { pane: "has not moved", top: 0, preventScroll: false },
    { pane: "was scrolled away", top: 500, preventScroll: true },
  ])(
    "scrolls to the item unless the canvas $pane",
    async ({ top, preventScroll }) => {
      const view = await mount();
      await view.select("Text one", view.id("Text"));
      await view.landing(() => enter("Align center"));
      scrollPane(top);
      expect(await comingBack(view)).toEqual([[{ preventScroll }]]);
    }
  );

  it("counts a pointer press as the person's last place", async () => {
    const view = await mount();
    await view.select("Text one", view.id("Text"));
    await view.landing(() => click("Align center"));
    scrollPane(500);
    expect(await comingBack(view)).toEqual([[{ preventScroll: true }]]);
  });

  it("scrolls to the item when nobody has pressed anything in the toolbar", async () => {
    const view = await mount();
    await view.select("Text one", view.id("Text"));
    act(() => button("Align left").focus());
    view.report(null);
    scrollPane(500);
    expect(await comingBack(view)).toEqual([[{ preventScroll: false }]]);
  });

  it("counts a key in the insert menu as the person's last place", async () => {
    const view = await mount();
    const one = view.id("Text");
    await view.select("Text one", one);
    act(() => button("Move up").focus());
    fireEvent.keyDown(focused(), { key: "/" });
    frameSays({ type: "wraps-canvas:slash", id: one, rect: RECT });
    await settle();
    // As the menu does to make room for itself.
    scrollPane(300);
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    await userEvent.setup().keyboard("{Escape}");
    view.report(one);
    await settle();
    expect(focusedName()).toBe("Move up");
    expect(focus.mock.calls.at(-1)).toEqual([{ preventScroll: false }]);
  });

  it("goes to the canvas without scrolling to it", async () => {
    const view = await mount();
    await view.select("Text two", view.id("Text", 1));
    const focus = vi.spyOn(HTMLIFrameElement.prototype, "focus");
    await view.landing(() => enter("Delete"));
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
  });

  it.each([
    { after: "an align", press: "Align center", stays: true },
    { after: "a move", press: "Move down", stays: false },
  ])(
    "with a render that keeps failing after $after, is up: $stays",
    async ({ press, stays }) => {
      const view = await mount();
      await view.select("Text one", view.id("Text"));
      view.failRenders();
      await click(press);
      await screen.findByText("The preview couldn't render");
      expect(toolbar() !== null).toBe(stays);
      // The old document reports again, with whatever ids it has.
      view.report(view.id("Text", stays ? 0 : 1));
      expect(toolbar() !== null).toBe(stays);
    }
  );

  it.each([
    {
      when: "the template changed elsewhere",
      lose: (api: ReturnType<typeof engineApi>) => {
        api.replaceTemplate(template("<Text>other</Text>"));
        return api.hold();
      },
      reply: { status: 409, body: { error: "conflict" } },
    },
    {
      when: "the changed template can't be read",
      lose: (api: ReturnType<typeof engineApi>) => {
        api.failTree(100);
        return api.hold();
      },
      reply: undefined,
    },
  ])("goes to the canvas when $when", async ({ lose, reply }) => {
    const view = await mount();
    await view.select("Text two", view.id("Text", 1));
    const release = lose(view);
    await enter("Move down");
    await release(reply);
    await waitFor(() => expect(selected()).toBeNull());
    await settle();
    expect(toolbar()).toBeNull();
    expect(focused()).toBe(frame());
  });

  it("stays put when the edit is refused", async () => {
    const view = await mount();
    await view.select("Text two", view.id("Text", 1));
    const release = view.hold();
    await enter("Move down");
    await release({
      status: 422,
      body: { error: "invalid_op", message: "refused" },
    });
    await settle();
    expect(screen.getByRole("alert").textContent).toContain("refused");
    expect(focused()).toBe(button("Move down"));
  });

  it("is left where the person took it while the toolbar was away", async () => {
    const view = await mount();
    await view.select("Text one", view.id("Text"));
    await view.landing(() => enter("Align center"));
    act(() => screen.getByRole("button", { name: "Mobile" }).focus());
    view.report(view.id("Text"));
    await settle();
    expect(focusedName()).toBeNull();
    expect(focused().textContent).toBe("Mobile");
  });

  it("is left in the canvas after a click into it while the toolbar was away", async () => {
    const view = await mount();
    await view.select("Text one", view.id("Text"));
    await view.landing(() => enter("Align center"));
    // A click into the frame moves focus there, and the page hears no event of it.
    const unheard = (e: Event) => e.stopPropagation();
    window.addEventListener("focusin", unheard, true);
    act(() => frame().focus());
    window.removeEventListener("focusin", unheard, true);
    view.report(view.id("Text"));
    await settle();
    expect(focused()).toBe(frame());
  });

  it("is not taken back after a press elsewhere while the toolbar was away", async () => {
    const view = await mount();
    await view.select("Text one", view.id("Text"));
    await view.landing(() => enter("Align center"));
    fireEvent.pointerDown(document.body);
    view.report(view.id("Text"));
    await settle();
    expect(toolbar()).toBeTruthy();
    expect(focused()).toBe(document.body);
  });

  it("returns to the same item on Escape from the insert menu", async () => {
    const view = await mount();
    const two = view.id("Text", 1);
    await view.select("Text two", two);
    act(() => button("Move down").focus());
    fireEvent.keyDown(focused(), { key: "/" });
    frameSays({ type: "wraps-canvas:slash", id: two, rect: RECT });
    await settle();
    expect(focused().getAttribute("aria-label")).toBe("Search blocks");
    fireEvent.keyDown(focused(), { key: "Escape" });
    await settle();
    await settle();
    expect(focused()).toBe(button("Move down"));
    expect(view.sent()).toEqual([]);
  });

  it("goes on to the new block's outline row after a pick from the insert menu", async () => {
    const view = await mount();
    const one = view.id("Text");
    await view.select("Text one", one);
    act(() => button("Delete").focus());
    fireEvent.keyDown(focused(), { key: "/" });
    frameSays({ type: "wraps-canvas:slash", id: one, rect: RECT });
    await settle();
    await view.landing(() => userEvent.setup().keyboard("{Enter}"));
    view.report(view.at(block(1)));
    await settle();
    expect(focused().getAttribute("role")).toBe("treeitem");
    expect(focused().getAttribute("aria-selected")).toBe("true");
  });
});
