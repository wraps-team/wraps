import { type RenderProp, renderElement } from "@ui-sdk/react/primitive";
import { isValidElement, type ReactElement } from "react";

type PartProps = Record<string, unknown>;

/**
 * Set on every component that renders our button (`Button`, `ButtonRoot` and
 * the app's own `Button` wrapper). The helper below compares against this marker instead
 * of importing `Button`, which would make a cycle (Button renders ButtonRoot,
 * which uses this module).
 */
const BUTTON_COMPONENT = Symbol.for("wraps.ui.button");

/**
 * Marks a component as one that renders a native `<button>`, so a trigger or
 * Close part keeps its `type="button"` on it. Call it once on each such
 * component, after its definition: `markButtonComponent(Button)`.
 */
function markButtonComponent<T extends (...args: never[]) => unknown>(
  component: T
): T {
  Object.assign(component, { [BUTTON_COMPONENT]: true });
  return component;
}

// Mirrors resolveLazy in @ui-sdk/react's render-element.js, which the package
// does not export. A Server Component's element (Next's Link) can arrive lazy.
// TODO(ui-sdk 0.1.0-beta.24): import it once the SDK exports it.
function resolveLazy<T>(value: T): T {
  let lazy = value as {
    $$typeof?: symbol;
    _init?: (payload: unknown) => unknown;
    _payload?: unknown;
  };
  let resolved: unknown = value;
  while (lazy?.$$typeof === Symbol.for("react.lazy")) {
    resolved = lazy._init?.(lazy._payload);
    lazy = resolved as typeof lazy;
  }
  return resolved as T;
}

// Props the SDK adds for a native button; they are wrong on a link or a span.
function withoutNativeOnly(props: PartProps): PartProps {
  const { type: _type, disabled: _disabled, ...rest } = props;
  return rest;
}

/**
 * Whether a `render` element is a native button, so the part's `type` and
 * `disabled` belong on it: the string `"button"`, or our `Button`. Our Button
 * defaults to `type="submit"`, so a trigger Button inside a form needs the
 * part's `type="button"`. Radix components (DropdownMenuTrigger, Toggle) set
 * their own `type`, so they need nothing from the part.
 */
function isNativeButton(element: ReactElement | undefined): boolean {
  if (!element) {
    return true;
  }
  const type = element.type as unknown;
  return (
    type === "button" ||
    (typeof type === "function" &&
      (type as unknown as Record<symbol, unknown>)[BUTTON_COMPONENT] === true)
  );
}

type PartRenderOptions = {
  /** `data-slot` to set last: UI SDK stamps its own over a caller's. */
  slot?: string;
  /** The part's default element. */
  tag: string;
  /** The caller's `render`: an element, a lazy element, or a function. */
  render?: RenderProp<never> | RenderProp<unknown>;
  /**
   * The part is a native button by default (a trigger or a Close). UI SDK
   * server-renders `type="button"` on whatever element it renders, so drop
   * `type` and `disabled` unless the `render` element is a native button.
   */
  button?: boolean;
};

/**
 * A `render` function for a UI SDK part that keeps our `data-slot` and, for
 * button parts, keeps native-button props off non-button elements.
 *
 * A function `render` passes through unchanged apart from the slot: it cannot
 * be classified, so it receives the part's props as they are and must drop
 * `type` itself if it returns a link.
 */
function partRender({ slot, tag, render, button = false }: PartRenderOptions) {
  return (partProps: PartProps, state: unknown) => {
    const resolved = resolveLazy(render) as unknown;
    const element = isValidElement(resolved)
      ? (resolved as ReactElement)
      : undefined;
    const keep =
      !button || typeof resolved === "function" || isNativeButton(element);
    const base = keep ? partProps : withoutNativeOnly(partProps);
    const props = slot === undefined ? base : { ...base, "data-slot": slot };
    return renderElement(tag, props, resolved as never, state as never);
  };
}

export type { RenderProp } from "@ui-sdk/react/primitive";
export { mergeProps, renderElement } from "@ui-sdk/react/primitive";
export {
  markButtonComponent,
  isNativeButton,
  partRender,
  resolveLazy,
  withoutNativeOnly,
};
