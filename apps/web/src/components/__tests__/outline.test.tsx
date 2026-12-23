/**
 * @vitest-environment jsdom
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  Outline,
  OutlineItem,
  type OutlineMove,
  type OutlineRow,
} from "@wraps/ui/components/ui/outline";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

const rows = (...list: [string, number][]): OutlineRow[] =>
  list.map(([key, depth]) => ({ key, depth }));

const ROWS = rows(["Body", 0], ["Apple", 1], ["Banana", 1], ["Cherry", 1]);
const START = ["Body", "Apple", "Banana", "Cherry"];
const MOVED = ["Body", "Banana", "Apple", "Cherry"];

const labelsOf = (list: OutlineRow[]) =>
  Object.fromEntries(list.map((r) => [r.key, r.key]));

type Props = {
  list?: OutlineRow[];
  value?: string | null;
  onValueChange?: (key: string) => void;
  onMove?: (move: OutlineMove) => boolean | Promise<boolean>;
};

function ui({
  list = ROWS,
  value = null,
  onValueChange = () => undefined,
  onMove = () => true,
}: Props) {
  return (
    <>
      <Outline
        aria-label="Outline"
        labels={labelsOf(list)}
        onMove={onMove}
        onValueChange={onValueChange}
        pinned={(key) => key === "Body"}
        rows={list}
        value={value}
      >
        {(order) =>
          order.map((row) => (
            <OutlineItem depth={row.depth} key={row.key} value={row.key}>
              {row.key}
            </OutlineItem>
          ))
        }
      </Outline>
      <button type="button">Elsewhere</button>
      <iframe title="Frame" />
    </>
  );
}

const item = (name: string) => screen.getByRole("treeitem", { name });
const shown = () => screen.getAllByRole("treeitem").map((el) => el.textContent);
const press = (name: string, key: string) =>
  fireEvent.keyDown(item(name), { key });

/** Space on `name`, one step down, Space. */
function moveDown(name: string) {
  item(name).focus();
  press(name, " ");
  press(name, "ArrowDown");
  press(name, " ");
}

const grabbed = () =>
  screen.getAllByRole("treeitem").filter((el) => el.dataset.grabbed === "");

/** Picks `name` up and moves it one step down. */
async function lift(name: string) {
  item(name).focus();
  press(name, " ");
  press(name, "ArrowDown");
  await flush();
}

/** Types into whatever has focus, a key at a time. */
function type(text: string) {
  for (const key of text) {
    fireEvent.keyDown(document.activeElement as Element, { key });
    fireEvent.keyUp(document.activeElement as Element, { key });
  }
}

/** A promise the test settles. */
function deferred() {
  let resolve!: (ok: boolean) => void;
  const promise = new Promise<boolean>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Past the SDK's microtask and timeout work. */
const flush = () =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve)));

describe("Outline", () => {
  it("is a tree of rows with their level and the selected one", () => {
    render(ui({ value: "Banana" }));
    expect(screen.getByRole("tree", { name: "Outline" })).toBeTruthy();
    expect(shown()).toEqual(START);
    expect(item("Body").getAttribute("aria-level")).toBe("1");
    expect(item("Banana").getAttribute("aria-level")).toBe("2");
    expect(item("Banana").getAttribute("aria-selected")).toBe("true");
    expect(item("Apple").getAttribute("aria-selected")).toBe("false");
  });

  it("selects on a click and as the arrows move", async () => {
    const onValueChange = vi.fn();
    render(ui({ onValueChange }));
    fireEvent.click(item("Banana"));
    expect(onValueChange).toHaveBeenLastCalledWith("Banana");

    item("Banana").focus();
    press("Banana", "ArrowDown");
    await flush();
    expect(onValueChange).toHaveBeenLastCalledWith("Cherry");
    expect(document.activeElement).toBe(item("Cherry"));

    press("Cherry", "ArrowLeft");
    await flush();
    expect(onValueChange).toHaveBeenLastCalledWith("Body");
  });

  it("focuses and selects the row typed", async () => {
    const onValueChange = vi.fn();
    render(ui({ onValueChange }));
    item("Apple").focus();
    press("Apple", "c");
    await flush();
    expect(document.activeElement).toBe(item("Cherry"));
    expect(onValueChange).toHaveBeenLastCalledWith("Cherry");
  });

  it("moves a row with Space, an arrow and Space", async () => {
    const onMove = vi.fn(() => true);
    render(ui({ onMove }));
    moveDown("Apple");
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onMove).toHaveBeenCalledWith({
      key: "Apple",
      parent: "Body",
      rows: rows(["Body", 0], ["Banana", 1], ["Apple", 1], ["Cherry", 1]),
      reason: "move-key",
    });
    await flush();
    expect(shown()).toEqual(MOVED);
    expect(document.activeElement).toBe(item("Apple"));
  });

  it("puts the row back on Escape, asking for nothing", async () => {
    const onMove = vi.fn(() => true);
    render(ui({ onMove }));
    item("Apple").focus();
    press("Apple", " ");
    press("Apple", "ArrowDown");
    await waitFor(() => expect(shown()).toEqual(MOVED));
    press("Apple", "Escape");
    await flush();
    expect(onMove).not.toHaveBeenCalled();
    expect(shown()).toEqual(START);
  });

  it("never picks up a pinned row", async () => {
    const onMove = vi.fn(() => true);
    render(ui({ onMove }));
    item("Body").focus();
    press("Body", " ");
    expect(item("Body").hasAttribute("data-grabbed")).toBe(false);
    press("Body", "ArrowDown");
    press("Body", " ");
    await flush();
    expect(onMove).not.toHaveBeenCalled();
    expect(shown()).toEqual(START);
  });

  it("leaves the order when the move is refused at once", async () => {
    const onMove = vi.fn(() => false);
    render(ui({ onMove }));
    moveDown("Apple");
    await flush();
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(shown()).toEqual(START);
    expect(document.activeElement).toBe(item("Apple"));
  });

  it("shows the move while it is out, and puts the rows back if it fails", async () => {
    const move = deferred();
    render(ui({ onMove: () => move.promise }));
    moveDown("Apple");
    await flush();
    expect(shown()).toEqual(MOVED);
    await act(async () => move.resolve(false));
    await flush();
    expect(shown()).toEqual(START);
    expect(document.activeElement).toBe(item("Apple"));
  });

  it("keeps the moved order when rendered again with the same rows", async () => {
    const move = deferred();
    const onMove = () => move.promise;
    const view = render(ui({ onMove }));
    moveDown("Apple");
    await flush();
    view.rerender(ui({ onMove, value: "Apple" }));
    await flush();
    expect(shown()).toEqual(MOVED);
    expect(item("Apple").getAttribute("aria-selected")).toBe("true");
  });

  it("takes new rows over the moved order, and a late refusal leaves them", async () => {
    const move = deferred();
    const onMove = () => move.promise;
    const view = render(ui({ onMove }));
    moveDown("Apple");
    await flush();
    const newer = rows(["Body", 0], ["Cherry", 1], ["Banana", 1]);
    view.rerender(ui({ onMove, list: newer }));
    await flush();
    expect(shown()).toEqual(["Body", "Cherry", "Banana"]);
    await act(async () => move.resolve(false));
    await flush();
    expect(shown()).toEqual(["Body", "Cherry", "Banana"]);
  });

  it("refuses a second move while the first is out, keeping the first", async () => {
    const move = deferred();
    const onMove = vi.fn(() => move.promise);
    render(ui({ onMove }));
    moveDown("Apple");
    await flush();
    moveDown("Banana");
    await flush();
    expect(onMove).toHaveBeenCalledTimes(1);
    expect(shown()).toEqual(MOVED);

    await act(async () => move.resolve(true));
    await flush();
    moveDown("Banana");
    await flush();
    expect(onMove).toHaveBeenCalledTimes(2);
  });

  it("an older move's refusal leaves a newer one alone", async () => {
    const first = deferred();
    const second = deferred();
    const onMove = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const view = render(ui({ onMove }));
    moveDown("Apple");
    await flush();
    // The tree changed before the first move settled.
    const newer = [...ROWS];
    view.rerender(ui({ onMove, list: newer }));
    await flush();
    moveDown("Banana");
    await flush();
    const afterSecond = ["Body", "Apple", "Cherry", "Banana"];
    expect(shown()).toEqual(afterSecond);
    await act(async () => first.resolve(false));
    await flush();
    expect(shown()).toEqual(afterSecond);
  });

  it("gives focus to the selected row when new rows remove the focused one", async () => {
    const view = render(ui({ value: "Apple" }));
    item("Apple").focus();
    const renamed = rows(["Body", 0], ["Banana", 1], ["Date", 1]);
    view.rerender(ui({ list: renamed, value: "Date" }));
    await flush();
    expect(document.activeElement).toBe(item("Date"));
  });

  it("takes no focus from another control when the rows change", async () => {
    const view = render(ui({ value: "Apple" }));
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    item("Apple").focus();
    elsewhere.focus();
    const renamed = rows(["Body", 0], ["Date", 1]);
    view.rerender(ui({ list: renamed, value: "Date" }));
    await flush();
    expect(document.activeElement).toBe(elsewhere);
  });

  it("puts a picked-up row back when focus goes to another control", async () => {
    const onMove = vi.fn(() => true);
    render(ui({ onMove }));
    await lift("Apple");
    expect(shown()).toEqual(MOVED);
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    act(() => elsewhere.focus());
    await flush();
    expect(shown()).toEqual(START);
    expect(grabbed()).toEqual([]);
    expect(document.activeElement).toBe(elsewhere);
    moveDown("Banana");
    await flush();
    expect(onMove).toHaveBeenCalledTimes(1);
  });

  it("puts it back when focus goes into a frame", async () => {
    render(ui({}));
    await lift("Apple");
    const frame = screen.getByTitle("Frame");
    act(() => frame.focus());
    await flush();
    expect(shown()).toEqual(START);
    expect(document.activeElement).toBe(frame);
  });

  it("puts it back when the row just loses focus, and leaves focus there", async () => {
    render(ui({}));
    await lift("Apple");
    act(() => item("Apple").blur());
    await flush();
    expect(shown()).toEqual(START);
    expect(document.activeElement).toBe(document.body);
  });

  it("keeps the row picked up when its move in the page blurs it for a moment", async () => {
    render(ui({}));
    await lift("Apple");
    act(() => {
      item("Apple").blur();
      item("Apple").focus();
    });
    await flush();
    expect(grabbed()).toEqual([item("Apple")]);
    expect(shown()).toEqual(MOVED);
  });

  it("puts it back on a press of another row, so Enter there moves nothing else", async () => {
    const onMove = vi.fn(() => true);
    render(ui({ onMove }));
    await lift("Apple");
    fireEvent.pointerDown(item("Cherry"), { button: 0 });
    fireEvent.click(item("Cherry"));
    await flush();
    expect(shown()).toEqual(START);
    expect(grabbed()).toEqual([]);
    act(() => item("Cherry").focus());
    press("Cherry", "Enter");
    await flush();
    expect(onMove).not.toHaveBeenCalled();
    expect(grabbed()).toEqual([item("Cherry")]);
  });

  it("says nothing about a pick-up after it has left the page", async () => {
    const view = render(ui({}));
    await lift("Apple");
    // Focus leaves and the tree goes before the put-back looks.
    act(() => item("Apple").blur());
    view.unmount();
    await flush();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(document.body.textContent).not.toContain("back to");
  });

  it("lets a typed name hold a space, picking nothing up", async () => {
    const onMove = vi.fn(() => true);
    const onValueChange = vi.fn();
    const list = rows(
      ["Body", 0],
      ["Apple", 1],
      ["Banana cake", 1],
      ["Banana split", 1]
    );
    render(ui({ list, onMove, onValueChange }));
    act(() => item("Apple").focus());
    type("banana split");
    await flush();
    expect(grabbed()).toEqual([]);
    expect(document.activeElement).toBe(item("Banana split"));
    expect(onValueChange).toHaveBeenLastCalledWith("Banana split");
    expect(onMove).not.toHaveBeenCalled();
  });

  it("drops a picked-up row on Space, even just after typing", async () => {
    const onMove = vi.fn(() => true);
    render(ui({ onMove }));
    act(() => item("Banana").focus());
    type("a");
    await flush();
    press("Apple", "Enter");
    press("Apple", "ArrowDown");
    press("Apple", " ");
    await flush();
    expect(onMove).toHaveBeenCalledTimes(1);
  });

  it("keeps the panel still on a space that matches no name", () => {
    render(ui({}));
    act(() => item("Apple").focus());
    type("q");
    expect(
      fireEvent.keyDown(document.activeElement as Element, { key: " " })
    ).toBe(false);
    expect(grabbed()).toEqual([]);
  });
});
