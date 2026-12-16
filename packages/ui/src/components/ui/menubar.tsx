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
import { Menubar as MenubarRoot } from "@ui-sdk/react/menubar";
import { stopMenuClick } from "@wraps/ui/lib/menu-click";
import { usePopupContainer } from "@wraps/ui/lib/popup-container";
import { partRender } from "@wraps/ui/lib/render";
import { cn } from "@wraps/ui/lib/utils";
import { CheckIcon, ChevronRightIcon, CircleIcon } from "lucide-react";
import * as React from "react";

function Menubar({
  className,
  modal = false,
  ...props
}: Omit<React.ComponentProps<typeof MenubarRoot>, "className"> & {
  className?: string;
}) {
  return (
    <MenubarRoot
      className={cn(
        "flex h-9 items-center gap-1 rounded-md border bg-background p-1",
        className
      )}
      data-slot="menubar"
      modal={modal}
      {...props}
    />
  );
}

function MenubarMenu({ ...props }: React.ComponentProps<typeof Menu>) {
  const container = usePopupContainer();
  return <Menu container={container} {...props} />;
}

function MenubarTrigger({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof MenuTrigger>, "className"> & {
  className?: string;
}) {
  return (
    <MenuTrigger
      className={cn(
        "flex select-none items-center rounded-sm px-2 py-1 font-medium text-sm outline-hidden focus:bg-accent focus:text-accent-foreground data-open:bg-accent data-open:text-accent-foreground",
        className
      )}
      render={partRender({
        slot: "menubar-trigger",
        tag: "button",
        render,
        button: true,
      })}
      {...props}
    />
  );
}

function MenubarContent({
  className,
  collisionPadding = 0,
  align = "start",
  alignOffset = -4,
  sideOffset = 8,
  render,
  onClick,
  ...props
}: Omit<React.ComponentProps<typeof MenuContent>, "className"> & {
  className?: string;
}) {
  return (
    <MenuContent
      align={align}
      alignOffset={alignOffset}
      className={cn(
        "data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 min-w-[12rem] origin-(--transform-origin) overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-md data-open:animate-in",
        className
      )}
      collisionPadding={collisionPadding}
      onClick={(event) => {
        stopMenuClick(event);
        onClick?.(event);
      }}
      render={partRender({ slot: "menubar-content", tag: "div", render })}
      sideOffset={sideOffset}
      {...props}
    />
  );
}

function MenubarGroup({
  render,
  ...props
}: React.ComponentProps<typeof MenuGroup>) {
  return (
    <MenuGroup
      render={partRender({ slot: "menubar-group", tag: "div", render })}
      {...props}
    />
  );
}

function MenubarItem({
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
      render={partRender({ slot: "menubar-item", tag: "div", render })}
      {...props}
    />
  );
}

function MenubarCheckboxItem({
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
        "relative flex cursor-default select-none items-center gap-2 rounded-xs py-1.5 pr-2 pl-8 text-sm outline-hidden focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        className
      )}
      closeOnSelect={closeOnSelect}
      render={partRender({
        slot: "menubar-checkbox-item",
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

function MenubarRadioGroup({
  render,
  ...props
}: React.ComponentProps<typeof MenuRadioGroup>) {
  return (
    <MenuRadioGroup
      render={partRender({ slot: "menubar-radio-group", tag: "div", render })}
      {...props}
    />
  );
}

function MenubarRadioItem({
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
        "relative flex cursor-default select-none items-center gap-2 rounded-xs py-1.5 pr-2 pl-8 text-sm outline-hidden focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        className
      )}
      closeOnSelect={closeOnSelect}
      render={partRender({
        slot: "menubar-radio-item",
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
function MenubarLabel({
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
      data-slot="menubar-label"
      {...props}
    />
  );
}

function MenubarSeparator({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof MenuSeparator>, "className"> & {
  className?: string;
}) {
  return (
    <MenuSeparator
      className={cn("-mx-1 my-1 h-px bg-border", className)}
      render={partRender({ slot: "menubar-separator", tag: "div", render })}
      {...props}
    />
  );
}

function MenubarShortcut({
  className,
  ...props
}: React.ComponentProps<"span">) {
  return (
    <span
      className={cn(
        "ml-auto text-muted-foreground text-xs tracking-widest",
        className
      )}
      data-slot="menubar-shortcut"
      {...props}
    />
  );
}

function MenubarSub({ ...props }: React.ComponentProps<typeof MenuSub>) {
  return <MenuSub {...props} />;
}

function MenubarSubTrigger({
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
        "flex cursor-default select-none items-center rounded-sm px-2 py-1.5 text-sm outline-none focus:bg-accent focus:text-accent-foreground data-open:bg-accent data-[inset]:pl-8 data-open:text-accent-foreground",
        className
      )}
      data-inset={inset}
      render={partRender({
        slot: "menubar-sub-trigger",
        tag: "div",
        render,
      })}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ml-auto h-4 w-4" />
    </MenuSubTrigger>
  );
}

function MenubarSubContent({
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
      render={partRender({ slot: "menubar-sub-content", tag: "div", render })}
      {...props}
    />
  );
}

export {
  Menubar,
  MenubarMenu,
  MenubarTrigger,
  MenubarContent,
  MenubarGroup,
  MenubarLabel,
  MenubarItem,
  MenubarCheckboxItem,
  MenubarRadioGroup,
  MenubarRadioItem,
  MenubarSeparator,
  MenubarShortcut,
  MenubarSub,
  MenubarSubTrigger,
  MenubarSubContent,
};
