/**
 * @vitest-environment jsdom
 */

// The outline panel in the real Visual view: the real editor hook and engine,
// with the API as a stand-in that a test can hold, refuse or fail.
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
import { afterEach, describe, expect, it, vi } from "vitest";
import { pathOf } from "../canvas-api";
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

const START = ["Text one", "Text two", "Button go"];
const ONE_DOWN = ["Text two", "Text one", "Button go"];

async function mount(ms: ModuleSet = template(BLOCKS)) {
  const api = engineApi(ms);
  const flushRef: ComponentProps<typeof CanvasView>["flushRef"] = {
    current: null,
  };
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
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
  /** Keeps the draft, as the idle timer does. */
  const keep = () =>
    act(async () => {
      await flushRef.current?.();
    });
  return { ...api, keep };
}

const tree = () => screen.getByRole("tree", { name: "Outline" });
/** The `nth` block inside the Container. */
const block = (nth: number) =>
  within(tree()).getAllByRole("treeitem")[4 + nth] as HTMLElement;
const grabbed = () =>
  within(tree())
    .getAllByRole("treeitem")
    .some((el) => el.hasAttribute("data-grabbed"));
const key = (name: string) =>
  fireEvent.keyDown(document.activeElement as Element, { key: name });
/** A click on a block in the canvas, as the frame reports it. */
function clickCanvas(id: string) {
  const frame = screen.getByTitle("Template canvas") as HTMLIFrameElement;
  const nonce = /var NONCE = "([^"]+)"/.exec(
    frame.getAttribute("srcdoc") ?? ""
  )?.[1];
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "wraps-canvas:select", id, nonce },
        source: frame.contentWindow,
      })
    );
  });
}
/** Two blocks with the same tag and literal props, so the same hash. */
const LOOKALIKES = `<Img src={x} />
<Img src={s} />`;
const xBeforeS = (source: string) =>
  source.indexOf("src={x}") < source.indexOf("src={s}");
/** Swaps the look-alikes, then picks the first one up. */
async function swapThenPickUp(api: Awaited<ReturnType<typeof mount>>) {
  block(0).focus();
  key(" ");
  key("ArrowDown");
  key(" ");
  await landed();
  expect(xBeforeS(api.source())).toBe(false);
  block(0).focus();
  key(" ");
  expect(grabbed()).toBe(true);
}
const item = (name: string) => within(tree()).getByRole("treeitem", { name });
/** The blocks inside the Container, as the outline reads. */
const shown = () =>
  within(tree())
    .getAllByRole("treeitem")
    .map((el) => el.textContent ?? "")
    .slice(4);
const selected = () =>
  within(tree()).queryByRole("treeitem", { selected: true })?.textContent ??
  null;
const press = (name: string, key: string) =>
  fireEvent.keyDown(item(name), { key });
const flush = () =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve)));

/** Picks `name` up, moves it one row, and drops it. */
async function keyMove(
  name: string,
  key: "ArrowDown" | "ArrowUp" = "ArrowDown"
) {
  item(name).focus();
  press(name, " ");
  press(name, key);
  press(name, " ");
  await flush();
}

const landed = () =>
  waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Delete" }).matches(":disabled")
    ).toBe(false)
  );

const cmdZ = () =>
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "z",
    metaKey: true,
  });

describe("the outline panel", () => {
  it("shows the template's blocks as a tree above the inspector", async () => {
    await mount();
    expect(
      within(tree())
        .getAllByRole("treeitem")
        .map((el) => el.textContent)
    ).toEqual(["Html", "Tailwind", "Body", "Container", ...START]);
  });

  it("selects a clicked row and highlights it in the canvas", async () => {
    const api = await mount();
    const frame = screen.getByTitle("Template canvas") as HTMLIFrameElement;
    const post = vi.spyOn(frame.contentWindow as Window, "postMessage");
    fireEvent.click(item("Text two"));
    await flush();
    expect(selected()).toBe("Text two");
    expect(post).toHaveBeenCalledWith(
      {
        type: "wraps-canvas:highlight",
        id: byTag(canvasTree(api.ms()), "Text", 1).id,
      },
      "*"
    );
  });

  it("sends one move with the engine's index and selects the block where it lands", async () => {
    const api = await mount();
    const before = canvasTree(api.ms());
    const container = byTag(before, "Container");
    await keyMove("Text one");
    await landed();
    expect(api.sent()).toEqual([
      {
        op: "move",
        id: byTag(before, "Text").id,
        parentId: container.id,
        index: 1,
      },
    ]);
    await waitFor(() => expect(shown()).toEqual(ONE_DOWN));
    expect(selected()).toBe("Text one");
    const moved = byTag(canvasTree(api.ms()), "Text", 1);
    expect(pathOf(moved.id)).toBe(`${pathOf(container.id)}.1`);
    expect(document.activeElement).toBe(item("Text one"));
  });

  it("shows the move at once, and puts the rows back if the engine refuses it", async () => {
    const api = await mount();
    const release = api.hold();
    await keyMove("Text one");
    expect(shown()).toEqual(ONE_DOWN);
    await release({
      status: 422,
      body: { error: "invalid_op", message: "no, not there" },
    });
    await landed();
    await waitFor(() => expect(shown()).toEqual(START));
    expect(screen.getByText("no, not there")).toBeTruthy();
    expect(selected()).toBe("Text one");
    expect(document.activeElement).toBe(item("Text one"));
  });

  it("sends nothing for a second move while the first is out", async () => {
    const api = await mount();
    const release = api.hold();
    await keyMove("Text one");
    await keyMove("Button go", "ArrowUp");
    expect(api.sent()).toHaveLength(1);
    expect(shown()).toEqual(ONE_DOWN);
    await release();
    await landed();
    await waitFor(() => expect(shown()).toEqual(ONE_DOWN));
    expect(api.sent()).toHaveLength(1);
  });

  it("keeps the moved order while an edit made before the move lands", async () => {
    const api = await mount();
    fireEvent.click(item("Button go"));
    const releaseEdit = api.hold();
    const link = await screen.findByLabelText("Link");
    fireEvent.change(link, { target: { value: "https://b.dev" } });
    fireEvent.keyDown(link, { key: "Enter" });
    await flush();

    // Queued behind the link edit, which changes the button's id.
    await keyMove("Button go", "ArrowUp");
    const order = ["Text one", "Button go", "Text two"];
    expect(shown()).toEqual(order);
    const releaseMove = api.hold();
    await releaseEdit();
    await waitFor(() => expect(api.sent()).toHaveLength(2));
    await flush();
    expect(shown()).toEqual(order);
    await releaseMove();
    await landed();
    await waitFor(() => expect(shown()).toEqual(order));
    expect(api.source().indexOf("https://b.dev")).toBeGreaterThan(0);
    expect(api.source().indexOf(">go<")).toBeLessThan(
      api.source().indexOf(">two<")
    );
    expect(selected()).toBe("Button go");
  });

  it("undoes nothing while a move is out, and the move once it has landed", async () => {
    const api = await mount();
    await keyMove("Text one");
    await landed();
    const release = api.hold();
    await keyMove("Text two");
    cmdZ();
    await flush();
    expect(api.undos()).toBe(0);
    expect(
      screen.getByRole("button", { name: "Undo" }).matches(":disabled")
    ).toBe(true);
    await release();
    await landed();
    await waitFor(() => expect(shown()).toEqual(START));
    cmdZ();
    await waitFor(() => expect(shown()).toEqual(ONE_DOWN));
    expect(api.undos()).toBe(1);
  });

  it("drops a row picked up before an undo moved the blocks, rather than move another", async () => {
    const api = await mount();
    await keyMove("Text one");
    await landed();
    await waitFor(() => expect(shown()).toEqual(ONE_DOWN));
    item("Button go").focus();
    press("Button go", " ");
    press("Button go", "ArrowUp");
    await flush();
    cmdZ();
    await waitFor(() => expect(shown()).toEqual(START));
    await flush();
    expect(
      within(tree())
        .getAllByRole("treeitem")
        .some((el) => el.hasAttribute("data-grabbed"))
    ).toBe(false);
    press("Button go", "Escape");
    await flush();
    expect(api.sent()).toHaveLength(1);
    expect(shown()).toEqual(START);
  });

  it("selects and moves nothing while the template couldn't be read back", async () => {
    const api = await mount();
    api.failTree(1);
    await keyMove("Text one");
    await screen.findByText(/Couldn't reload the template/);
    // The move landed, so the order shown stays.
    expect(shown()).toEqual(ONE_DOWN);
    expect(tree().getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(item("Text two"));
    await keyMove("Button go", "ArrowUp");
    expect(selected()).toBeNull();
    expect(api.sent()).toHaveLength(1);
    expect(shown()).toEqual(ONE_DOWN);

    // Read again after a second.
    await waitFor(
      () =>
        expect(screen.queryByText(/Couldn't reload the template/)).toBeNull(),
      { timeout: 3000 }
    );
    expect(tree().hasAttribute("aria-disabled")).toBe(false);
    fireEvent.click(item("Text two"));
    await flush();
    expect(selected()).toBe("Text two");
  });

  it("reads the order afresh when the first good read after a failed one follows an edit that moves nothing", async () => {
    const api = await mount();
    api.failTreeUntilOp(2);
    await keyMove("Text one");
    await screen.findByText(/Couldn't reload the template/);
    const button = byTag(canvasTree(api.ms()), "Button").id;
    // The canvas takes clicks again once a render of the moved template lands.
    await waitFor(() => {
      clickCanvas(button);
      expect(screen.getByLabelText("Link")).toBeTruthy();
    });
    const link = screen.getByLabelText("Link");
    fireEvent.change(link, { target: { value: "https://b.dev" } });
    fireEvent.keyDown(link, { key: "Enter" });
    await waitFor(() => expect(api.sent()).toHaveLength(2));
    await waitFor(() =>
      expect(screen.queryByText(/Couldn't reload the template/)).toBeNull()
    );
    await flush();
    expect(api.source().indexOf(">two<")).toBeLessThan(
      api.source().indexOf(">one<")
    );
    expect(shown()).toEqual(ONE_DOWN);
  });

  it("shows the template's order when the draft is gone by the read after a move", async () => {
    const api = await mount();
    api.dropDraftOn("read");
    await keyMove("Text one");
    await waitFor(() => expect(api.sent()).toHaveLength(1));
    await waitFor(() => expect(shown()).toEqual(START));
  });

  it("ends a pick-up when an undo swaps two blocks that look alike", async () => {
    const api = await mount(template(LOOKALIKES));
    await swapThenPickUp(api);
    cmdZ();
    await waitFor(() => expect(xBeforeS(api.source())).toBe(true));
    await waitFor(() => expect(grabbed()).toBe(false));
    key("ArrowDown");
    key(" ");
    await flush();
    expect(api.sent()).toHaveLength(1);
    expect(xBeforeS(api.source())).toBe(true);
  });

  it("ends a pick-up when an undo finds the draft gone", async () => {
    const api = await mount(template(LOOKALIKES));
    await swapThenPickUp(api);
    api.dropDraftOn("undo");
    cmdZ();
    await waitFor(() => expect(api.undos()).toBe(1));
    await waitFor(() => expect(grabbed()).toBe(false));
    key("ArrowDown");
    key(" ");
    await flush();
    expect(api.sent()).toHaveLength(1);
  });

  const lookalikesElsewhere = () =>
    template(LOOKALIKES, true, "const other = 1;\n");

  it.each([
    ["was refused (409) after a change elsewhere", 409],
    ["found the draft gone (404)", 404],
  ] as const)("ends a pick-up when keeping the draft %s", async (_, status) => {
    const api = await mount(template(LOOKALIKES));
    await swapThenPickUp(api);
    api.failKeep(status, lookalikesElsewhere());
    await api.keep();
    await waitFor(() => expect(grabbed()).toBe(false));
    key("ArrowDown");
    key(" ");
    await flush();
    expect(api.sent()).toHaveLength(1);
  });

  it("ends a pick-up when an all-undone draft is dropped over a swap made elsewhere", async () => {
    const api = await mount(template(LOOKALIKES));
    await swapThenPickUp(api);
    key("Escape");
    cmdZ();
    await waitFor(() => expect(xBeforeS(api.source())).toBe(true));
    await flush();
    block(0).focus();
    key(" ");
    expect(grabbed()).toBe(true);
    api.commitElsewhere(template(`<Img src={s} />\n<Img src={x} />`));
    await api.keep();
    await waitFor(() => expect(grabbed()).toBe(false));
  });

  it("ends a pick-up made while a move was out, when its reply can't be read", async () => {
    const api = await mount(template(LOOKALIKES));
    const release = api.hold();
    block(0).focus();
    key(" ");
    key("ArrowDown");
    key(" ");
    await flush();
    block(0).focus();
    key(" ");
    expect(grabbed()).toBe(true);
    api.garbleNextOp();
    await release();
    await waitFor(() => expect(grabbed()).toBe(false));
    key("ArrowDown");
    key(" ");
    await flush();
    expect(api.sent()).toHaveLength(1);
  });

  /** Moves "one" down, so that a draft is open. */
  async function openDraft() {
    const api = await mount();
    await keyMove("Text one");
    await landed();
    await waitFor(() => expect(shown()).toEqual(ONE_DOWN));
    // The move's own render is done, so a later one is the failed read's.
    await waitFor(() => expect(api.renders()).toBe(2));
    await flush();
    return api;
  }
  /** The canvas selects again once a render lands, even off the old tree. */
  async function canvasTakesClicks(api: Awaited<ReturnType<typeof mount>>) {
    const button = byTag(canvasTree(api.ms()), "Button").id;
    await waitFor(
      () => {
        clickCanvas(button);
        expect(screen.getByLabelText("Link")).toBeTruthy();
      },
      { timeout: 3000 }
    );
  }

  it.each([
    [409, /your last unsaved edits were dropped/],
    [404, /Couldn't reload the template/],
  ] as const)(
    "marks the outline and renders again when the template can't be read after a keep answers %d",
    async (status, notice) => {
      const api = await openDraft();
      api.failKeep(status);
      api.failTree(99);
      await api.keep();
      expect(screen.getByText(notice)).toBeTruthy();
      expect(tree().getAttribute("aria-disabled")).toBe("true");
      await canvasTakesClicks(api);
    }
  );

  it("renders again when the template can't be read after an undo finds the draft gone", async () => {
    const api = await openDraft();
    api.dropDraftOn("undo");
    api.failTree(99);
    cmdZ();
    await screen.findByText(/Couldn't reload the template/);
    await canvasTakesClicks(api);
  });

  it("renders again when the template can't be read after a reply that can't be read", async () => {
    const api = await openDraft();
    api.garbleNextOp();
    api.failTree(99);
    // Down, so the Button keeps the path the old tree names it by.
    await keyMove("Text two");
    await screen.findByText(/Couldn't reload the template/);
    await canvasTakesClicks(api);
  });

  it("says how to move a block with the keyboard", async () => {
    await mount();
    const id = tree().getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(id)?.textContent).toBe(
      "Press Space to pick up a block, arrow keys to move it, Space to drop it, Escape to cancel."
    );
  });

  it("takes no focus after the inspector's Move down", async () => {
    await mount();
    fireEvent.click(item("Text one"));
    const down = await screen.findByRole("button", { name: "Move down" });
    down.focus();
    fireEvent.click(down);
    await waitFor(() => expect(shown()).toEqual(ONE_DOWN));
    await landed();
    await flush();
    expect(tree().contains(document.activeElement)).toBe(false);
  });

  it("leaves focus on a control the person went to while the move was out", async () => {
    const api = await mount();
    const release = api.hold();
    await keyMove("Text one");
    const desktop = screen.getByRole("button", { name: "Desktop" });
    desktop.focus();
    await release();
    await landed();
    await waitFor(() => expect(selected()).toBe("Text one"));
    await flush();
    expect(document.activeElement).toBe(desktop);
  });
});
