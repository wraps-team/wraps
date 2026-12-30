/**
 * CopyForAIButton: the page-copy menu keeps its menu open after an item is
 * chosen, so the check mark can show, and works from the keyboard too.
 *
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CopyForAIButton } from "@/components/docs/copy-for-ai-button";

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

function stubClipboard() {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  return writeText;
}

describe("CopyForAIButton", () => {
  it("copies and keeps the menu open when an item is clicked", async () => {
    const user = userEvent.setup();
    const writeText = stubClipboard();
    render(<CopyForAIButton markdown="# Page" slashCommand="/page" />);
    await user.click(screen.getByRole("button", { name: /Copy page/ }));
    await screen.findByRole("menu");

    await user.click(screen.getByRole("menuitem", { name: /Copy as Skill/ }));

    expect(writeText).toHaveBeenCalledWith("/page");
    expect(screen.getByRole("menu")).toBeVisible();
  });

  it.each([
    ["Enter", "{Enter}"],
    ["Space", " "],
  ])("copies and keeps the menu open on %s", async (_name, key) => {
    const user = userEvent.setup();
    const writeText = stubClipboard();
    render(<CopyForAIButton markdown="# Page" slashCommand="/page" />);
    await user.click(screen.getByRole("button", { name: /Copy page/ }));
    await screen.findByRole("menu");

    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(
      screen.getByRole("menuitem", { name: /Copy as Skill/ })
    ).toHaveFocus();
    await user.keyboard(key);

    expect(writeText).toHaveBeenCalledWith("/page");
    expect(screen.getByRole("menu")).toBeVisible();
  });
});

describe("CopyForAIButton timers", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("leaves no timer running after unmount", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const writeText = stubClipboard();
    const { unmount } = render(
      <CopyForAIButton markdown="# Page" slashCommand="/page" />
    );
    await user.click(screen.getByRole("button", { name: /Copy page/ }));
    await screen.findByRole("menu");
    await user.click(screen.getByRole("menuitem", { name: /Copy as Skill/ }));
    expect(writeText).toHaveBeenCalledWith("/page");

    unmount();
    // The menu library schedules its own zero-delay cleanup on unmount: let it
    // run, so only timers the button left behind (450 and 550 ms) remain.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(vi.getTimerCount()).toBe(0);
  });
});
