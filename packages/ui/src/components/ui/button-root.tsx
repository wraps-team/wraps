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

function ButtonRoot({ onClick, render, type, ...props }: ButtonRootProps) {
  const isLink = React.isValidElement(render) && render.type !== "button";
  const slot = props["data-slot" as keyof typeof props] as string | undefined;
  const element = React.isValidElement<PartProps>(render) ? render : undefined;

  // The SDK stamps its own data-slot over the caller's, so a caller's value is
  // applied last, in a render function. Links also get the SDK's native-only
  // props stripped there.
  // TODO(ui-sdk 0.1.0-beta.24): the SDK server-renders type="button" (and a
  // navigable disabled link) onto a link render element before mount; drop the
  // native-only props ourselves until it stops.
  const needsFunction = isLink || slot !== undefined;
  const renderProp = needsFunction
    ? (partProps: PartProps) => {
        const base = isLink ? withoutNativeOnly(partProps) : partProps;
        const withSlot =
          slot === undefined ? base : { ...base, "data-slot": slot };
        return element
          ? React.cloneElement(element, mergeProps(withSlot, element.props))
          : React.createElement("button", withSlot);
      }
    : render;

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
