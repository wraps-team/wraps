"use client";

import {
  SelectContent as SelectContentPrimitive,
  SelectGroupLabel,
  SelectGroup as SelectGroupPrimitive,
  SelectItemIndicator,
  SelectItem as SelectItemPrimitive,
  SelectItemText,
  SelectList,
  Select as SelectRoot,
  type SelectProps as SelectRootProps,
  SelectScrollDownArrow,
  SelectScrollUpArrow,
  SelectSeparator as SelectSeparatorPrimitive,
  SelectTrigger as SelectTriggerPrimitive,
  SelectValue as SelectValuePrimitive,
} from "@ui-sdk/react/select";
import { stopMenuClick } from "@wraps/ui/lib/menu-click";
import { usePopupContainer } from "@wraps/ui/lib/popup-container";
import { partRender } from "@wraps/ui/lib/render";
import { cn } from "@wraps/ui/lib/utils";
import { CheckIcon, ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import type * as React from "react";

type SelectValueDetails = Parameters<
  NonNullable<SelectRootProps<string, false>["onValueChange"]>
>[1];

type SelectBaseProps = Omit<
  SelectRootProps<string, false>,
  "value" | "defaultValue" | "onValueChange" | "multiple"
>;

// Radix's Select took and gave plain strings, with `""` meaning "no value" (it
// showed the placeholder). UI SDK uses `null` for that and gives `null` back
// after a form reset or a controller clear. The wrapper keeps Radix's string
// contract in both directions, so a reset still reaches a controlled caller as
// `""`.
function Select({
  value,
  defaultValue,
  onValueChange,
  ...props
}: SelectBaseProps & {
  value?: string | null;
  defaultValue?: string | null;
  onValueChange?: (value: string, details: SelectValueDetails) => void;
}) {
  const container = usePopupContainer();
  return (
    <SelectRoot<string, false>
      container={container}
      modal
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

function SelectGroup({
  render,
  ...props
}: React.ComponentProps<typeof SelectGroupPrimitive>) {
  return (
    <SelectGroupPrimitive
      render={partRender({ slot: "select-group", tag: "div", render })}
      {...props}
    />
  );
}

function SelectValue({
  render,
  placeholder,
  ...props
}: Omit<React.ComponentProps<typeof SelectValuePrimitive>, "placeholder"> & {
  placeholder?: string | number;
}) {
  return (
    <SelectValuePrimitive
      placeholder={placeholder === undefined ? undefined : String(placeholder)}
      render={partRender({ slot: "select-value", tag: "span", render })}
      {...props}
    />
  );
}

// UI SDK renders the closed content and a hidden form input after the
// trigger. A parent's `space-y-*` (`:not(:last-child)`) would then add a
// bottom margin Radix's lone trigger never got, so drop it while only those
// two follow the trigger.
function SelectTrigger({
  className,
  size = "default",
  children,
  render,
  ...props
}: Omit<
  React.ComponentProps<typeof SelectTriggerPrimitive>,
  "className" | "children"
> & {
  children?: React.ReactNode;
  className?: string;
  /** `touch` matches the Button variant of the same name, for mixed groups. */
  size?: "sm" | "default" | "touch";
}) {
  return (
    <SelectTriggerPrimitive
      className={cn(
        "flex w-fit items-center justify-between gap-2 whitespace-nowrap rounded-md border border-input bg-transparent px-3 py-2 text-sm outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 data-[size=default]:h-9 data-[size=sm]:h-8 data-[size=touch]:h-10 md:data-[size=touch]:h-9 data-[placeholder]:text-muted-foreground *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-2 dark:bg-input/30 dark:aria-invalid:ring-destructive/40 dark:hover:bg-input/50 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&:not(:has(~:not([data-slot=select-content],[data-slot=select-form-input])))]:mb-0",
        className
      )}
      data-size={size}
      render={partRender({
        slot: "select-trigger",
        tag: "button",
        render,
        button: true,
      })}
      {...props}
    >
      {children}
      <ChevronDownIcon className="size-4 opacity-50" />
    </SelectTriggerPrimitive>
  );
}

function SelectContent({
  className,
  children,
  align = "center",
  alignItemWithTrigger = false,
  collisionPadding = 10,
  sideOffset = 0,
  render,
  onClick,
  ...props
}: Omit<React.ComponentProps<typeof SelectContentPrimitive>, "className"> & {
  className?: string;
}) {
  return (
    <SelectContentPrimitive
      align={align}
      alignItemWithTrigger={alignItemWithTrigger}
      className={cn(
        "data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 relative z-50 flex max-h-(--available-height) min-w-[max(8rem,calc(var(--anchor-width)+2px))] origin-(--transform-origin) flex-col overflow-hidden rounded-md border bg-popover text-popover-foreground shadow-md data-closed:animate-out data-open:animate-in",
        !alignItemWithTrigger &&
          "data-[side=left]:-translate-x-1 data-[side=top]:-translate-y-1 data-[side=right]:translate-x-1 data-[side=bottom]:translate-y-1",
        className
      )}
      collisionPadding={collisionPadding}
      onClick={(event) => {
        stopMenuClick(event);
        onClick?.(event);
      }}
      render={partRender({ slot: "select-content", tag: "div", render })}
      sideOffset={sideOffset}
      {...props}
    >
      <SelectScrollUpButton />
      <SelectList className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-1">
        {children}
      </SelectList>
      <SelectScrollDownButton />
    </SelectContentPrimitive>
  );
}

function SelectLabel({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof SelectGroupLabel>, "className"> & {
  className?: string;
}) {
  return (
    <SelectGroupLabel
      className={cn("px-2 py-1.5 text-muted-foreground text-xs", className)}
      render={partRender({ slot: "select-label", tag: "div", render })}
      {...props}
    />
  );
}

function SelectItem({
  className,
  children,
  render,
  ...props
}: Omit<
  React.ComponentProps<typeof SelectItemPrimitive<string>>,
  "className" | "children"
> & {
  children?: React.ReactNode;
  className?: string;
}) {
  return (
    <SelectItemPrimitive<string>
      className={cn(
        "relative flex w-full cursor-default select-none items-center gap-2 rounded-sm py-1.5 pr-8 pl-2 text-sm outline-hidden focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2",
        className
      )}
      render={partRender({ slot: "select-item", tag: "div", render })}
      {...props}
    >
      <span className="absolute right-2 flex size-3.5 items-center justify-center">
        <SelectItemIndicator>
          <CheckIcon className="size-4" />
        </SelectItemIndicator>
      </span>
      {/* SelectItemText renders text only; anything else goes in as a function. */}
      <SelectItemText>
        {typeof children === "string" ? children : () => children}
      </SelectItemText>
    </SelectItemPrimitive>
  );
}

function SelectSeparator({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof SelectSeparatorPrimitive>, "className"> & {
  className?: string;
}) {
  return (
    <SelectSeparatorPrimitive
      className={cn("-mx-1 pointer-events-none my-1 h-px bg-border", className)}
      render={partRender({ slot: "select-separator", tag: "div", render })}
      {...props}
    />
  );
}

function SelectScrollUpButton({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof SelectScrollUpArrow>, "className"> & {
  className?: string;
}) {
  return (
    <SelectScrollUpArrow
      className={cn(
        "flex cursor-default items-center justify-center py-1",
        className
      )}
      render={partRender({
        slot: "select-scroll-up-button",
        tag: "div",
        render,
      })}
      {...props}
    >
      <ChevronUpIcon className="size-4" />
    </SelectScrollUpArrow>
  );
}

function SelectScrollDownButton({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof SelectScrollDownArrow>, "className"> & {
  className?: string;
}) {
  return (
    <SelectScrollDownArrow
      className={cn(
        "flex cursor-default items-center justify-center py-1",
        className
      )}
      render={partRender({
        slot: "select-scroll-down-button",
        tag: "div",
        render,
      })}
      {...props}
    >
      <ChevronDownIcon className="size-4" />
    </SelectScrollDownArrow>
  );
}

export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
};
