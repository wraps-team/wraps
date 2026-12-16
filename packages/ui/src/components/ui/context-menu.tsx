"use client";

import {
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuContextTrigger,
  MenuGroup,
  MenuItem,
  MenuItemIndicator,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
} from "@ui-sdk/react/menu";
import { stopMenuClick } from "@wraps/ui/lib/menu-click";
import { usePopupContainer } from "@wraps/ui/lib/popup-container";
import { partRender } from "@wraps/ui/lib/render";
import { cn } from "@wraps/ui/lib/utils";
import { CheckIcon, ChevronRightIcon, CircleIcon } from "lucide-react";
import * as React from "react";

function ContextMenu({
  modal = true,
  ...props
}: React.ComponentProps<typeof Menu>) {
  const container = usePopupContainer();
  return <Menu container={container} modal={modal} {...props} />;
}

function ContextMenuTrigger({
  render,
  ...props
}: React.ComponentProps<typeof MenuContextTrigger>) {
  return (
    <MenuContextTrigger
      render={partRender({
        slot: "context-menu-trigger",
        tag: "div",
        render,
      })}
      {...props}
    />
  );
}

function ContextMenuContent({
  className,
  collisionPadding = 0,
  render,
  onClick,
  ...props
}: Omit<React.ComponentProps<typeof MenuContent>, "className"> & {
  className?: string;
}) {
  return (
    <MenuContent
      className={cn(
        "data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 max-h-(--available-height) min-w-[8rem] origin-(--transform-origin) overflow-y-auto overflow-x-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-md data-closed:animate-out data-open:animate-in",
        className
      )}
      collisionPadding={collisionPadding}
      onClick={(event) => {
        stopMenuClick(event);
        onClick?.(event);
      }}
      render={partRender({ slot: "context-menu-content", tag: "div", render })}
      {...props}
    />
  );
}

function ContextMenuGroup({
  render,
  ...props
}: React.ComponentProps<typeof MenuGroup>) {
  return (
    <MenuGroup
      render={partRender({ slot: "context-menu-group", tag: "div", render })}
      {...props}
    />
  );
}

function ContextMenuItem({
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
      render={partRender({ slot: "context-menu-item", tag: "div", render })}
      {...props}
    />
  );
}

function ContextMenuCheckboxItem({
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
        slot: "context-menu-checkbox-item",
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

function ContextMenuRadioGroup({
  render,
  ...props
}: React.ComponentProps<typeof MenuRadioGroup>) {
  return (
    <MenuRadioGroup
      render={partRender({
        slot: "context-menu-radio-group",
        tag: "div",
        render,
      })}
      {...props}
    />
  );
}

function ContextMenuRadioItem({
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
        slot: "context-menu-radio-item",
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
function ContextMenuLabel({
  className,
  inset,
  ...props
}: React.ComponentProps<"div"> & {
  inset?: boolean;
}) {
  return (
    <div
      className={cn(
        "px-2 py-1.5 font-medium text-foreground text-sm data-[inset]:pl-8",
        className
      )}
      data-inset={inset}
      data-slot="context-menu-label"
      {...props}
    />
  );
}

function ContextMenuSeparator({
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
        slot: "context-menu-separator",
        tag: "div",
        render,
      })}
      {...props}
    />
  );
}

function ContextMenuShortcut({
  className,
  ...props
}: React.ComponentProps<"span">) {
  return (
    <span
      className={cn(
        "ml-auto text-muted-foreground text-xs tracking-widest",
        className
      )}
      data-slot="context-menu-shortcut"
      {...props}
    />
  );
}

function ContextMenuSub({ ...props }: React.ComponentProps<typeof MenuSub>) {
  return <MenuSub {...props} />;
}

function ContextMenuSubTrigger({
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
        "flex cursor-default select-none items-center rounded-sm px-2 py-1.5 text-sm outline-hidden focus:bg-accent focus:text-accent-foreground data-open:bg-accent data-[inset]:pl-8 data-open:text-accent-foreground [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0",
        className
      )}
      data-inset={inset}
      render={partRender({
        slot: "context-menu-sub-trigger",
        tag: "div",
        render,
      })}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ml-auto" />
    </MenuSubTrigger>
  );
}

function ContextMenuSubContent({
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
        slot: "context-menu-sub-content",
        tag: "div",
        render,
      })}
      {...props}
    />
  );
}

export {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuLabel,
  ContextMenuItem,
  ContextMenuCheckboxItem,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubTrigger,
  ContextMenuSubContent,
};
