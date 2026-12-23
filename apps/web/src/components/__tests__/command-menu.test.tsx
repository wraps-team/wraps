/**
 * @vitest-environment jsdom
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import {
  CommandMenu,
  CommandMenuEmpty,
  CommandMenuInput,
  CommandMenuItem,
  CommandMenuList,
} from "@wraps/ui/components/ui/command-menu";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(cleanup);

type Item = {
  value: string;
  label: string;
  keywords?: string[];
  disabled?: boolean;
};

const ITEMS: Item[] = [
  { value: "text", label: "Text" },
  { value: "heading", label: "Heading" },
  { value: "columns-2", label: "2 columns", keywords: ["columns-2"] },
];

/** The list highlights a command once its items have mounted. */
const settled = () => act(async () => {});

async function setup(items = ITEMS) {
  const onAction = vi.fn();
  render(
    <CommandMenu filter="startsWith" onAction={onAction}>
      <CommandMenuInput aria-label="Search blocks" />
      <CommandMenuList>
        {items.map((item) => (
          <CommandMenuItem
            disabled={item.disabled}
            key={item.value}
            keywords={item.keywords}
            label={item.label}
            value={item.value}
          >
            {item.label}
          </CommandMenuItem>
        ))}
      </CommandMenuList>
      <CommandMenuEmpty>No block matches</CommandMenuEmpty>
    </CommandMenu>
  );
  await settled();
  const search = screen.getByRole("combobox", { name: "Search blocks" });
  return {
    onAction,
    search,
    type: async (text: string) => {
      fireEvent.change(search, { target: { value: text } });
      await settled();
    },
    enter: () => fireEvent.keyDown(search, { key: "Enter" }),
    options: () => screen.queryAllByRole("option").map((o) => o.textContent),
  };
}

const actions = (onAction: ReturnType<typeof vi.fn>) =>
  onAction.mock.calls.map(([value]) => value);

describe("CommandMenu", () => {
  it("narrows the list to the labels that start with what is typed", async () => {
    const menu = await setup();
    expect(menu.options()).toEqual(["Text", "Heading", "2 columns"]);
    await menu.type("He");
    expect(menu.options()).toEqual(["Heading"]);
    // "ext" is inside "Text", not at its start.
    await menu.type("ext");
    expect(menu.options()).toEqual([]);
  });

  it("matches an item by a keyword", async () => {
    const menu = await setup();
    await menu.type("col");
    expect(menu.options()).toEqual(["2 columns"]);
  });

  it("runs the highlighted item on Enter", async () => {
    const menu = await setup();
    await menu.type("He");
    menu.enter();
    expect(actions(menu.onAction)).toEqual(["heading"]);
  });

  it("moves the highlight with the arrows", async () => {
    const menu = await setup();
    fireEvent.keyDown(menu.search, { key: "ArrowDown" });
    expect(
      screen
        .getByRole("option", { name: "Heading" })
        .hasAttribute("data-highlighted")
    ).toBe(true);
    menu.enter();
    expect(actions(menu.onAction)).toEqual(["heading"]);
  });

  it("runs a clicked item", async () => {
    const menu = await setup();
    fireEvent.click(screen.getByRole("option", { name: "2 columns" }));
    expect(actions(menu.onAction)).toEqual(["columns-2"]);
  });

  it("skips a disabled item", async () => {
    const menu = await setup([
      { value: "text", label: "Text", disabled: true },
      { value: "heading", label: "Heading" },
    ]);
    fireEvent.click(screen.getByRole("option", { name: "Text" }));
    expect(menu.onAction).not.toHaveBeenCalled();
    menu.enter();
    expect(actions(menu.onAction)).toEqual(["heading"]);
  });

  it("says so when nothing matches", async () => {
    const menu = await setup();
    expect(screen.queryByText("No block matches")).toBeNull();
    await menu.type("zzz");
    expect(screen.getByText("No block matches")).toBeTruthy();
    menu.enter();
    expect(menu.onAction).not.toHaveBeenCalled();
  });
});
