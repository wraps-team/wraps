/**
 * Shared Button tests (the component lives in packages/ui; apps/web has the test runner).
 *
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Button } from "@wraps/ui/components/ui/button";
import Link from "next/link";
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
const DISABLED_ATTR = /\sdisabled(=|\s|>)/;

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

  it.each([
    ["a", () => <a href="/x" />],
    ["Next Link", () => <Link href="/x" />],
  ])(
    "render=%s gives one link with button classes and no button semantics",
    (_n, make) => {
      const html = renderToString(
        <Button render={make()} variant="outline">
          Go
        </Button>
      );
      expect(html).not.toMatch(TYPE_ATTR);
      expect(html).not.toMatch(ROLE_ATTR);
      expect(html).not.toMatch(DISABLED_ATTR);
      expect(html).toContain('href="/x"');
      expect(html).toContain('data-slot="button"');

      const { container } = render(
        <Button render={make()} variant="outline">
          Go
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
    }
  );

  it("a disabled link button is inert after mount and bare in server HTML", () => {
    const html = renderToString(
      <Button disabled render={<a href="/x" />}>
        Go
      </Button>
    );
    expect(html).not.toMatch(DISABLED_ATTR);
    expect(html).not.toMatch(TYPE_ATTR);

    const onClick = vi.fn();
    const { container } = render(
      <Button disabled onClick={onClick} render={<a href="/x" />}>
        Go
      </Button>
    );
    const el = container.firstElementChild as HTMLElement;
    expect(el).toHaveAttribute("aria-disabled", "true");
    expect(el).toHaveAttribute("tabindex", "-1");
    expect(fireEvent.click(el)).toBe(false);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("calls a function render with the part props and renders what it returns", () => {
    const { container } = render(
      <Button render={(props) => <a {...props} href="/fn" />} variant="outline">
        Go
      </Button>
    );
    const el = container.firstElementChild as HTMLElement;
    expect(container.children).toHaveLength(1);
    expect(el.tagName).toBe("A");
    expect(el).toHaveAttribute("href", "/fn");
    expect(el).toHaveAttribute("data-slot", "button");
    expect(el.className).toContain("border");
    expect(el).toHaveTextContent("Go");

    // A function render is not classified, so the server HTML keeps the SDK's
    // native-only props on the link; the function must drop them itself.
    const html = renderToString(
      <Button render={(props) => <a {...props} href="/fn" />}>Go</Button>
    );
    expect(html).toContain('type="submit"');
  });

  it("renders a lazy render element as a link, not a bare button", () => {
    // A lazy value as the SDK's own resolveLazy sees it: the render prop itself
    // is the lazy object.
    const resolved = {
      $$typeof: Symbol.for("react.lazy"),
      _payload: { status: "fulfilled", value: <a href="/lazy" /> },
      _init: (p: { value: unknown }) => p.value,
    } as unknown as React.ReactElement;
    const html = renderToString(<Button render={resolved}>Go</Button>);
    expect(html).toContain('href="/lazy"');
    expect(html).toMatch(/^<a /);
    expect(html).not.toMatch(TYPE_ATTR);
    expect(html).not.toMatch(/<button/);
  });

  it("loading with a link render shows the spinner inside the link, inert", () => {
    const element = (
      <Button loading render={<a href="/x" />}>
        Go
      </Button>
    );
    const html = renderToString(element);
    expect(html).not.toMatch(DISABLED_ATTR);
    expect(html).not.toMatch(TYPE_ATTR);
    expect(html).toContain("<svg");

    const { container } = render(element);
    const el = container.firstElementChild as HTMLElement;
    expect(container.children).toHaveLength(1);
    expect(el.tagName).toBe("A");
    expect(el.querySelector("svg")).not.toBeNull();
    expect(el).toHaveAttribute("aria-disabled", "true");
    expect(el).toHaveAttribute("tabindex", "-1");
  });

  it("loading disables the button and shows a spinner", () => {
    render(<Button loading>Save</Button>);
    const el = screen.getByRole("button");
    expect(el).toBeDisabled();
    expect(el.querySelector("svg")).not.toBeNull();
  });

  it("forwards a ref to the DOM element for a button and a link render element", () => {
    const buttonRef = createRef<HTMLButtonElement>();
    const linkRef = createRef<HTMLButtonElement>();
    render(
      <>
        <Button ref={buttonRef}>A</Button>
        <Button ref={linkRef} render={<a href="/x" />}>
          B
        </Button>
      </>
    );
    expect(buttonRef.current?.tagName).toBe("BUTTON");
    expect(linkRef.current?.tagName).toBe("A");
  });

  it("fires onClick on the button and on a link render element", () => {
    const onButton = vi.fn();
    const onLink = vi.fn((e: React.MouseEvent) => e.preventDefault());
    render(
      <>
        <Button onClick={onButton}>A</Button>
        <Button onClick={onLink} render={<a href="/x" />}>
          B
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

  it("keeps a caller's data-slot on a button and on a link render element", () => {
    const { container } = render(
      <>
        <Button data-slot="x">A</Button>
        <Button data-slot="y" render={<a href="/x" />}>
          B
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
