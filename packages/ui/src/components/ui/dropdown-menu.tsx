"use client";

import {
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuGroup,
  MenuItem,
  MenuItemIndicator,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
  MenuTrigger,
} from "@ui-sdk/react/menu";
import { stopMenuClick } from "@wraps/ui/lib/menu-click";
import { usePopupContainer } from "@wraps/ui/lib/popup-container";
import { partRender } from "@wraps/ui/lib/render";
import { cn } from "@wraps/ui/lib/utils";
import { CheckIcon, ChevronRightIcon, CircleIcon } from "lucide-react";
import * as React from "react";

function DropdownMenu({
  modal = true,
  ...props
}: React.ComponentProps<typeof Menu>) {
  const container = usePopupContainer();
  return <Menu container={container} modal={modal} {...props} />;
}

function DropdownMenuTrigger({
  render,
  ...props
}: React.ComponentProps<typeof MenuTrigger>) {
  return (
    <MenuTrigger
      render={partRender({
        slot: "dropdown-menu-trigger",
        tag: "button",
        render,
        button: true,
      })}
      {...props}
    />
  );
}

function DropdownMenuContent({
  className,
  collisionPadding = 0,
  align = "center",
  sideOffset = 4,
  render,
  onClick,
  ...props
}: Omit<React.ComponentProps<typeof MenuContent>, "className"> & {
  className?: string;
}) {
  return (
    <MenuContent
      align={align}
      className={cn(
        "data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 max-h-(--available-height) min-w-[8rem] origin-(--transform-origin) overflow-y-auto overflow-x-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-md data-closed:animate-out data-open:animate-in",
        className
      )}
      collisionPadding={collisionPadding}
      onClick={(event) => {
        stopMenuClick(event);
        onClick?.(event);
      }}
      render={partRender({ slot: "dropdown-menu-content", tag: "div", render })}
      sideOffset={sideOffset}
      {...props}
    />
  );
}

function DropdownMenuGroup({
  render,
  ...props
}: React.ComponentProps<typeof MenuGroup>) {
  return (
    <MenuGroup
      render={partRender({ slot: "dropdown-menu-group", tag: "div", render })}
      {...props}
    />
  );
}

function DropdownMenuItem({
  className,
  inset,
  variant = "default",
  render,
  ...props
}: Omit<React.ComponentProps<typeof MenuItem>, "className" | "onClick"> & {
  className?: string;
  inset?: boolean;
  variant?: "default" | "destructive";
}) {
  return (
    <MenuItem
      className={cn(
        "data-[variant=destructive]:*:[svg]:!text-destructive relative flex cursor-default select-none items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-hidden focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[inset]:pl-8 data-[variant=destructive]:text-destructive data-[disabled]:opacity-50 data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive dark:data-[variant=destructive]:focus:bg-destructive/20 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0",
        className
      )}
      data-inset={inset}
      data-variant={variant}
      render={partRender({ slot: "dropdown-menu-item", tag: "div", render })}
      {...props}
    />
  );
}

function DropdownMenuCheckboxItem({
  className,
  children,
  closeOnSelect = true,
  value,
  render,
  ...props
}: Omit<
  React.ComponentProps<typeof MenuCheckboxItem>,
  "className" | "value" | "children" | "onClick"
> & {
  children?: React.ReactNode;
  className?: string;
  /** Identifies the item in the menu's `onCheckedChange`; generated when omitted. */
  value?: string;
}) {
  const id = React.useId();
  return (
    <MenuCheckboxItem
      className={cn(
        "relative flex cursor-default select-none items-center gap-2 rounded-sm py-1.5 pr-2 pl-8 text-sm outline-hidden focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        className
      )}
      closeOnSelect={closeOnSelect}
      render={partRender({
        slot: "dropdown-menu-checkbox-item",
        tag: "div",
        render,
      })}
      value={value ?? id}
      {...props}
    >
      <span className="pointer-events-none absolute left-2 flex size-3.5 items-center justify-center">
        <MenuItemIndicator>
          <CheckIcon className="size-4" />
        </MenuItemIndicator>
      </span>
      {children}
    </MenuCheckboxItem>
  );
}

function DropdownMenuRadioGroup({
  render,
  ...props
}: React.ComponentProps<typeof MenuRadioGroup>) {
  return (
    <MenuRadioGroup
      render={partRender({
        slot: "dropdown-menu-radio-group",
        tag: "div",
        render,
      })}
      {...props}
    />
  );
}

function DropdownMenuRadioItem({
  className,
  children,
  closeOnSelect = true,
  render,
  ...props
}: Omit<
  React.ComponentProps<typeof MenuRadioItem>,
  "className" | "children" | "onClick"
> & {
  children?: React.ReactNode;
  className?: string;
}) {
  return (
    <MenuRadioItem
      className={cn(
        "relative flex cursor-default select-none items-center gap-2 rounded-sm py-1.5 pr-2 pl-8 text-sm outline-hidden focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        className
      )}
      closeOnSelect={closeOnSelect}
      render={partRender({
        slot: "dropdown-menu-radio-item",
        tag: "div",
        render,
      })}
      {...props}
    >
      <span className="pointer-events-none absolute left-2 flex size-3.5 items-center justify-center">
        <MenuItemIndicator>
          <CircleIcon className="size-2 fill-current" />
        </MenuItemIndicator>
      </span>
      {children}
    </MenuRadioItem>
  );
}

// A plain element, like Radix's Label: UI SDK's group label only works inside
// a group, and these labels sit anywhere in the content.
function DropdownMenuLabel({
  className,
  inset,
  ...props
}: React.ComponentProps<"div"> & {
  inset?: boolean;
}) {
  return (
    <div
      className={cn(
        "px-2 py-1.5 font-medium text-sm data-[inset]:pl-8",
        className
      )}
      data-inset={inset}
      data-slot="dropdown-menu-label"
      {...props}
    />
  );
}

function DropdownMenuSeparator({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof MenuSeparator>, "className"> & {
  className?: string;
}) {
  return (
    <MenuSeparator
      className={cn("-mx-1 my-1 h-px bg-border", className)}
      render={partRender({
        slot: "dropdown-menu-separator",
        tag: "div",
        render,
      })}
      {...props}
    />
  );
}

function DropdownMenuShortcut({
  className,
  ...props
}: React.ComponentProps<"span">) {
  return (
    <span
      className={cn(
        "ml-auto text-muted-foreground text-xs tracking-widest",
        className
      )}
      data-slot="dropdown-menu-shortcut"
      {...props}
    />
  );
}

function DropdownMenuSub({ ...props }: React.ComponentProps<typeof MenuSub>) {
  return <MenuSub {...props} />;
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  render,
  ...props
}: Omit<
  React.ComponentProps<typeof MenuSubTrigger>,
  "className" | "children"
> & {
  children?: React.ReactNode;
  className?: string;
  inset?: boolean;
}) {
  return (
    <MenuSubTrigger
      className={cn(
        "flex cursor-default select-none items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-hidden focus:bg-accent focus:text-accent-foreground data-open:bg-accent data-[inset]:pl-8 data-open:text-accent-foreground [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0",
        className
      )}
      data-inset={inset}
      render={partRender({
        slot: "dropdown-menu-sub-trigger",
        tag: "div",
        render,
      })}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ml-auto size-4" />
    </MenuSubTrigger>
  );
}

function DropdownMenuSubContent({
  className,
  collisionPadding = 0,
  alignOffset = 0,
  render,
  ...props
}: Omit<React.ComponentProps<typeof MenuSubContent>, "className"> & {
  className?: string;
}) {
  return (
    <MenuSubContent
      alignOffset={alignOffset}
      className={cn(
        "data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 min-w-[8rem] origin-(--transform-origin) overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-lg data-closed:animate-out data-open:animate-in",
        className
      )}
      collisionPadding={collisionPadding}
      render={partRender({
        slot: "dropdown-menu-sub-content",
        tag: "div",
        render,
      })}
      {...props}
    />
  );
}

export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
};
