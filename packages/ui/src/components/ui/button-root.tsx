"use client";

import { Button as SdkButton } from "@ui-sdk/react/button";
import { mergeProps, type RenderProp } from "@ui-sdk/react/primitive";
import * as React from "react";

type ButtonRootProps = Omit<React.ComponentProps<"button">, "onClick"> & {
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => unknown;
  render?: RenderProp;
};

// Props the SDK adds for a native button; they are wrong on a link.
function withoutNativeOnly(props: Record<string, unknown>) {
  const { type: _type, disabled: _disabled, ...rest } = props;
  return rest;
}

function reportUncaught(error: unknown) {
  if (typeof reportError === "function") {
    reportError(error);
  } else {
    queueMicrotask(() => {
      throw error;
    });
  }
}

type PartProps = Record<string, unknown>;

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

function ButtonRoot({ onClick, render, type, ...props }: ButtonRootProps) {
  const resolved = resolveLazy(render);
  const element = React.isValidElement<PartProps>(resolved)
    ? resolved
    : undefined;
  const isLink = element !== undefined && element.type !== "button";
  const slot = props["data-slot" as keyof typeof props] as string | undefined;

  // Always a function: the SDK stamps its own data-slot over the caller's, so a
  // caller's value is applied last, here. An element render that is not a
  // <button> also loses the SDK's native-only props (type, disabled). A
  // function render cannot be classified, so it gets them untouched and must
  // drop them itself if it returns a link.
  // TODO(ui-sdk 0.1.0-beta.24): the SDK server-renders type="button" (and a
  // navigable disabled link) onto a link render element before mount; drop the
  // native-only props ourselves until it stops.
  const renderProp = (partProps: PartProps, state: Record<string, unknown>) => {
    const base = isLink ? withoutNativeOnly(partProps) : partProps;
    const withSlot = slot === undefined ? base : { ...base, "data-slot": slot };
    if (typeof resolved === "function") {
      return resolved(withSlot, state);
    }
    return element
      ? React.cloneElement(element, mergeProps(withSlot, element.props))
      : React.createElement("button", withSlot);
  };

  return (
    <SdkButton
      {...props}
      // The SDK makes a button pending while a returned Promise settles. Callers
      // here never opted into that, so the handler's return value is dropped.
      onClick={
        onClick
          ? (event) => {
              try {
                onClick(event as React.MouseEvent<HTMLButtonElement>);
              } catch (error) {
                // The SDK swallows a handler's throw; surface it like a native
                // handler's, as an uncaught error on the window.
                reportUncaught(error);
              }
            }
          : undefined
      }
      render={renderProp}
      // @ui-sdk defaults to type="button"; a native button defaults to submit.
      // A link gets none.
      type={isLink ? undefined : (type ?? "submit")}
    />
  );
}

export { ButtonRoot };
