/**
 * Shared Button tests (the component lives in packages/ui; apps/web has the test runner).
 *
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Button } from "@wraps/ui/components/ui/button";
import { createRef } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const unsettled: Array<() => void> = [];
const ATTR_NAME = /\s([a-z-]+)="/g;
const DISABLED_ATTRS = [
  "aria-disabled",
  "class",
  "data-disabled",
  "data-slot",
  "disabled",
  "type",
];
const TYPE_ATTR = /\stype=/;
const ROLE_ATTR = /\srole=/;

afterEach(() => {
  cleanup();
});

describe("Button", () => {
  it("renders a native button with variant classes and data-slot", () => {
    render(<Button variant="destructive">Save</Button>);
    const el = screen.getByRole("button", { name: "Save" });
    expect(el.tagName).toBe("BUTTON");
    expect(el).toHaveAttribute("data-slot", "button");
    expect(el.className).toContain("bg-destructive");
  });

  it("submits a surrounding form by default, like a native button", () => {
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <Button>Go</Button>
      </form>
    );
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('does not submit when type="button"', () => {
    const onSubmit = vi.fn((e: React.FormEvent) => e.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <Button type="button">Go</Button>
      </form>
    );
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("asChild renders exactly one anchor with the button classes", () => {
    const { container } = render(
      <Button asChild variant="outline">
        <a href="/x">Go</a>
      </Button>
    );
    expect(container.children).toHaveLength(1);
    const el = container.firstElementChild as HTMLElement;
    expect(el.tagName).toBe("A");
    expect(el).toHaveAttribute("href", "/x");
    expect(el).toHaveTextContent("Go");
    expect(el.className).toContain("border");
    expect(el).toHaveAttribute("data-slot", "button");
    expect(el).not.toHaveAttribute("type");
    expect(el).not.toHaveAttribute("role");
    expect(el.children).toHaveLength(0);
  });

  it("asChild anchor has no type or role in server-rendered HTML either", () => {
    const html = renderToString(
      <Button asChild>
        <a href="/x">Go</a>
      </Button>
    );
    expect(html).not.toMatch(TYPE_ATTR);
    expect(html).not.toMatch(ROLE_ATTR);
  });

  it("loading disables the button and shows a spinner", () => {
    render(<Button loading>Save</Button>);
    const el = screen.getByRole("button");
    expect(el).toBeDisabled();
    expect(el.querySelector("svg")).not.toBeNull();
  });

  it("loading with asChild shows no spinner", () => {
    const { container } = render(
      <Button asChild loading>
        <a href="/x">Go</a>
      </Button>
    );
    expect(container.querySelector("svg")).toBeNull();
    expect(container.children).toHaveLength(1);
  });

  it("forwards a ref to the DOM element in both modes", () => {
    const buttonRef = createRef<HTMLButtonElement>();
    const linkRef = createRef<HTMLButtonElement>();
    render(
      <>
        <Button ref={buttonRef}>A</Button>
        <Button asChild ref={linkRef}>
          <a href="/x">B</a>
        </Button>
      </>
    );
    expect(buttonRef.current?.tagName).toBe("BUTTON");
    expect(linkRef.current?.tagName).toBe("A");
  });

  it("fires onClick on the button and on the asChild anchor", () => {
    const onButton = vi.fn();
    const onLink = vi.fn((e: React.MouseEvent) => e.preventDefault());
    render(
      <>
        <Button onClick={onButton}>A</Button>
        <Button asChild onClick={onLink}>
          <a href="/x">B</a>
        </Button>
      </>
    );
    fireEvent.click(screen.getByRole("button", { name: "A" }));
    fireEvent.click(screen.getByRole("link", { name: "B" }));
    expect(onButton).toHaveBeenCalledTimes(1);
    expect(onLink).toHaveBeenCalledTimes(1);
  });

  it("stays clickable after an async onClick, as before", () => {
    const onClick = vi.fn(
      () => new Promise<void>((resolve) => unsettled.push(resolve))
    );
    render(<Button onClick={onClick}>Run</Button>);
    const el = screen.getByRole("button");
    fireEvent.click(el);
    expect(el).not.toHaveAttribute("aria-busy");
    fireEvent.click(el);
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  it("keeps a caller's data-slot in both modes", () => {
    const { container } = render(
      <>
        <Button data-slot="x">A</Button>
        <Button asChild data-slot="y">
          <a href="/x">B</a>
        </Button>
      </>
    );
    expect(container.children[0]).toHaveAttribute("data-slot", "x");
    expect(container.children[1]).toHaveAttribute("data-slot", "y");
  });

  it("reports a synchronous onClick throw to the window", () => {
    const boom = new Error("boom");
    const seen: unknown[] = [];
    const listener = (e: ErrorEvent) => {
      seen.push(e.error);
      e.preventDefault();
    };
    // jsdom has no reportError; browsers dispatch a window error event.
    const original = window.reportError;
    window.reportError = (error: unknown) => {
      window.dispatchEvent(new ErrorEvent("error", { error }));
    };
    window.addEventListener("error", listener);
    try {
      render(
        <Button
          onClick={() => {
            throw boom;
          }}
        >
          Go
        </Button>
      );
      fireEvent.click(screen.getByRole("button"));
    } finally {
      window.removeEventListener("error", listener);
      window.reportError = original;
    }
    expect(seen).toContain(boom);
  });

  it("pins the plain button's server-rendered attributes", () => {
    const html = renderToString(<Button>Go</Button>);
    const names = [...html.matchAll(ATTR_NAME)].map((m) => m[1]).sort();
    expect(names).toEqual(["class", "data-slot", "type"]);
    expect(html).toContain('type="submit"');
    const disabled = renderToString(<Button disabled>Go</Button>);
    const disabledNames = [...disabled.matchAll(ATTR_NAME)]
      .map((m) => m[1])
      .sort();
    expect(disabledNames).toEqual(DISABLED_ATTRS);
  });
});
