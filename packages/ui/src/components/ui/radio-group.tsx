"use client";

import {
  Radio,
  RadioGroup as RadioGroupPrimitive,
  RadioIndicator,
} from "@ui-sdk/react/radio";
import { partRender } from "@wraps/ui/lib/render";
import { cn } from "@wraps/ui/lib/utils";
import { CircleIcon } from "lucide-react";
import type * as React from "react";

type RadioGroupDetails = Parameters<
  NonNullable<
    React.ComponentProps<typeof RadioGroupPrimitive<string>>["onValueChange"]
  >
>[1];

// Radix's RadioGroup took and gave plain strings, `""` meaning nothing
// checked. UI SDK uses `null`; the wrapper keeps Radix's contract both ways.
function RadioGroup({
  className,
  render,
  value,
  defaultValue,
  onValueChange,
  onKeyDownCapture,
  ...props
}: Omit<
  React.ComponentProps<typeof RadioGroupPrimitive<string>>,
  "className" | "value" | "defaultValue" | "onValueChange"
> & {
  className?: string;
  value?: string | null;
  defaultValue?: string | null;
  onValueChange?: (value: string, details: RadioGroupDetails) => void;
}) {
  return (
    <RadioGroupPrimitive<string>
      className={cn("grid gap-3", className)}
      // Radix swallowed Enter on a radio; UI SDK would submit the form.
      onKeyDownCapture={(event) => {
        onKeyDownCapture?.(event);
        if (
          event.key === "Enter" &&
          (event.target as HTMLElement).closest?.(
            "[data-slot=radio-group-item]"
          )
        ) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      render={partRender({ slot: "radio-group", tag: "div", render })}
      {...props}
      {...(value === undefined ? {} : { value: value === "" ? null : value })}
      {...(defaultValue === undefined
        ? {}
        : { defaultValue: defaultValue === "" ? null : defaultValue })}
      onValueChange={
        onValueChange
          ? (next, details) => {
              // A block body: a Promise returned by the caller must not
              // reach UI SDK, which would hold the popup pending on it.
              onValueChange(next ?? "", details);
            }
          : undefined
      }
    />
  );
}

function RadioGroupItem({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof Radio>, "className"> & {
  className?: string;
}) {
  return (
    <Radio
      className={cn(
        "aspect-square size-4 shrink-0 rounded-full border border-input text-primary outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:bg-input/30 dark:aria-invalid:ring-destructive/40",
        className
      )}
      render={partRender({
        slot: "radio-group-item",
        tag: "button",
        render,
        button: true,
      })}
      {...props}
    >
      <RadioIndicator
        className="relative flex items-center justify-center"
        render={partRender({ slot: "radio-group-indicator", tag: "span" })}
      >
        <CircleIcon className="-translate-x-1/2 -translate-y-1/2 absolute top-1/2 left-1/2 size-2 fill-primary" />
      </RadioIndicator>
    </Radio>
  );
}

export { RadioGroup, RadioGroupItem };
