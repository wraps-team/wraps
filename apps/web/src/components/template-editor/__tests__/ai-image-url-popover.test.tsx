/**
 * The image popover sits inside the AI panel's <form>. Its buttons must not
 * submit that form: submitting sends the half-typed prompt and uses AI quota.
 *
 * @vitest-environment jsdom
 */
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AIImageUrlPopover } from "../ai-image-url-popover";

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

afterEach(() => {
  cleanup();
});

describe("AIImageUrlPopover inside a form", () => {
  it("does not submit the form when choosing a file or attaching a URL", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn((event: { preventDefault: () => void }) =>
      event.preventDefault()
    );
    const onAttach = vi.fn();
    render(
      <form onSubmit={onSubmit}>
        <AIImageUrlPopover onAttach={onAttach} orgSlug="acme" />
      </form>
    );

    await user.click(screen.getByRole("button", { name: "Attach image" }));
    await user.click(
      await screen.findByRole("button", { name: "Choose image file" })
    );

    await user.click(screen.getByRole("button", { name: "URL" }));
    await user.type(
      screen.getByPlaceholderText("https://example.com/screenshot.png"),
      "https://example.com/a.png"
    );
    await user.click(screen.getByRole("button", { name: "Attach" }));

    expect(onSubmit).not.toHaveBeenCalled();
  });
});
