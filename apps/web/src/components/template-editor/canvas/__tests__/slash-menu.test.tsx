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
import { afterEach, describe, expect, it, vi } from "vitest";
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

async function mount(ms = template(BLOCKS)) {
  const api = engineApi(ms);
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
  await screen.findByTitle("Template canvas");
  const posted = vi.spyOn(frame().contentWindow as Window, "postMessage");
  act(() => {
    frame().dispatchEvent(new Event("load"));
  });
  /** The id of the `nth` block with this tag, as the template is now. */
  const id = (tag: string, nth = 0) => byTag(canvasTree(api.ms()), tag, nth).id;
  return {
    ...api,
    ...view,
    id,
    posted,
    keep: () =>
      act(async () => {
        await flushRef.current?.();
      }),
    /** How often the frame was asked where its selected block is. */
    asked: () =>
      posted.mock.calls.filter(
        ([m]) => (m as { type?: string }).type === "wraps-canvas:slash-request"
      ).length,
    /** The frame's `slash` for a block: its key press, or its answer. */
    async slash(blockId: string) {
      frameSays({ type: "wraps-canvas:slash", id: blockId, rect: RECT });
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
