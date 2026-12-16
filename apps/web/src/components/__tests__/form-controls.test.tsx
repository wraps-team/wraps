/**
 * Form controls (select, radio-group, tabs, toggle, toggle-group, accordion,
 * collapsible).
 *
 * These pin what users of the wrappers can observe: roles and ARIA state,
 * choosing by mouse and keyboard, the string values callers receive, that a
 * control inside a form never submits it, that a click inside a popup does not
 * reach the row it sits in, and the HTML a server renders for a trigger that is
 * not a button. They do not look at which library renders the controls.
 *
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { useForm } from "@tanstack/react-form";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@wraps/ui/components/ui/accordion";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@wraps/ui/components/ui/collapsible";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@wraps/ui/components/ui/dialog";
import {
  RadioGroup,
  RadioGroupItem,
} from "@wraps/ui/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@wraps/ui/components/ui/select";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@wraps/ui/components/ui/tabs";
import { Toggle } from "@wraps/ui/components/ui/toggle";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@wraps/ui/components/ui/toggle-group";
import { useState } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button } from "@/components/ui/button";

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

function PlanSelect({
  value,
  onValueChange,
  name,
}: {
  value?: string;
  onValueChange?: (value: string) => void;
  name?: string;
}) {
  return (
    <Select name={name} onValueChange={onValueChange} value={value}>
      <SelectTrigger aria-label="Plan">
        <SelectValue placeholder="Pick a plan" />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="free">Free</SelectItem>
        <SelectItem value="pro">Pro</SelectItem>
        <SelectItem value="team">Team</SelectItem>
      </SelectContent>
    </Select>
  );
}

describe("Select", () => {
  it("shows the placeholder for the empty string and the label for a value", async () => {
    const { rerender } = render(<PlanSelect value="" />);
    expect(screen.getByRole("combobox", { name: "Plan" })).toHaveTextContent(
      "Pick a plan"
    );
    rerender(<PlanSelect value="pro" />);
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "Plan" })).toHaveTextContent(
        "Pro"
      )
    );
  });

  it("gives the chosen value to onValueChange as a string, by mouse", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(<PlanSelect onValueChange={onValueChange} />);
    await user.click(screen.getByRole("combobox", { name: "Plan" }));
    await user.click(await screen.findByRole("option", { name: "Pro" }));
    expect(onValueChange).toHaveBeenCalledTimes(1);
    expect(onValueChange.mock.calls[0]?.[0]).toBe("pro");
  });

  it.each([
    ["Enter", "{Enter}"],
    ["Space", " "],
  ])("chooses the highlighted item with %s", async (_name, key) => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(<PlanSelect onValueChange={onValueChange} />);
    screen.getByRole("combobox", { name: "Plan" }).focus();
    await user.keyboard("{ArrowDown}");
    await screen.findByRole("option", { name: "Free" });
    await user.keyboard("{ArrowDown}");
    await user.keyboard(key);
    await waitFor(() => expect(onValueChange).toHaveBeenCalled());
    expect(onValueChange.mock.calls[0]?.[0]).toBe("pro");
  });

  it("closes with Escape and keeps the value", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(<PlanSelect onValueChange={onValueChange} value="free" />);
    await user.click(screen.getByRole("combobox", { name: "Plan" }));
    await screen.findByRole("option", { name: "Pro" });
    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("option", { name: "Pro" })).toBeNull()
    );
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it("submits the chosen value under its name, and a reset gives onValueChange an empty string", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    const { container } = render(
      <form>
        <PlanSelect name="plan" onValueChange={onValueChange} />
        <button type="reset">Reset</button>
      </form>
    );
    const data = () =>
      new FormData(container.querySelector("form") as HTMLFormElement);
    await user.click(screen.getByRole("combobox", { name: "Plan" }));
    await user.click(await screen.findByRole("option", { name: "Team" }));
    expect(data().get("plan")).toBe("team");
    await user.click(screen.getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(onValueChange.mock.calls.at(-1)?.[0]).toBe(""));
  });

  it("does not submit a surrounding form when an item is chosen", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn((event: { preventDefault: () => void }) =>
      event.preventDefault()
    );
    const { container } = render(
      <form onSubmit={onSubmit}>
        <PlanSelect />
      </form>
    );
    await user.click(screen.getByRole("combobox", { name: "Plan" }));
    const listbox = await screen.findByRole("listbox");
    // The open list renders outside the form, so it inherits neither the form
    // nor its ancestors' styles.
    expect(container.querySelector("form")).not.toContainElement(listbox);
    await user.click(await screen.findByRole("option", { name: "Pro" }));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("keeps a click in the popup from reaching a clickable ancestor", async () => {
    const user = userEvent.setup();
    const onRowClick = vi.fn();
    render(
      // biome-ignore lint/a11y/noStaticElementInteractions: the row stands in for a clickable table row
      // biome-ignore lint/a11y/useKeyWithClickEvents: test double
      <div onClick={onRowClick}>
        <PlanSelect />
      </div>
    );
    await user.click(screen.getByRole("combobox", { name: "Plan" }));
    onRowClick.mockClear();
    await user.click(await screen.findByRole("option", { name: "Pro" }));
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it("shows nothing, not the raw value, when no item matches", async () => {
    const { rerender } = render(<PlanSelect value="gone-account" />);
    const trigger = screen.getByRole("combobox", { name: "Plan" });
    // Radix showed the placeholder only for an empty value, and nothing for a
    // value no item declares.
    await waitFor(() => expect(trigger).toHaveTextContent(""));
    expect(trigger).not.toHaveTextContent("gone-account");
    expect(trigger).not.toHaveTextContent("Pick a plan");
    rerender(<PlanSelect value="team" />);
    await waitFor(() => expect(trigger).toHaveTextContent("Team"));
  });

  it("still shows the label when a helper component renders the items", async () => {
    function Options() {
      return (
        <>
          <SelectItem value="a">Alpha</SelectItem>
          <SelectItem value="b">Beta</SelectItem>
        </>
      );
    }
    render(
      <Select value="b">
        <SelectTrigger aria-label="Letter">
          <SelectValue placeholder="Pick" />
        </SelectTrigger>
        <SelectContent>
          <Options />
        </SelectContent>
      </Select>
    );
    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Letter" })
      ).toHaveTextContent("Beta")
    );
  });

  it("shows the label when a helper item mounts late and its label equals its value", async () => {
    function Options() {
      return (
        <>
          <SelectItem value="10">10</SelectItem>
          <SelectItem value="25">25</SelectItem>
        </>
      );
    }
    render(
      <Select value="25">
        <SelectTrigger aria-label="Page size">
          <SelectValue placeholder="Size" />
        </SelectTrigger>
        <SelectContent>
          <Options />
        </SelectContent>
      </Select>
    );
    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Page size" })
      ).toHaveTextContent("25")
    );
  });

  it("works inside a dialog: picks by mouse and by keyboard, and Escape closes only the list", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(
      <Dialog defaultOpen>
        <DialogContent>
          <DialogTitle>Invite</DialogTitle>
          <DialogDescription>Pick a role</DialogDescription>
          <PlanSelect onValueChange={onValueChange} />
        </DialogContent>
      </Dialog>
    );
    const trigger = screen.getByRole("combobox", { name: "Plan" });
    await user.click(trigger);
    await user.click(await screen.findByRole("option", { name: "Pro" }));
    expect(onValueChange.mock.calls.at(-1)?.[0]).toBe("pro");
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    trigger.focus();
    await user.keyboard("{ArrowDown}");
    await screen.findByRole("option", { name: "Team" });
    await user.keyboard("{ArrowDown}{Enter}");
    await waitFor(() => expect(onValueChange.mock.calls.length).toBe(2));
    expect(onValueChange.mock.calls.at(-1)?.[0]).toBe("team");
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    await user.click(trigger);
    await screen.findByRole("listbox");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("listbox")).toBeNull());
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});

describe("RadioGroup", () => {
  function Radios({
    onValueChange,
    onSubmit,
  }: {
    onValueChange?: (value: string) => void;
    onSubmit?: () => void;
  }) {
    return (
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit?.();
        }}
      >
        <RadioGroup aria-label="Mode" onValueChange={onValueChange}>
          <RadioGroupItem aria-label="Default" value="default" />
          <RadioGroupItem aria-label="Custom" value="custom" />
        </RadioGroup>
      </form>
    );
  }

  it("moves and checks with the arrow keys, giving strings", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(<Radios onValueChange={onValueChange} />);
    await user.tab();
    await user.keyboard("{ArrowDown}");
    expect(onValueChange.mock.calls.at(-1)?.[0]).toBe("custom");
    expect(screen.getByRole("radio", { name: "Custom" })).toBeChecked();
  });

  it("checks the focused radio with Space", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(<Radios onValueChange={onValueChange} />);
    screen.getByRole("radio", { name: "Custom" }).focus();
    await user.keyboard(" ");
    expect(onValueChange.mock.calls.at(-1)?.[0]).toBe("custom");
  });

  it("does not submit the form on Enter, as Radix did", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<Radios onSubmit={onSubmit} />);
    screen.getByRole("radio", { name: "Default" }).focus();
    await user.keyboard("{Enter}");
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("Tabs", () => {
  function Demo({
    onValueChange,
    value,
  }: {
    onValueChange?: (value: string) => void;
    value?: string;
  }) {
    return (
      <Tabs defaultValue="one" onValueChange={onValueChange} value={value}>
        <TabsList>
          <TabsTrigger value="one">One</TabsTrigger>
          <TabsTrigger value="two">Two</TabsTrigger>
        </TabsList>
        <TabsContent value="one">First panel</TabsContent>
        <TabsContent value="two">Second panel</TabsContent>
      </Tabs>
    );
  }

  it("selects by click and shows only that panel", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(<Demo onValueChange={onValueChange} />);
    expect(screen.getByRole("tab", { name: "One" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await user.click(screen.getByRole("tab", { name: "Two" }));
    expect(onValueChange.mock.calls[0]?.[0]).toBe("two");
    expect(screen.getByRole("tab", { name: "Two" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    expect(screen.getByText("Second panel")).toBeVisible();
    expect(screen.queryByText("First panel")).toBeNull();
  });

  it("moves with the arrow keys", async () => {
    const user = userEvent.setup();
    render(<Demo />);
    screen.getByRole("tab", { name: "One" }).focus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Two" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
  });

  it("does not submit a form when a tab is chosen with Enter or Space", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn((event: { preventDefault: () => void }) =>
      event.preventDefault()
    );
    render(
      <form onSubmit={onSubmit}>
        <Demo />
      </form>
    );
    screen.getByRole("tab", { name: "Two" }).focus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("Toggle and ToggleGroup", () => {
  it("a Toggle reports its state with aria-pressed, from the mouse and from Enter and Space", async () => {
    const user = userEvent.setup();
    const onPressedChange = vi.fn();
    render(<Toggle onPressedChange={onPressedChange}>Bold</Toggle>);
    const toggle = screen.getByRole("button", { name: "Bold" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    toggle.focus();
    await user.keyboard("{Enter}");
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    await user.keyboard(" ");
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(onPressedChange).toHaveBeenCalledTimes(3);
  });

  it("single mode gives a string, and an empty string when the pressed item is pressed again", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    function Single() {
      const [value, setValue] = useState("grid");
      return (
        <ToggleGroup
          aria-label="View"
          onValueChange={(next) => {
            onValueChange(next);
            setValue(next);
          }}
          type="single"
          value={value}
        >
          <ToggleGroupItem value="grid">Grid</ToggleGroupItem>
          <ToggleGroupItem value="table">Table</ToggleGroupItem>
        </ToggleGroup>
      );
    }
    render(<Single />);
    expect(screen.getByRole("button", { name: "Grid" })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    await user.click(screen.getByRole("button", { name: "Table" }));
    expect(onValueChange).toHaveBeenLastCalledWith("table");
    expect(screen.getByRole("button", { name: "Grid" })).toHaveAttribute(
      "aria-pressed",
      "false"
    );
    await user.click(screen.getByRole("button", { name: "Table" }));
    expect(onValueChange).toHaveBeenLastCalledWith("");
  });

  it("single mode chooses with Enter and Space", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(
      <ToggleGroup
        defaultValue="grid"
        onValueChange={onValueChange}
        type="single"
      >
        <ToggleGroupItem value="grid">Grid</ToggleGroupItem>
        <ToggleGroupItem value="table">Table</ToggleGroupItem>
        <ToggleGroupItem value="list">List</ToggleGroupItem>
      </ToggleGroup>
    );
    screen.getByRole("button", { name: "Table" }).focus();
    await user.keyboard("{Enter}");
    expect(onValueChange.mock.calls.at(-1)?.[0]).toBe("table");
    screen.getByRole("button", { name: "List" }).focus();
    await user.keyboard(" ");
    expect(onValueChange.mock.calls.at(-1)?.[0]).toBe("list");
    expect(screen.getByRole("button", { name: "List" })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    expect(screen.getByRole("button", { name: "Table" })).toHaveAttribute(
      "aria-pressed",
      "false"
    );
  });

  it("multiple mode gives an array, and Enter and Space press an item", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(
      <ToggleGroup onValueChange={onValueChange} type="multiple">
        <ToggleGroupItem value="a">A</ToggleGroupItem>
        <ToggleGroupItem value="b">B</ToggleGroupItem>
      </ToggleGroup>
    );
    screen.getByRole("button", { name: "A" }).focus();
    await user.keyboard("{Enter}");
    expect(onValueChange.mock.calls.at(-1)?.[0]).toEqual(["a"]);
    await user.keyboard("{ArrowRight}");
    await user.keyboard(" ");
    expect(onValueChange.mock.calls.at(-1)?.[0]).toEqual(["a", "b"]);
  });

  it("focuses a disabled tab with the arrow keys but never selects it", async () => {
    const user = userEvent.setup();
    render(
      <Tabs defaultValue="one">
        <TabsList>
          <TabsTrigger value="one">One</TabsTrigger>
          <TabsTrigger disabled value="two">
            Two
          </TabsTrigger>
        </TabsList>
        <TabsContent value="one">First panel</TabsContent>
        <TabsContent value="two">Second panel</TabsContent>
      </Tabs>
    );
    screen.getByRole("tab", { name: "One" }).focus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "Two" })).toHaveFocus();
    await user.keyboard("{Enter}");
    await user.keyboard(" ");
    expect(screen.getByRole("tab", { name: "One" })).toHaveAttribute(
      "aria-selected",
      "true"
    );
    expect(screen.getByRole("tab", { name: "Two" })).toHaveAttribute(
      "aria-selected",
      "false"
    );
    expect(screen.getByText("First panel")).toBeVisible();
    expect(screen.queryByText("Second panel")).toBeNull();
  });
});

describe("Accordion", () => {
  function Faq({ onSubmit }: { onSubmit?: () => void }) {
    return (
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit?.();
        }}
      >
        <Accordion>
          <AccordionItem value="one">
            <AccordionTrigger>First question</AccordionTrigger>
            <AccordionContent>First answer</AccordionContent>
          </AccordionItem>
          <AccordionItem value="two">
            <AccordionTrigger>Second question</AccordionTrigger>
            <AccordionContent>Second answer</AccordionContent>
          </AccordionItem>
        </Accordion>
      </form>
    );
  }

  it("opens one item at a time and closes the open one", async () => {
    const user = userEvent.setup();
    render(<Faq />);
    const first = screen.getByRole("button", { name: "First question" });
    const second = screen.getByRole("button", { name: "Second question" });
    await user.click(first);
    expect(first).toHaveAttribute("aria-expanded", "true");
    await user.click(second);
    expect(second).toHaveAttribute("aria-expanded", "true");
    expect(first).toHaveAttribute("aria-expanded", "false");
    await user.click(second);
    expect(second).toHaveAttribute("aria-expanded", "false");
  });

  it("moves between triggers with Tab and leaves focus alone on the arrow keys", async () => {
    const user = userEvent.setup();
    render(<Faq />);
    const first = screen.getByRole("button", { name: "First question" });
    const second = screen.getByRole("button", { name: "Second question" });
    first.focus();
    await user.keyboard("{ArrowDown}");
    expect(first).toHaveFocus();
    await user.tab();
    expect(second).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(second).toHaveAttribute("aria-expanded", "true");
  });

  it("opens with Enter and Space without submitting a form", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<Faq onSubmit={onSubmit} />);
    const first = screen.getByRole("button", { name: "First question" });
    first.focus();
    await user.keyboard("{Enter}");
    expect(first).toHaveAttribute("aria-expanded", "true");
    await user.keyboard(" ");
    expect(first).toHaveAttribute("aria-expanded", "false");
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("Collapsible", () => {
  it("opens with a click, Enter and Space, and the trigger can be a Button", async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    render(
      <Collapsible onOpenChange={onOpenChange}>
        <CollapsibleTrigger render={<Button variant="ghost" />}>
          More
        </CollapsibleTrigger>
        <CollapsibleContent>Hidden</CollapsibleContent>
      </Collapsible>
    );
    const trigger = screen.getByRole("button", { name: "More" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    trigger.focus();
    await user.keyboard("{Enter}");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    await user.keyboard(" ");
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(onOpenChange).toHaveBeenCalledTimes(3);
  });

  it("a trigger Button inside a form does not submit it", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn((event: { preventDefault: () => void }) =>
      event.preventDefault()
    );
    render(
      <form onSubmit={onSubmit}>
        <Collapsible>
          <CollapsibleTrigger render={<Button />}>More</CollapsibleTrigger>
          <CollapsibleContent>Hidden</CollapsibleContent>
        </Collapsible>
      </form>
    );
    await user.click(screen.getByRole("button", { name: "More" }));
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("server HTML for triggers that are not buttons", () => {
  const html = (node: React.ReactElement) => renderToString(node);

  it("gives a span or a link no type attribute, and a Button type=button", () => {
    const span = html(
      <Collapsible>
        <CollapsibleTrigger render={<span />}>x</CollapsibleTrigger>
      </Collapsible>
    );
    expect(span).toMatch(/<span[^>]*data-slot="collapsible-trigger"/);
    expect(span).not.toMatch(/<span[^>]*\stype=/);

    const link = html(
      <Collapsible>
        <CollapsibleTrigger render={<a href="/x" />}>x</CollapsibleTrigger>
      </Collapsible>
    );
    expect(link).toMatch(/<a[^>]*href="\/x"/);
    expect(link).not.toMatch(/<a[^>]*\stype=/);

    const button = html(
      <Collapsible>
        <CollapsibleTrigger render={<Button />}>x</CollapsibleTrigger>
      </Collapsible>
    );
    expect(button).toMatch(/<button[^>]*\stype="button"/);
  });

  it("does the same for tabs, accordion, toggle and select triggers", () => {
    const tabs = html(
      <Tabs defaultValue="a">
        <TabsList>
          <TabsTrigger render={<a href="/x" />} value="a">
            A
          </TabsTrigger>
        </TabsList>
      </Tabs>
    );
    expect(tabs).not.toMatch(/<a[^>]*\stype=/);

    const accordion = html(
      <Accordion>
        <AccordionItem value="a">
          <AccordionTrigger render={<span />}>A</AccordionTrigger>
        </AccordionItem>
      </Accordion>
    );
    expect(accordion).not.toMatch(/<span[^>]*\stype=/);

    const toggle = html(<Toggle render={<span />}>T</Toggle>);
    expect(toggle).not.toMatch(/<span[^>]*\stype=/);

    const select = html(
      <Select>
        <SelectTrigger render={<span />}>
          <SelectValue />
        </SelectTrigger>
      </Select>
    );
    expect(select).not.toMatch(/<span[^>]*\sdisabled[=\s>]/);
    expect(select).not.toMatch(/<span[^>]*\stype=/);
  });
});

describe("server HTML per trigger: span, link and Button", () => {
  const html = (node: React.ReactElement) => renderToString(node);

  it("RadioGroupItem", () => {
    const radio = (render: React.ReactElement) =>
      html(
        <RadioGroup>
          <RadioGroupItem render={render} value="a" />
        </RadioGroup>
      );
    expect(radio(<span />)).not.toMatch(/<span[^>]*\stype=/);
    expect(radio(<a href="/x" />)).not.toMatch(/<a[^>]*\stype=/);
    expect(radio(<Button />)).toMatch(/<button[^>]*\stype="button"/);
  });

  it("ToggleGroupItem", () => {
    const item = (render: React.ReactElement) =>
      html(
        <ToggleGroup type="single">
          <ToggleGroupItem render={render} value="a">
            A
          </ToggleGroupItem>
        </ToggleGroup>
      );
    expect(item(<span />)).not.toMatch(/<span[^>]*\stype=/);
    expect(item(<a href="/x" />)).not.toMatch(/<a[^>]*\stype=/);
    expect(item(<Button />)).toMatch(/<button[^>]*\stype="button"/);
  });

  it("TabsTrigger and SelectTrigger as a Button", () => {
    expect(
      html(
        <Tabs defaultValue="a">
          <TabsList>
            <TabsTrigger render={<Button />} value="a">
              A
            </TabsTrigger>
          </TabsList>
        </Tabs>
      )
    ).toMatch(/<button[^>]*\stype="button"/);
    expect(
      html(
        <Select>
          <SelectTrigger render={<Button />}>
            <SelectValue />
          </SelectTrigger>
        </Select>
      )
    ).toMatch(/<button[^>]*\stype="button"/);
  });
});

describe("TanStack Form", () => {
  function PlanForm({ onSubmit }: { onSubmit: (value: unknown) => void }) {
    const form = useForm({
      defaultValues: { plan: "", mode: "default" },
      onSubmit: ({ value }) => onSubmit(value),
    });
    return (
      <form
        onSubmit={(event) => {
          event.preventDefault();
          form.handleSubmit();
        }}
      >
        <form.Field
          name="plan"
          validators={{
            onSubmit: ({ value }) => (value ? undefined : "Pick a plan"),
          }}
        >
          {(field) => (
            <div>
              <label htmlFor={field.name}>Plan label</label>
              <Select
                name={field.name}
                onValueChange={(value) => field.handleChange(value)}
                value={field.state.value}
              >
                <SelectTrigger id={field.name}>
                  <SelectValue placeholder="Choose" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="free">Free</SelectItem>
                  <SelectItem value="pro">Pro</SelectItem>
                </SelectContent>
              </Select>
              {field.state.meta.errors.map((error) => (
                <p key={String(error)} role="alert">
                  {String(error)}
                </p>
              ))}
            </div>
          )}
        </form.Field>
        <form.Field name="mode">
          {(field) => (
            <RadioGroup
              aria-label="Mode"
              onValueChange={(value) => field.handleChange(value)}
              value={field.state.value}
            >
              <RadioGroupItem aria-label="Default" value="default" />
              <RadioGroupItem aria-label="Custom" value="custom" />
            </RadioGroup>
          )}
        </form.Field>
        <button type="submit">Save</button>
      </form>
    );
  }

  it("validates an empty Select, then submits the chosen values", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<PlanForm onSubmit={onSubmit} />);
    // The trigger keeps its own id, so a label's htmlFor still reaches it.
    expect(screen.getByLabelText("Plan label")).toBe(
      screen.getByRole("combobox", { name: "Plan label" })
    );
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Pick a plan");
    expect(onSubmit).not.toHaveBeenCalled();

    await user.click(screen.getByRole("combobox", { name: "Plan label" }));
    await user.click(await screen.findByRole("option", { name: "Pro" }));
    screen.getByRole("radio", { name: "Custom" }).focus();
    await user.keyboard(" ");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit).toHaveBeenCalledWith({ plan: "pro", mode: "custom" });
  });
});
