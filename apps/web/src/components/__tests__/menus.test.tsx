/**
 * Menu primitives (dropdown-menu, context-menu, menubar, navigation-menu).
 *
 * These pin what users of the wrappers can observe: roles, selecting by mouse
 * and keyboard, which items keep the menu open, that a menu inside a form
 * never submits it, and the HTML a server renders for a trigger that is not a
 * button. They do not look at which library renders the menus.
 *
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Button } from "@wraps/ui/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@wraps/ui/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@wraps/ui/components/ui/dropdown-menu";
import {
  Menubar,
  MenubarContent,
  MenubarItem,
  MenubarMenu,
  MenubarTrigger,
} from "@wraps/ui/components/ui/menubar";
import {
  NavigationMenu,
  NavigationMenuContent,
  NavigationMenuItem,
  NavigationMenuLink,
  NavigationMenuList,
  NavigationMenuTrigger,
} from "@wraps/ui/components/ui/navigation-menu";
import { type ComponentProps, type ReactElement, useState } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button as AppButton } from "@/components/ui/button";

class ResizeObserverStub {
  observe() {
    // no-op
  }
  unobserve() {
    // no-op
  }
  disconnect() {
    // no-op
  }
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {
    // no-op
  };
}

afterEach(() => {
  cleanup();
});

function BasicMenu({
  onProfile,
  onDisabled,
  onKeepOpen,
}: {
  onProfile?: () => void;
  onDisabled?: () => void;
  onKeepOpen?: (event: Event) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button>Actions</Button>} />
      <DropdownMenuContent>
        <DropdownMenuLabel>My account</DropdownMenuLabel>
        <DropdownMenuItem onSelect={onProfile}>Profile</DropdownMenuItem>
        <DropdownMenuItem disabled onSelect={onDisabled}>
          Archive
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onKeepOpen}>Copy</DropdownMenuItem>
        <DropdownMenuItem render={<a href="/settings" />}>
          Settings
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

async function openMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Actions" }));
  return screen.findByRole("menu");
}

describe("DropdownMenu", () => {
  it("opens as a menu from the trigger and lists its items", async () => {
    const user = userEvent.setup();
    render(<BasicMenu />);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    await openMenu(user);

    expect(screen.getByRole("menuitem", { name: "Profile" })).toBeVisible();
    expect(screen.getByText("My account")).toBeVisible();
  });

  it("runs onSelect and closes the menu when an item is clicked", async () => {
    const user = userEvent.setup();
    const onProfile = vi.fn();
    render(<BasicMenu onProfile={onProfile} />);
    await openMenu(user);

    await user.click(screen.getByRole("menuitem", { name: "Profile" }));

    expect(onProfile).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    );
  });

  it("selects the focused item with Enter and closes", async () => {
    const user = userEvent.setup();
    const onProfile = vi.fn();
    render(<BasicMenu onProfile={onProfile} />);
    screen.getByRole("button", { name: "Actions" }).focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");

    await user.keyboard("{Enter}");

    expect(onProfile).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    );
  });

  it("selects the focused item with Space and closes", async () => {
    const user = userEvent.setup();
    const onProfile = vi.fn();
    render(<BasicMenu onProfile={onProfile} />);
    screen.getByRole("button", { name: "Actions" }).focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");

    await user.keyboard(" ");

    expect(onProfile).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    );
  });

  it("is modal by default: the page behind is inert and scroll is locked", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <p data-testid="page">Behind</p>
        <BasicMenu />
      </div>
    );
    await openMenu(user);

    // The lock lands after the menu's first paint, a frame after it appears.
    await waitFor(() => {
      expect(document.documentElement.style.overflow).toBe("hidden");
      expect(
        (screen.getByTestId("page") as HTMLElement & { inert?: boolean }).inert
      ).toBe(true);
    });
  });

  it("lets a caller opt out of modal", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <p data-testid="page">Behind</p>
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger render={<Button>Actions</Button>} />
          <DropdownMenuContent>
            <DropdownMenuItem>One</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
    await openMenu(user);
    // Past the frame in which a modal menu would have locked the page.
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(document.documentElement.style.overflow).not.toBe("hidden");
    expect(
      (screen.getByTestId("page") as HTMLElement & { inert?: boolean }).inert
    ).not.toBe(true);
  });

  it("closes the menu when a link item is clicked", async () => {
    const user = userEvent.setup();
    render(<BasicMenu />);
    await openMenu(user);

    await user.click(screen.getByRole("menuitem", { name: "Settings" }));

    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    );
  });

  it("runs and closes a client-side link item, which cancels the click after our handler", async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const onSelect = vi.fn();
    // Next's <Link> calls the onClick it is handed, then cancels the click
    // and navigates on the client.
    function ClientLink({ onClick, ...props }: ComponentProps<"a">) {
      return (
        <a
          {...props}
          onClick={(event) => {
            onClick?.(event);
            event.preventDefault();
            onNavigate();
          }}
        />
      );
    }
    render(
      <table>
        <tbody>
          <tr onClick={() => onSelect("row")}>
            <td>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button onClick={(event) => event.stopPropagation()}>
                      Actions
                    </Button>
                  }
                />
                <DropdownMenuContent>
                  <DropdownMenuItem
                    onSelect={() => onSelect("item")}
                    render={<ClientLink href="/docs" />}
                  >
                    Docs
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </td>
          </tr>
        </tbody>
      </table>
    );
    await openMenu(user);

    await user.click(screen.getByRole("menuitem", { name: "Docs" }));

    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls).toEqual([["item"]]);
    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    );
  });

  it("runs a plain link item on click and on Enter", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button>Actions</Button>} />
        <DropdownMenuContent>
          <DropdownMenuItem onSelect={onSelect} render={<a href="#docs" />}>
            Docs
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );

    await openMenu(user);
    await user.click(screen.getByRole("menuitem", { name: "Docs" }));
    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    );
    expect(onSelect).toHaveBeenCalledTimes(1);

    screen.getByRole("button", { name: "Actions" }).focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    );
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  it("does not pass an item's click or Enter on to a clickable row around the menu", async () => {
    const user = userEvent.setup();
    const onRow = vi.fn();
    const onEdit = vi.fn();
    render(
      <table>
        <tbody>
          <tr onClick={onRow}>
            <td>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button onClick={(event) => event.stopPropagation()}>
                      Actions
                    </Button>
                  }
                />
                <DropdownMenuContent>
                  <DropdownMenuItem onSelect={onEdit}>Edit</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </td>
          </tr>
        </tbody>
      </table>
    );

    await openMenu(user);
    await user.click(screen.getByRole("menuitem", { name: "Edit" }));
    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    );

    screen.getByRole("button", { name: "Actions" }).focus();
    await user.keyboard("{Enter}");
    await screen.findByRole("menu");
    await user.keyboard("{Enter}");

    expect(onEdit).toHaveBeenCalledTimes(2);
    expect(onRow).not.toHaveBeenCalled();
  });

  it("still runs a caller's own onClick on the content", async () => {
    const user = userEvent.setup();
    const onContentClick = vi.fn();
    render(
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button>Actions</Button>} />
        <DropdownMenuContent onClick={onContentClick}>
          <DropdownMenuItem>Edit</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
    await openMenu(user);

    await user.click(screen.getByRole("menuitem", { name: "Edit" }));

    expect(onContentClick).toHaveBeenCalledTimes(1);
  });

  it("keeps the menu open when onSelect calls preventDefault", async () => {
    const user = userEvent.setup();
    const onKeepOpen = vi.fn((event: Event) => event.preventDefault());
    render(<BasicMenu onKeepOpen={onKeepOpen} />);
    await openMenu(user);

    await user.click(screen.getByRole("menuitem", { name: "Copy" }));

    expect(onKeepOpen).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("menu")).toBeVisible();
  });

  it("does not run a disabled item or close the menu on click or Enter", async () => {
    const user = userEvent.setup();
    const onDisabled = vi.fn();
    render(<BasicMenu onDisabled={onDisabled} />);
    await openMenu(user);
    const item = screen.getByRole("menuitem", { name: "Archive" });
    expect(item).toHaveAttribute("aria-disabled", "true");

    await user.click(item);
    expect(onDisabled).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeVisible();

    // UI SDK keeps disabled items focusable (WAI-ARIA menu pattern), so the
    // keyboard can reach it; Enter on it must still do nothing.
    item.focus();
    await user.keyboard("{Enter}");
    expect(onDisabled).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeVisible();
  });

  it("closes on Escape and returns focus to the trigger", async () => {
    const user = userEvent.setup();
    render(<BasicMenu />);
    const trigger = screen.getByRole("button", { name: "Actions" });
    await openMenu(user);

    await user.keyboard("{Escape}");

    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    );
    expect(trigger).toHaveFocus();
  });

  it("moves between items with the arrow keys and jumps by typeahead", async () => {
    const user = userEvent.setup();
    render(<BasicMenu />);
    await openMenu(user);

    await user.keyboard("{ArrowDown}");
    const focused = document.activeElement as HTMLElement;
    expect(focused).toHaveAttribute("role", "menuitem");

    await user.keyboard("c");
    await waitFor(() =>
      expect(screen.getByRole("menuitem", { name: "Copy" })).toHaveFocus()
    );
  });

  it("keeps a render link item a real link", async () => {
    const user = userEvent.setup();
    render(<BasicMenu />);
    await openMenu(user);

    const link = screen.getByRole("menuitem", { name: "Settings" });
    expect(link.tagName).toBe("A");
    expect(link).toHaveAttribute("href", "/settings");
  });

  it("checkbox and radio items report changes and close the menu, as before", async () => {
    const user = userEvent.setup();
    const onChecked = vi.fn();
    const onRadio = vi.fn();
    function Example() {
      const [value, setValue] = useState("a");
      return (
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button>Actions</Button>} />
          <DropdownMenuContent>
            <DropdownMenuCheckboxItem
              checked={false}
              onCheckedChange={onChecked}
            >
              Toolbar
            </DropdownMenuCheckboxItem>
            <DropdownMenuRadioGroup
              onValueChange={(v) => {
                onRadio(v);
                setValue(v);
              }}
              value={value}
            >
              <DropdownMenuRadioItem value="a">Alpha</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="b">Beta</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      );
    }
    render(<Example />);
    await openMenu(user);
    expect(screen.getByRole("menuitemradio", { name: "Alpha" })).toBeChecked();

    await user.click(screen.getByRole("menuitemcheckbox", { name: "Toolbar" }));
    expect(onChecked).toHaveBeenCalledWith(true, expect.anything());
    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    );

    await openMenu(user);
    await user.click(screen.getByRole("menuitemradio", { name: "Beta" }));
    expect(onRadio).toHaveBeenCalledWith("b");
    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument()
    );
  });

  it("opens a submenu with ArrowRight", async () => {
    const user = userEvent.setup();
    render(
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button>Actions</Button>} />
        <DropdownMenuContent>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>More</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem>Nested</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>
    );
    await openMenu(user);
    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("menuitem", { name: "More" })).toHaveFocus();

    await user.keyboard("{ArrowRight}");

    expect(
      await screen.findByRole("menuitem", { name: "Nested" })
    ).toBeVisible();
  });

  it("renders a label that sits outside any group", async () => {
    const user = userEvent.setup();
    render(<BasicMenu />);
    await openMenu(user);
    expect(screen.getByText("My account")).toHaveAttribute(
      "data-slot",
      "dropdown-menu-label"
    );
  });

  it("does not submit a surrounding form when a trigger or item is pressed", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn((e: { preventDefault: () => void }) =>
      e.preventDefault()
    );
    const onProfile = vi.fn();
    render(
      <form onSubmit={onSubmit}>
        <BasicMenu onProfile={onProfile} />
      </form>
    );
    await openMenu(user);
    expect(screen.getByRole("menu").closest("form")).toBeNull();

    await user.click(screen.getByRole("menuitem", { name: "Profile" }));

    expect(onProfile).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("DropdownMenuTrigger server HTML", () => {
  const triggers: [string, ReactElement][] = [
    ["span", <span id="t" />],
    ["a", <a href="/x" id="t" />],
  ];

  for (const [name, element] of triggers) {
    it(`puts no type or disabled on a ${name} render target`, () => {
      const html = renderToString(
        <DropdownMenu>
          <DropdownMenuTrigger render={element}>Open</DropdownMenuTrigger>
        </DropdownMenu>
      );
      const tag = html.match(/<(span|a)\b[^>]*id="t"[^>]*>/)?.[0] ?? "";
      expect(tag).not.toBe("");
      expect(tag).not.toMatch(/\btype=/);
      expect(tag).not.toMatch(/\bdisabled\b/);
      expect(tag).not.toMatch(/role="button"/);
    });
  }

  it.each([
    ["package Button", <Button id="t" />],
    ["app Button", <AppButton id="t" />],
  ])("keeps type=button on a %s render target", (_name, element) => {
    const html = renderToString(
      <DropdownMenu>
        <DropdownMenuTrigger render={element}>Open</DropdownMenuTrigger>
      </DropdownMenu>
    );
    expect(html.match(/<button\b[^>]*id="t"[^>]*>/)?.[0]).toMatch(
      /type="button"/
    );
  });
});

describe("ContextMenu", () => {
  it("opens on right-click and selects an item", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <ContextMenu>
        <ContextMenuTrigger>
          <div>Right-click area</div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onSelect={onSelect}>Rename</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    );

    await user.pointer({
      keys: "[MouseRight]",
      target: screen.getByText("Right-click area"),
    });
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));

    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("is modal by default: the page behind is inert and scroll is locked", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <p data-testid="page">Behind</p>
        <ContextMenu>
          <ContextMenuTrigger>
            <div>Right-click area</div>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem>Rename</ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      </div>
    );

    await user.pointer({
      keys: "[MouseRight]",
      target: screen.getByText("Right-click area"),
    });
    await screen.findByRole("menu");

    // The lock lands after the menu's first paint, a frame after it appears.
    await waitFor(() => {
      expect(document.documentElement.style.overflow).toBe("hidden");
      expect(
        (screen.getByTestId("page") as HTMLElement & { inert?: boolean }).inert
      ).toBe(true);
    });
  });

  it("does not pass an item's click on to a clickable element around it", async () => {
    const user = userEvent.setup();
    const onCard = vi.fn();
    const onSelect = vi.fn();
    render(
      <table>
        <tbody>
          <tr onClick={onCard}>
            <td>
              <ContextMenu>
                <ContextMenuTrigger>
                  <div>Right-click area</div>
                </ContextMenuTrigger>
                <ContextMenuContent>
                  <ContextMenuItem onSelect={onSelect}>Rename</ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            </td>
          </tr>
        </tbody>
      </table>
    );

    await user.pointer({
      keys: "[MouseRight]",
      target: screen.getByText("Right-click area"),
    });
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onCard).not.toHaveBeenCalled();
  });
});

describe("Menubar", () => {
  it("opens a menu from its trigger and selects an item", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <Menubar aria-label="Application">
        <MenubarMenu>
          <MenubarTrigger>File</MenubarTrigger>
          <MenubarContent>
            <MenubarItem onSelect={onSelect}>New</MenubarItem>
          </MenubarContent>
        </MenubarMenu>
      </Menubar>
    );

    await user.click(screen.getByRole("menuitem", { name: "File" }));
    await user.click(await screen.findByRole("menuitem", { name: "New" }));

    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});

describe("NavigationMenu", () => {
  it("opens an item's content and keeps render links as links", async () => {
    const user = userEvent.setup();
    render(
      <NavigationMenu>
        <NavigationMenuList>
          <NavigationMenuItem>
            <NavigationMenuTrigger>Product</NavigationMenuTrigger>
            <NavigationMenuContent>
              <NavigationMenuLink render={<a href="/pricing" />}>
                Pricing
              </NavigationMenuLink>
            </NavigationMenuContent>
          </NavigationMenuItem>
        </NavigationMenuList>
      </NavigationMenu>
    );

    await user.click(screen.getByRole("button", { name: /Product/ }));

    const link = await screen.findByRole("link", { name: "Pricing" });
    expect(link).toHaveAttribute("href", "/pricing");
    expect(link).not.toHaveAttribute("type");
  });

  it("server-renders a link render target without type or button role", () => {
    const html = renderToString(
      <NavigationMenu>
        <NavigationMenuList>
          <NavigationMenuItem>
            <NavigationMenuLink render={<a href="/pricing" id="l" />}>
              Pricing
            </NavigationMenuLink>
          </NavigationMenuItem>
        </NavigationMenuList>
      </NavigationMenu>
    );
    const tag = html.match(/<a\b[^>]*id="l"[^>]*>/)?.[0] ?? "";
    expect(tag).not.toBe("");
    expect(tag).not.toMatch(/\btype=/);
    expect(tag).not.toMatch(/role="button"/);
  });
});

describe("NavigationMenuTrigger and MenubarTrigger server HTML", () => {
  it("puts no type on an anchor render target of NavigationMenuTrigger", () => {
    const html = renderToString(
      <NavigationMenu>
        <NavigationMenuList>
          <NavigationMenuItem>
            <NavigationMenuTrigger render={<a href="/x" id="t" />}>
              Docs
            </NavigationMenuTrigger>
          </NavigationMenuItem>
        </NavigationMenuList>
      </NavigationMenu>
    );
    const tag = html.match(/<a\b[^>]*id="t"[^>]*>/)?.[0] ?? "";
    expect(tag).not.toBe("");
    expect(tag).not.toMatch(/\btype=/);
    expect(tag).toMatch(/data-slot="navigation-menu-trigger"/);
  });

  it("keeps type=button on the default NavigationMenuTrigger", () => {
    const html = renderToString(
      <NavigationMenu>
        <NavigationMenuList>
          <NavigationMenuItem>
            <NavigationMenuTrigger>Docs</NavigationMenuTrigger>
          </NavigationMenuItem>
        </NavigationMenuList>
      </NavigationMenu>
    );
    expect(html.match(/<button\b[^>]*>/)?.[0]).toMatch(/type="button"/);
  });

  it("puts no type on an anchor render target of MenubarTrigger", () => {
    const html = renderToString(
      <Menubar>
        <MenubarMenu>
          <MenubarTrigger render={<a href="/x" id="t" />}>File</MenubarTrigger>
        </MenubarMenu>
      </Menubar>
    );
    const tag = html.match(/<a\b[^>]*id="t"[^>]*>/)?.[0] ?? "";
    expect(tag).not.toBe("");
    expect(tag).not.toMatch(/\btype=/);
  });
});
