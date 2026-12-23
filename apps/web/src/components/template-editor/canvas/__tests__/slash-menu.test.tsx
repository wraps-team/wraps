/**
 * @vitest-environment jsdom
 */

// The insert menu in the real Visual view: the real editor hook, outline,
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
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CanvasView } from "../canvas-view";
import { engineApi } from "./engine-api";
import { byTag, canvasTree, template } from "./engine-tree";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const BLOCKS = `<Text>one</Text>
<Text>two</Text>
<Button href="https://a.dev">go</Button>`;

const RECT = { x: 0, y: 0, width: 100, height: 20 };

const flush = () =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve)));
const wait = (ms: number) =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, ms)));

const frame = () => screen.getByTitle("Template canvas") as HTMLIFrameElement;
const outline = () => screen.getByRole("tree", { name: "Outline" });
const item = (name: string) =>
  within(outline()).getByRole("treeitem", { name });
/** The blocks inside the Container, as the outline reads. */
const shown = () =>
  within(outline())
    .getAllByRole("treeitem")
    .map((el) => el.textContent ?? "")
    .slice(4);
const selected = () =>
  within(outline()).queryByRole("treeitem", { selected: true })?.textContent ??
  null;
const menu = () => screen.queryByRole("dialog", { name: "Insert block" });
const search = () =>
  within(menu() as HTMLElement).getByRole("combobox", {
    name: "Search blocks",
  });
const offered = () =>
  within(menu() as HTMLElement)
    .queryAllByRole("option")
    .map((el) => el.textContent);
const focused = () => document.activeElement as HTMLElement;
const press = (key: string) => fireEvent.keyDown(focused(), { key });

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

/**
 * `holdRender` mounts with the first render still out, so there is no frame
 * yet; `load: false` leaves the frame's document unloaded.
 */
async function mount(
  ms = template(BLOCKS),
  { holdRender = false, load = true } = {}
) {
  const api = engineApi(ms);
  const releaseRender = holdRender ? api.holdRenders() : () => undefined;
  // jsdom loads an iframe by itself; swallow that to keep the frame unloaded.
  const swallow = (e: Event) => e.stopPropagation();
  if (!load) {
    document.addEventListener("load", swallow, true);
    onTestFinished(() => document.removeEventListener("load", swallow, true));
  }
  const flushRef: ComponentProps<typeof CanvasView>["flushRef"] = {
    current: null,
  };
  const view = render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <CanvasView
        flushRef={flushRef}
        onKept={() => true}
        onOpenCode={() => undefined}
        onRefusedTextEnded={() => undefined}
        orgSlug="acme"
        templateId="tpl_1"
      />
    </QueryClientProvider>
  );
  await screen.findByRole("tree", { name: "Outline" });
  if (!holdRender) {
    await screen.findByTitle("Template canvas");
  }
  const posted = holdRender
    ? undefined
    : vi.spyOn(frame().contentWindow as Window, "postMessage");
  const loadFrame = () => {
    document.removeEventListener("load", swallow, true);
    act(() => {
      frame().dispatchEvent(new Event("load"));
    });
  };
  if (load && !holdRender) {
    loadFrame();
  }
  /** The id of the `nth` block with this tag, as the template is now. */
  const id = (tag: string, nth = 0) => byTag(canvasTree(api.ms()), tag, nth).id;
  return {
    ...api,
    ...view,
    id,
    posted,
    loadFrame,
    releaseRender,
    keep: () =>
      act(async () => {
        await flushRef.current?.();
      }),
    /** How often the frame was asked where its selected block is. */
    asked: () =>
      posted?.mock.calls.filter(
        ([m]) => (m as { type?: string }).type === "wraps-canvas:slash-request"
      ).length ?? 0,
    /** The frame's `slash` for a block: its key press, or its answer. */
    async slash(blockId: string, rect = RECT) {
      frameSays({ type: "wraps-canvas:slash", id: blockId, rect });
      await flush();
    },
  };
}

type View = Awaited<ReturnType<typeof mount>>;

/** `/` on an outline row, and the frame's answer. */
async function slashFromRow(view: View, name: string, blockId: string) {
  item(name).focus();
  fireEvent.click(item(name));
  await flush();
  press("/");
  await view.slash(blockId);
}

/** `/` pressed in the frame, with a block selected there. */
async function slashFromFrame(view: View, blockId: string) {
  frameSays({ type: "wraps-canvas:select", id: blockId });
  act(() => frame().focus());
  await view.slash(blockId);
}

async function type(text: string) {
  fireEvent.change(search(), { target: { value: text } });
  await flush();
}

async function pickByName(name: string) {
  fireEvent.click(within(menu() as HTMLElement).getByRole("option", { name }));
  await flush();
}

const inserts = (view: View) => view.sent().filter((op) => op.op === "insert");

/** A structural edit has landed and the preview shows it. */
async function rendered(view: View, renders: number) {
  await waitFor(() => expect(view.renders()).toBe(renders));
  await flush();
}

const landed = () =>
  waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Delete" }).matches(":disabled")
    ).toBe(false)
  );

describe("the insert menu", () => {
  it("opens from an outline row, narrows as typed, and Enter inserts after the block", async () => {
    const view = await mount();
    const one = view.id("Text");
    item("Text one").focus();
    fireEvent.click(item("Text one"));
    await flush();
    press("/");
    expect(view.asked()).toBe(1);
    expect(menu()).toBeNull();
    await view.slash(one);
    expect(focused()).toBe(search());
    expect(offered()).toContain("2 columns");
    await type("He");
    expect(offered()).toEqual(["Heading"]);
    press("Enter");
    await flush();
    expect(menu()).toBeNull();
    await landed();
    expect(inserts(view)).toEqual([
      expect.objectContaining({ index: 1, node: { palette: "Heading" } }),
    ]);
    expect(shown().map((label) => label.split(" ")[0])).toEqual([
      "Text",
      "Heading",
      "Text",
      "Button",
    ]);
    // The new block is selected, and focus followed it in the outline.
    expect(selected()).toContain("Heading");
    expect(focused().textContent).toContain("Heading");
    expect(focused().getAttribute("role")).toBe("treeitem");
  });

  it("offers the column blocks to someone typing 'col'", async () => {
    const view = await mount();
    await slashFromRow(view, "Text one", view.id("Text"));
    await type("col");
    expect(offered()).toEqual(["2 columns", "3 columns", "4 columns"]);
    await type("zzz");
    expect(screen.getByText("No block matches")).toBeTruthy();
  });

  it("opens from the frame, inserts, and gives the frame focus back", async () => {
    const view = await mount();
    await slashFromFrame(view, view.id("Text", 1));
    expect(focused()).toBe(search());
    await pickByName("Button");
    await landed();
    expect(inserts(view)).toEqual([
      expect.objectContaining({ index: 2, node: { palette: "Button" } }),
    ]);
    expect(focused()).toBe(frame());
    expect(view.asked()).toBe(0);
  });

  /**
   * As seen in Firefox 162: focus() on a frame does nothing while the key that
   * closed the menu is still being dispatched.
   */
  function refuseFocusDuringKeys() {
    let dispatching = false;
    const mark = () => {
      dispatching = true;
      setTimeout(() => {
        dispatching = false;
      });
    };
    window.addEventListener("keydown", mark, true);
    const target = frame();
    // A refused call is what sends the popup on to a toolbar button.
    const refused = vi.fn();
    const focus = vi.fn(() => {
      if (dispatching) {
        refused();
      } else {
        HTMLElement.prototype.focus.call(target);
      }
    });
    target.focus = focus;
    return {
      focus,
      refused,
      off: () => window.removeEventListener("keydown", mark, true),
    };
  }

  it.each([
    ["on Escape", "Escape"],
    ["after a pick", "Enter"],
  ])(
    "gets focus back to the frame %s, once the key has been handled",
    async (_, key) => {
      const view = await mount();
      await slashFromFrame(view, view.id("Text"));
      const firefox = refuseFocusDuringKeys();
      press(key);
      await flush();
      await flush();
      expect(menu()).toBeNull();
      expect(focused()).toBe(frame());
      expect(firefox.refused).not.toHaveBeenCalled();
      firefox.off();
    }
  );

  it("leaves focus where the person went in the meantime", async () => {
    const view = await mount();
    await slashFromFrame(view, view.id("Text"));
    press("Escape");
    const button = screen.getByRole("button", { name: "Mobile" });
    act(() => button.focus());
    await flush();
    await flush();
    expect(focused()).toBe(button);
  });

  it("leaves focus off the frame after a press elsewhere on the page", async () => {
    const view = await mount();
    await slashFromFrame(view, view.id("Text"));
    fireEvent.pointerDown(document.body);
    fireEvent.pointerUp(document.body);
    fireEvent.click(document.body);
    await flush();
    await flush();
    expect(menu()).toBeNull();
    expect(focused()).not.toBe(frame());
  });

  it("focuses nothing when the view unmounts just after an Escape", async () => {
    const view = await mount();
    await slashFromFrame(view, view.id("Text"));
    const firefox = refuseFocusDuringKeys();
    press("Escape");
    view.unmount();
    await flush();
    await flush();
    expect(firefox.focus).not.toHaveBeenCalled();
    firefox.off();
  });

  describe("scrolls the canvas to the block and its menu", () => {
    /** The pane shows y 100 to 500; the frame's box starts at `frameTop`. */
    async function openAt(frameTop: number, y: number, height: number) {
      const view = await mount();
      const pane = frame().closest('[data-slot="canvas-pane"]') as HTMLElement;
      Object.defineProperty(pane, "scrollTop", { value: 0, writable: true });
      pane.getBoundingClientRect = () => new DOMRect(0, 100, 600, 400);
      frame().getBoundingClientRect = () => new DOMRect(0, frameTop, 600, 3000);
      return {
        view,
        pane,
        slash: () =>
          view.slash(view.id("Text"), { x: 0, y, width: 200, height }),
      };
    }

    // The menu needs 340px under the block, so the block's lower edge fits
    // between y 108 and 160.
    it.each([
      ["below the fold", 100, 1000, 40, 980],
      ["scrolled out above", -900, 100, 40, -868],
      ["already in place", 100, 0, 40, 0],
      ["taller than the pane", 100, 0, 1500, 1440],
    ])("a block %s", async (_, frameTop, y, height, by) => {
      const { pane, slash } = await openAt(frameTop, y, height);
      fireEvent.click(item("Text one"));
      await flush();
      act(() => frame().focus());
      await slash();
      expect(menu()).not.toBeNull();
      expect(pane.scrollTop).toBe(by);
    });

    it("but not for a slash it doesn't honour", async () => {
      const { pane, slash } = await openAt(100, 1000, 40);
      fireEvent.click(item("Text one"));
      await flush();
      screen.getByLabelText("Font size").focus();
      await slash();
      expect(menu()).toBeNull();
      expect(pane.scrollTop).toBe(0);
    });
  });

  describe("says to wait while the preview is catching up", () => {
    const WAIT = "Wait for the preview to update";

    it("for a slash in the dashboard, and clears once the edit lands", async () => {
      const view = await mount();
      fireEvent.click(item("Text one"));
      await flush();
      const release = view.hold();
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      await flush();
      const toolbar = screen.getByRole("button", { name: "Desktop" });
      act(() => toolbar.focus());
      press("/");
      expect(screen.getByText(WAIT)).toBeTruthy();
      expect(view.asked()).toBe(0);
      await release();
      await rendered(view, 2);
      expect(screen.queryByText(WAIT)).toBeNull();
    });

    it("for a slash in the frame while an edit is out", async () => {
      const view = await mount();
      fireEvent.click(item("Text one"));
      await flush();
      const release = view.hold();
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      await flush();
      act(() => frame().focus());
      await view.slash(view.id("Text"));
      expect(screen.getByText(WAIT)).toBeTruthy();
      expect(menu()).toBeNull();
      await release();
    });

    it("until the first render lands", async () => {
      const view = await mount(template(BLOCKS), { holdRender: true });
      fireEvent.click(item("Text one"));
      await flush();
      act(() => screen.getByRole("button", { name: "Desktop" }).focus());
      press("/");
      expect(screen.getByText(WAIT)).toBeTruthy();
      view.releaseRender();
      await screen.findByTitle("Template canvas");
      expect(screen.queryByText(WAIT)).toBeNull();
    });

    it("until a frame that hadn't loaded loads", async () => {
      const view = await mount(template(BLOCKS), { load: false });
      fireEvent.click(item("Text one"));
      await flush();
      act(() => screen.getByRole("button", { name: "Desktop" }).focus());
      press("/");
      expect(screen.getByText(WAIT)).toBeTruthy();
      view.loadFrame();
      expect(screen.queryByText(WAIT)).toBeNull();
    });

    it("still, when a frame loads while an edit is out", async () => {
      const view = await mount(template(BLOCKS), { load: false });
      fireEvent.click(item("Text one"));
      await flush();
      const release = view.hold();
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      await flush();
      act(() => screen.getByRole("button", { name: "Desktop" }).focus());
      press("/");
      view.loadFrame();
      expect(screen.getByText(WAIT)).toBeTruthy();
      await release();
    });

    it("still, when a render lands while an edit is out", async () => {
      const view = await mount(template(BLOCKS), { holdRender: true });
      fireEvent.click(item("Text one"));
      await flush();
      const release = view.hold();
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      await flush();
      act(() => screen.getByRole("button", { name: "Desktop" }).focus());
      press("/");
      view.releaseRender();
      await screen.findByTitle("Template canvas");
      expect(screen.getByText(WAIT)).toBeTruthy();
      await release();
    });

    it("still, when a frame loads that is behind the template", async () => {
      const view = await mount(template(BLOCKS), { load: false });
      fireEvent.click(item("Text one"));
      await flush();
      view.holdRenders();
      fireEvent.click(screen.getByRole("button", { name: "Move down" }));
      await landed();
      await flush();
      act(() => screen.getByRole("button", { name: "Desktop" }).focus());
      press("/");
      view.loadFrame();
      expect(screen.getByText(WAIT)).toBeTruthy();
    });

    it("but never over a save that failed", async () => {
      const view = await mount();
      fireEvent.click(item("Text one"));
      await flush();
      view.holdRenders();
      fireEvent.click(screen.getByRole("button", { name: "Move down" }));
      await landed();
      await flush();
      view.failKeep(409);
      await view.keep();
      await flush();
      // Dropping the draft cleared the selection.
      fireEvent.click(item("Text one"));
      await flush();
      const failed = /last unsaved edits were dropped/;
      expect(screen.getByText(failed)).toBeTruthy();
      act(() => screen.getByRole("button", { name: "Desktop" }).focus());
      press("/");
      expect(screen.getByText(failed)).toBeTruthy();
      expect(screen.queryByText(WAIT)).toBeNull();
    });

    it("for a slash in the frame before the render of a landed edit", async () => {
      const view = await mount();
      fireEvent.click(item("Text one"));
      await flush();
      const stale = view.id("Button");
      const releaseRender = view.holdRenders();
      fireEvent.click(screen.getByRole("button", { name: "Move down" }));
      await landed();
      await flush();
      act(() => frame().focus());
      await view.slash(stale);
      expect(screen.getByText(WAIT)).toBeTruthy();
      expect(menu()).toBeNull();
      releaseRender();
      // Not `waitFor`: the idle keep would clear the notice too, seconds later.
      await rendered(view, 2);
      expect(screen.queryByText(WAIT)).toBeNull();
    });

    it("but not for a slash nobody pressed", async () => {
      const view = await mount();
      fireEvent.click(item("Text one"));
      await flush();
      const release = view.hold();
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      await flush();
      await view.slash(view.id("Text"));
      expect(screen.queryByText(WAIT)).toBeNull();
      await release();
    });

    it("but never over why the template couldn't be read", async () => {
      const view = await mount();
      fireEvent.click(item("Text one"));
      await flush();
      view.failTree(10);
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      const why = () => screen.queryByText(/Couldn't reload the template/);
      await waitFor(() => expect(why()).not.toBeNull());
      act(() => frame().focus());
      await view.slash(view.id("Text"));
      expect(why()).not.toBeNull();
      expect(screen.queryByText(WAIT)).toBeNull();
    });
  });

  it("closes on Escape with no edit, gives focus back, and opens again", async () => {
    const view = await mount();
    const one = view.id("Text");
    await slashFromFrame(view, one);
    press("Escape");
    await flush();
    expect(menu()).toBeNull();
    expect(focused()).toBe(frame());
    await view.slash(one);
    expect(menu()).not.toBeNull();
    press("Escape");
    await flush();

    await slashFromRow(view, "Text one", one);
    press("Escape");
    await flush();
    expect(menu()).toBeNull();
    expect(focused()).toBe(item("Text one"));
    expect(view.sent()).toEqual([]);
  });

  it("clears typed text on the first Escape, and closes on the next, with the search empty again", async () => {
    const view = await mount();
    await slashFromRow(view, "Text one", view.id("Text"));
    await type("He");
    press("Escape");
    await flush();
    expect((search() as HTMLInputElement).value).toBe("");
    press("Escape");
    await flush();
    expect(menu()).toBeNull();
    press("/");
    await view.slash(view.id("Text"));
    expect((search() as HTMLInputElement).value).toBe("");
    expect(view.sent()).toEqual([]);
  });

  it("ignores a slash nobody asked for while focus is in the dashboard", async () => {
    const view = await mount();
    const one = view.id("Text");
    fireEvent.click(item("Text one"));
    await flush();
    const field = screen.getByLabelText("Font size");
    field.focus();
    await view.slash(one);
    expect(menu()).toBeNull();
    expect(focused()).toBe(field);
  });

  it("ignores an answer once the person has moved to a field", async () => {
    const view = await mount();
    const one = view.id("Text");
    item("Text one").focus();
    fireEvent.click(item("Text one"));
    await flush();
    press("/");
    const field = screen.getByLabelText("Font size");
    field.focus();
    await view.slash(one);
    expect(menu()).toBeNull();
    expect(focused()).toBe(field);
  });

  it("ignores an answer that comes after half a second", async () => {
    const view = await mount();
    const one = view.id("Text");
    item("Text one").focus();
    fireEvent.click(item("Text one"));
    await flush();
    press("/");
    await wait(600);
    await view.slash(one);
    expect(menu()).toBeNull();
  });

  it("gives a second slash its own half second", async () => {
    const view = await mount();
    const one = view.id("Text");
    item("Text one").focus();
    fireEvent.click(item("Text one"));
    await flush();
    press("/");
    await wait(350);
    press("/");
    await wait(250);
    await view.slash(one);
    expect(menu()).not.toBeNull();
  });

  it("opens one menu and inserts once for two quick slashes", async () => {
    const view = await mount();
    const one = view.id("Text");
    await slashFromRow(view, "Text one", one);
    await type("He");
    await view.slash(one);
    // The second answer changes nothing: the typed text is still there.
    expect((search() as HTMLInputElement).value).toBe("He");
    expect(
      screen.getAllByRole("dialog", { name: "Insert block" })
    ).toHaveLength(1);
    press("Enter");
    await landed();
    expect(inserts(view)).toHaveLength(1);
  });

  it("ignores an answer for a block that is no longer the selected one", async () => {
    const view = await mount();
    const one = view.id("Text");
    item("Text one").focus();
    fireEvent.click(item("Text one"));
    await flush();
    press("/");
    fireEvent.click(item("Text two"));
    await flush();
    await view.slash(one);
    expect(menu()).toBeNull();
  });

  it("opens from a row found by typing its name", async () => {
    const view = await mount();
    item("Text one").focus();
    press("b");
    await flush();
    expect(focused()).toBe(item("Button go"));
    press("/");
    expect(view.asked()).toBe(1);
    await view.slash(view.id("Button"));
    await pickByName("Divider");
    await landed();
    expect(inserts(view)).toEqual([
      expect.objectContaining({ index: 3, node: { palette: "Divider" } }),
    ]);
  });

  it("asks nothing while a row is picked up", async () => {
    const view = await mount();
    item("Text one").focus();
    fireEvent.click(item("Text one"));
    await flush();
    press(" ");
    press("/");
    expect(view.asked()).toBe(0);
    await view.slash(view.id("Text"));
    expect(menu()).toBeNull();
    press("Escape");
    await flush();
    press("/");
    expect(view.asked()).toBe(1);
  });

  it("closes, with no edit, when the block is clicked in the canvas again", async () => {
    const view = await mount();
    const one = view.id("Text");
    await slashFromRow(view, "Text one", one);
    frameSays({ type: "wraps-canvas:select", id: one });
    await flush();
    expect(menu()).toBeNull();
    expect(view.sent()).toEqual([]);
  });

  it("closes when another block is selected under it", async () => {
    const view = await mount();
    await slashFromRow(view, "Text one", view.id("Text"));
    frameSays({ type: "wraps-canvas:select", id: view.id("Text", 1) });
    await flush();
    expect(menu()).toBeNull();
    expect(view.sent()).toEqual([]);
  });

  it("closes when the page reads a template saved elsewhere", async () => {
    const view = await mount();
    await slashFromRow(view, "Text one", view.id("Text"));
    view.replaceTemplate(template("<Text>new</Text>"));
    // The page coming back reads the template again.
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(menu()).toBeNull());
    expect(view.sent()).toEqual([]);
  });

  it("closes when an undo swaps the block for one that looks like it", async () => {
    const view = await mount(template("<Img src={x} />\n<Img src={s} />"));
    const rows = () => within(outline()).getAllByRole("treeitem");
    (rows()[4] as HTMLElement).focus();
    press(" ");
    press("ArrowDown");
    press(" ");
    await flush();
    await rendered(view, 2);
    await slashFromFrame(view, view.id("Img"));
    expect(menu()).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(view.undos()).toBe(1));
    await waitFor(() => expect(menu()).toBeNull());
    expect(inserts(view)).toEqual([]);
  });

  it("closes when a dropped draft swaps the block back for one that looks like it", async () => {
    const view = await mount(template("<Img src={x} />\n<Img src={s} />"));
    const rows = () => within(outline()).getAllByRole("treeitem");
    (rows()[4] as HTMLElement).focus();
    press(" ");
    press("ArrowDown");
    press(" ");
    await flush();
    await rendered(view, 2);
    await slashFromFrame(view, view.id("Img"));
    expect(menu()).not.toBeNull();
    // The keep finds the draft gone: the ids read as before, the blocks don't.
    view.failKeep(404);
    await view.keep();
    await waitFor(() => expect(menu()).toBeNull());
  });

  it("locks the other controls while the insert is on its way", async () => {
    const view = await mount();
    await slashFromRow(view, "Text one", view.id("Text"));
    const release = view.hold();
    await pickByName("Text");
    expect(
      screen.getByRole("button", { name: "Delete" }).matches(":disabled")
    ).toBe(true);
    await release();
    await landed();
    expect(inserts(view)).toHaveLength(1);
    expect(menu()).toBeNull();
  });

  it("says what the engine refuses, and leaves the menu closed", async () => {
    const view = await mount();
    await slashFromRow(view, "Text one", view.id("Text"));
    const release = view.hold();
    await pickByName("Image");
    await release({
      status: 422,
      body: { error: "invalid_op", message: "op 0 (insert): no" },
    });
    expect(await screen.findByText("op 0 (insert): no")).toBeTruthy();
    expect(menu()).toBeNull();
    expect(shown()).toEqual(["Text one", "Text two", "Button go"]);
  });

  it("picks while an earlier edit of the block is still on its way", async () => {
    const view = await mount();
    const one = view.id("Text");
    fireEvent.click(item("Text one"));
    await flush();
    const release = view.hold();
    const field = screen.getByLabelText("Font size");
    fireEvent.change(field, { target: { value: "20" } });
    fireEvent.blur(field);
    // The preview is due another render, so the menu waits for it.
    await waitFor(() => expect(view.sent()).toHaveLength(1));
    await release();
    await waitFor(() => expect(view.renders()).toBe(2));
    await flush();
    await slashFromRow(view, "Text one", view.id("Text"));
    await pickByName("Divider");
    await landed();
    expect(view.sent().map((op) => op.op)).toEqual(["setStyle", "insert"]);
    expect(one).not.toBe(view.id("Text"));
  });

  it("leaves a slash alone in a field, a select, a menu or a dialog", async () => {
    const view = await mount();
    fireEvent.click(item("Text one"));
    await flush();
    /** `/` on `el`, as the browser would send it. */
    const slashOn = (el: Element) => {
      const event = new KeyboardEvent("keydown", {
        key: "/",
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        el.dispatchEvent(event);
      });
      return event;
    };
    const field = screen.getByLabelText("Font size");
    expect(slashOn(field).defaultPrevented).toBe(false);
    // The weight control is the SDK's Select: a button, not a SELECT.
    const weight = screen.getByRole("combobox", { name: "Weight" });
    slashOn(weight);
    weight.focus();
    fireEvent.click(weight);
    await flush();
    slashOn(screen.getByRole("option", { name: "Bold" }));
    expect(view.asked()).toBe(0);
  });

  it("leaves a slash alone in the Insert below menu", async () => {
    const view = await mount();
    fireEvent.click(item("Text one"));
    await flush();
    const trigger = screen.getByRole("button", { name: "Insert below" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    await flush();
    const choice = screen.getByRole("menuitem", { name: "Divider" });
    choice.focus();
    fireEvent.keyDown(choice, { key: "/" });
    expect(view.asked()).toBe(0);
  });

  it("leaves a slash with a modifier alone", async () => {
    const view = await mount();
    fireEvent.click(item("Text one"));
    item("Text one").focus();
    await flush();
    for (const init of [
      { ctrlKey: true },
      { metaKey: true },
      { altKey: true },
    ]) {
      fireEvent.keyDown(focused(), { key: "/", ...init });
    }
    expect(view.asked()).toBe(0);
    fireEvent.keyDown(focused(), { key: "/", shiftKey: true });
    expect(view.asked()).toBe(1);
  });

  it.each(["Move down", "Delete", "Align center", "Desktop"])(
    "asked from the %s button, returns there on Escape and goes to the new block's row after a pick",
    async (name) => {
      const view = await mount();
      fireEvent.click(item("Text one"));
      await flush();
      const control = screen.getByRole("button", { name });
      control.focus();
      press("/");
      await view.slash(view.id("Text"));
      press("Escape");
      await flush();
      expect(focused()).toBe(control);

      press("/");
      await view.slash(view.id("Text"));
      await type("Div");
      press("Enter");
      await flush();
      await landed();
      await flush();
      expect(inserts(view)).toHaveLength(1);
      expect(focused()).toBe(
        within(outline()).getByRole("treeitem", { selected: true })
      );
      expect(focused().textContent).toContain("Hr");
    }
  );

  it("goes with the view when it unmounts while open", async () => {
    const view = await mount();
    await slashFromRow(view, "Text one", view.id("Text"));
    view.unmount();
    await flush();
    expect(menu()).toBeNull();
    expect(view.sent()).toEqual([]);
  });
});
