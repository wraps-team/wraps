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

function ButtonRoot({ onClick, render, type, ...props }: ButtonRootProps) {
  const isLink = React.isValidElement(render) && render.type !== "button";

  return (
    <SdkButton
      {...props}
      // The SDK makes a button pending while a returned Promise settles. Callers
      // here never opted into that, so the handler's return value is dropped.
      onClick={
        onClick
          ? (event) => {
              onClick(event as React.MouseEvent<HTMLButtonElement>);
            }
          : undefined
      }
      render={
        isLink
          ? // TODO(ui-sdk 0.1.0-beta.24): the SDK server-renders type="button" (and
            // a navigable disabled link) onto a link render element before mount;
            // drop the native-only props ourselves until it stops.
            (partProps) =>
              React.cloneElement(
                render as React.ReactElement<Record<string, unknown>>,
                mergeProps(
                  withoutNativeOnly(partProps),
                  (render as React.ReactElement<Record<string, unknown>>).props
                )
              )
          : render
      }
      // @ui-sdk defaults to type="button"; a native button defaults to submit.
      // A link gets none.
      type={isLink ? undefined : (type ?? "submit")}
    />
  );
}

export { ButtonRoot };
