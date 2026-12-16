"use client";

import {
  ToggleGroup as ToggleGroupPrimitive,
  Toggle as TogglePrimitive,
} from "@ui-sdk/react/toggle";
import { toggleVariants } from "@wraps/ui/components/ui/toggle";
import { partRender } from "@wraps/ui/lib/render";
import { cn } from "@wraps/ui/lib/utils";
import type { VariantProps } from "class-variance-authority";
import * as React from "react";

const ToggleGroupContext = React.createContext<
  VariantProps<typeof toggleVariants> & {
    spacing?: number;
  }
>({
  size: "default",
  variant: "default",
  spacing: 0,
});

type ToggleGroupBase = Omit<
  React.ComponentProps<typeof ToggleGroupPrimitive<string>>,
  | "className"
  | "children"
  | "value"
  | "defaultValue"
  | "onValueChange"
  | "multiple"
> &
  VariantProps<typeof toggleVariants> & {
    children?: React.ReactNode;
    className?: string;
    spacing?: number;
  };

type ToggleGroupDetails = Parameters<
  NonNullable<
    React.ComponentProps<typeof ToggleGroupPrimitive<string>>["onValueChange"]
  >
>[1];

type ToggleGroupProps = ToggleGroupBase &
  (
    | {
        type: "single";
        value?: string;
        defaultValue?: string;
        onValueChange?: (value: string, details: ToggleGroupDetails) => void;
      }
    | {
        type: "multiple";
        value?: string[];
        defaultValue?: string[];
        onValueChange?: (value: string[], details: ToggleGroupDetails) => void;
      }
  );

// Radix's ToggleGroup took `type="single"` with a string (`""` for none) or
// `type="multiple"` with an array. UI SDK always uses an array; the wrapper
// keeps Radix's contract.
function ToggleGroup({
  className,
  variant,
  size,
  spacing = 0,
  children,
  render,
  type,
  value,
  defaultValue,
  onValueChange,
  ...props
}: ToggleGroupProps) {
  const single = type === "single";
  const toArray = (v: string | string[] | undefined) => {
    if (v === undefined) {
      return;
    }
    if (typeof v === "string") {
      return v === "" ? [] : [v];
    }
    return v;
  };
  const arrayValue = toArray(value);
  const arrayDefault = toArray(defaultValue);
  return (
    <ToggleGroupPrimitive<string>
      className={cn(
        "group/toggle-group flex w-fit items-center gap-[var(--gap)] rounded-md",
        className
      )}
      data-size={size}
      data-spacing={spacing}
      data-variant={variant}
      multiple={!single}
      render={partRender({ slot: "toggle-group", tag: "div", render })}
      style={{ "--gap": spacing } as React.CSSProperties}
      {...props}
      {...(arrayValue === undefined ? {} : { value: arrayValue })}
      {...(arrayDefault === undefined ? {} : { defaultValue: arrayDefault })}
      onValueChange={
        onValueChange
          ? (next, details) => {
              if (single) {
                (onValueChange as (v: string, d: ToggleGroupDetails) => void)(
                  next[0] ?? "",
                  details
                );
              } else {
                (onValueChange as (v: string[], d: ToggleGroupDetails) => void)(
                  next,
                  details
                );
              }
            }
          : undefined
      }
    >
      <ToggleGroupContext.Provider value={{ variant, size, spacing }}>
        {children}
      </ToggleGroupContext.Provider>
    </ToggleGroupPrimitive>
  );
}

function ToggleGroupItem({
  className,
  children,
  variant,
  size,
  render,
  ...props
}: Omit<React.ComponentProps<typeof TogglePrimitive>, "className"> &
  VariantProps<typeof toggleVariants> & { className?: string }) {
  const context = React.useContext(ToggleGroupContext);

  return (
    <TogglePrimitive
      className={cn(
        toggleVariants({
          variant: context.variant || variant,
          size: context.size || size,
        }),
        "w-auto min-w-0 shrink-0 px-3 focus:z-10 focus-visible:z-10",
        "data-[spacing=0]:data-[variant=outline]:border-l-0 data-[spacing=0]:rounded-none data-[spacing=0]:shadow-none data-[spacing=0]:last:rounded-r-md data-[spacing=0]:data-[variant=outline]:first:border-l data-[spacing=0]:first:rounded-l-md",
        className
      )}
      data-size={context.size || size}
      data-spacing={context.spacing}
      data-variant={context.variant || variant}
      render={partRender({
        slot: "toggle-group-item",
        tag: "button",
        render,
        button: true,
      })}
      {...props}
    >
      {children}
    </TogglePrimitive>
  );
}

export { ToggleGroup, ToggleGroupItem };
