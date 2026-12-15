/**
 * Shared form and display primitives (checkbox, switch, slider, progress,
 * avatar, separator, label, scroll-area, aspect-ratio).
 *
 * These pin what users of the wrappers can observe: roles, toggling by mouse
 * and keyboard, the callback values callers rely on, and the styling hooks the
 * class strings target. They do not look at which library renders them.
 *
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AspectRatio } from "@wraps/ui/components/ui/aspect-ratio";
import {
  Avatar,
  AvatarFallback,
  AvatarImage,
} from "@wraps/ui/components/ui/avatar";
import { Checkbox } from "@wraps/ui/components/ui/checkbox";
import { Label } from "@wraps/ui/components/ui/label";
import { Progress } from "@wraps/ui/components/ui/progress";
import { ScrollArea } from "@wraps/ui/components/ui/scroll-area";
import { Separator } from "@wraps/ui/components/ui/separator";
import { Slider } from "@wraps/ui/components/ui/slider";
import { Switch } from "@wraps/ui/components/ui/switch";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  cleanup();
});

describe("Checkbox", () => {
  it("reports true then false as it is clicked, and is checked by role", async () => {
    const onCheckedChange = vi.fn();
    render(
      <Checkbox aria-label="Select row" onCheckedChange={onCheckedChange} />
    );
    const box = screen.getByRole("checkbox", { name: "Select row" });
    expect(box).not.toBeChecked();

    await userEvent.click(box);
    expect(onCheckedChange.mock.calls.at(-1)?.[0]).toBe(true);
    expect(box).toBeChecked();

    await userEvent.click(box);
    expect(onCheckedChange.mock.calls.at(-1)?.[0]).toBe(false);
    expect(box).not.toBeChecked();
  });

  it("shows indeterminate as mixed and a click reports true (select-all)", async () => {
    const onCheckedChange = vi.fn();
    render(
      <Checkbox
        aria-label="Select all"
        checked="indeterminate"
        onCheckedChange={onCheckedChange}
      />
    );
    const box = screen.getByRole("checkbox", { name: "Select all" });
    expect(box).toBePartiallyChecked();

    await userEvent.click(box);
    expect(onCheckedChange).toHaveBeenCalledTimes(1);
    expect(onCheckedChange.mock.calls[0][0]).toBe(true);
  });

  it("toggles with the Space key", async () => {
    render(<Checkbox aria-label="Opt in" />);
    const box = screen.getByRole("checkbox", { name: "Opt in" });
    box.focus();
    await userEvent.keyboard(" ");
    expect(box).toBeChecked();
  });

  it("styles its checked state with the attribute it sets", () => {
    render(<Checkbox aria-label="On" defaultChecked />);
    const box = screen.getByRole("checkbox", { name: "On" });
    expect(box).toHaveAttribute("data-checked");
    expect(box.className).toContain("data-checked:bg-primary");
    expect(box.className).not.toContain("data-[state=");
  });

  it("cannot be toggled while disabled", async () => {
    const onCheckedChange = vi.fn();
    render(
      <Checkbox aria-label="Off" disabled onCheckedChange={onCheckedChange} />
    );
    await userEvent.click(screen.getByRole("checkbox", { name: "Off" }));
    expect(onCheckedChange).not.toHaveBeenCalled();
  });
});

describe("Switch", () => {
  it("is a switch that reports a boolean on click and on Space", async () => {
    const onCheckedChange = vi.fn();
    render(<Switch aria-label="Live" onCheckedChange={onCheckedChange} />);
    const toggle = screen.getByRole("switch", { name: "Live" });
    expect(toggle).not.toBeChecked();

    await userEvent.click(toggle);
    expect(onCheckedChange.mock.calls[0][0]).toBe(true);
    expect(toggle).toBeChecked();
    expect(toggle).toHaveAttribute("data-checked");
    expect(toggle.className).toContain("data-checked:bg-primary");
    expect(toggle.className).not.toContain("data-[state=");

    toggle.focus();
    await userEvent.keyboard(" ");
    expect(onCheckedChange.mock.calls[1][0]).toBe(false);
    expect(toggle).toHaveAttribute("data-unchecked");
  });

  it("is toggled by clicking its label", async () => {
    render(
      <>
        <Switch id="live" />
        <Label htmlFor="live">Live refresh</Label>
      </>
    );
    await userEvent.click(screen.getByText("Live refresh"));
    expect(screen.getByRole("switch")).toBeChecked();
  });
});

describe("Slider", () => {
  it("names a range's thumbs Minimum and Maximum", () => {
    render(<Slider defaultValue={[20, 70]} />);
    expect(screen.getByRole("slider", { name: "Minimum" })).toHaveValue("20");
    expect(screen.getByRole("slider", { name: "Maximum" })).toHaveValue("70");
  });

  it("hands array values to onValueChange when an arrow key steps it", () => {
    const onValueChange = vi.fn();
    render(
      <Slider
        defaultValue={[40]}
        max={100}
        min={0}
        onValueChange={onValueChange}
        step={5}
      />
    );
    const thumb = screen.getByRole("slider");
    fireEvent.keyDown(thumb, { key: "ArrowRight" });
    fireEvent.keyUp(thumb, { key: "ArrowRight" });
    expect(onValueChange).toHaveBeenCalled();
    expect(onValueChange.mock.calls[0][0]).toEqual([45]);
  });

  it("commits a controlled array value as an array when the key is released", () => {
    const onValueCommit = vi.fn();
    function Controlled() {
      const [value, setValue] = useState([60]);
      return (
        <Slider
          max={100}
          min={50}
          onValueChange={setValue}
          onValueCommit={onValueCommit}
          step={5}
          value={value}
        />
      );
    }
    render(<Controlled />);
    const thumb = screen.getByRole("slider");
    fireEvent.keyDown(thumb, { key: "ArrowRight" });
    fireEvent.keyUp(thumb, { key: "ArrowRight" });
    expect(onValueCommit.mock.calls[0]?.[0]).toEqual([65]);
  });

  it("renders one thumb per value", () => {
    render(<Slider defaultValue={[10, 50, 90]} />);
    expect(screen.getAllByRole("slider")).toHaveLength(3);
  });
});

describe("Progress", () => {
  it("exposes its value and fills that fraction of the bar", () => {
    const { container } = render(<Progress value={40} />);
    expect(screen.getByRole("progressbar")).toHaveAttribute(
      "aria-valuenow",
      "40"
    );
    const fill = container.querySelector(
      '[data-slot="progress-indicator"]'
    ) as HTMLElement;
    expect(fill.style.width).toBe("40%");
  });

  it("shows an empty bar, not a full one, when it has no value", () => {
    const { container } = render(<Progress />);
    const fill = container.querySelector(
      '[data-slot="progress-indicator"]'
    ) as HTMLElement;
    // The fill has no inline width while indeterminate, so the class that
    // would make it full width must give way.
    expect(fill).toHaveAttribute("data-indeterminate");
    expect(fill.className).toContain("data-[indeterminate]:w-0");
  });
});

describe("Avatar", () => {
  it("shows the fallback when there is no image", () => {
    render(
      <Avatar>
        <AvatarFallback>AB</AvatarFallback>
      </Avatar>
    );
    expect(screen.getByText("AB")).toBeVisible();
  });

  it("shows the fallback until the image loads, then the image replaces it", () => {
    render(
      <Avatar>
        <AvatarImage alt="Ada" src="/ada.png" />
        <AvatarFallback>AL</AvatarFallback>
      </Avatar>
    );
    const image = document.querySelector("img") as HTMLImageElement;
    expect(screen.getByText("AL")).toBeVisible();
    expect(image).toHaveAttribute("aria-hidden", "true");

    fireEvent.load(image);
    expect(screen.queryByText("AL")).not.toBeInTheDocument();
    expect(image).not.toHaveAttribute("aria-hidden");
  });
});

describe("Separator", () => {
  it("is decorative by default and carries its orientation for styling", () => {
    const { container } = render(<Separator orientation="vertical" />);
    const sep = container.querySelector('[data-slot="separator"]');
    expect(sep).toHaveAttribute("role", "none");
    expect(sep).toHaveAttribute("data-orientation", "vertical");
  });

  it("is announced as a separator when not decorative", () => {
    render(<Separator decorative={false} />);
    expect(screen.getByRole("separator")).toHaveAttribute(
      "data-orientation",
      "horizontal"
    );
  });
});

describe("AspectRatio", () => {
  it("sizes its box to the ratio with a static class", () => {
    const { container } = render(
      <AspectRatio ratio="16/9">
        <span>x</span>
      </AspectRatio>
    );
    expect(container.querySelector('[data-slot="aspect-ratio"]')).toHaveClass(
      "aspect-video"
    );
  });

  it("defaults to a square", () => {
    const { container } = render(<AspectRatio />);
    expect(container.querySelector('[data-slot="aspect-ratio"]')).toHaveClass(
      "aspect-square"
    );
  });
});

describe("ScrollArea", () => {
  // jsdom computes no Tailwind and has no layout, so this pins the class
  // strings that hide the scrollbar until the SDK marks it visible and that
  // clip sideways overflow. Real rendering is checked in the browser.
  it("hides the scrollbar until it is marked visible, and clips sideways overflow", () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {
          // jsdom has no layout
        }
        unobserve() {
          // jsdom has no layout
        }
        disconnect() {
          // jsdom has no layout
        }
      }
    );
    const { container } = render(
      <ScrollArea>
        <p>content</p>
      </ScrollArea>
    );
    const bar = container.querySelector('[data-slot="scroll-area-scrollbar"]');
    expect(bar).toHaveClass("opacity-0", "data-visible:opacity-100");
    expect(
      container.querySelector('[data-slot="scroll-area-viewport"]')
    ).toHaveClass("overflow-x-hidden!");
    vi.unstubAllGlobals();
  });
});
