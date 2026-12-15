"use client";

import {
  DrawerBackdrop,
  DrawerClose as DrawerCloseRoot,
  DrawerContent as DrawerContentRoot,
  DrawerDescription as DrawerDescriptionRoot,
  Drawer as DrawerRoot,
  DrawerTitle as DrawerTitleRoot,
  DrawerTrigger as DrawerTriggerRoot,
} from "@ui-sdk/react/drawer";
import { usePopupContainer } from "@wraps/ui/lib/popup-container";
import { partRender } from "@wraps/ui/lib/render";
import { cn } from "@wraps/ui/lib/utils";
import type * as React from "react";

// vaul called the edge `direction` and defaulted it to the bottom.
function Drawer({
  direction = "bottom",
  ...props
}: Omit<React.ComponentProps<typeof DrawerRoot>, "side"> & {
  direction?: "top" | "right" | "bottom" | "left";
}) {
  const container = usePopupContainer();
  return <DrawerRoot container={container} side={direction} {...props} />;
}

function DrawerTrigger({
  render,
  ...props
}: React.ComponentProps<typeof DrawerTriggerRoot>) {
  return (
    <DrawerTriggerRoot
      render={partRender({
        slot: "drawer-trigger",
        tag: "button",
        render,
        button: true,
      })}
      {...props}
    />
  );
}

function DrawerClose({
  render,
  ...props
}: React.ComponentProps<typeof DrawerCloseRoot>) {
  return (
    <DrawerCloseRoot
      render={partRender({
        slot: "drawer-close",
        tag: "button",
        render,
        button: true,
      })}
      {...props}
    />
  );
}

function DrawerOverlay({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof DrawerBackdrop>, "className"> & {
  className?: string;
}) {
  return (
    <DrawerBackdrop
      className={cn("fixed inset-0 z-50 bg-black/50", className)}
      render={partRender({ slot: "drawer-overlay", tag: "div", render })}
      {...props}
    />
  );
}

function DrawerContent({
  className,
  children,
  ...props
}: Omit<
  React.ComponentProps<typeof DrawerContentRoot>,
  "className" | "children"
> & {
  className?: string;
  children?: React.ReactNode;
}) {
  return (
    <>
      <DrawerOverlay />
      <DrawerContentRoot
        className={cn(
          "group/drawer-content z-50 flex h-auto flex-col bg-background",
          "data-[side=top]:max-h-[80vh] data-[side=top]:rounded-b-lg data-[side=top]:border-b",
          "data-[side=bottom]:max-h-[80vh] data-[side=bottom]:rounded-t-lg data-[side=bottom]:border-t",
          "data-[side=right]:h-full data-[side=right]:w-3/4 data-[side=right]:border-l data-[side=right]:sm:max-w-sm",
          "data-[side=left]:h-full data-[side=left]:w-3/4 data-[side=left]:border-r data-[side=left]:sm:max-w-sm",
          className
        )}
        data-slot="drawer-content"
        {...props}
      >
        <div className="mx-auto mt-4 hidden h-2 w-[100px] shrink-0 rounded-full bg-muted group-data-[side=bottom]/drawer-content:block" />
        {children}
      </DrawerContentRoot>
    </>
  );
}

function DrawerHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "flex flex-col gap-0.5 p-4 group-data-[side=bottom]/drawer-content:text-center group-data-[side=top]/drawer-content:text-center md:gap-1.5 md:text-left",
        className
      )}
      data-slot="drawer-header"
      {...props}
    />
  );
}

function DrawerFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("mt-auto flex flex-col gap-2 p-4", className)}
      data-slot="drawer-footer"
      {...props}
    />
  );
}

function DrawerTitle({
  className,
  ...props
}: Omit<React.ComponentProps<typeof DrawerTitleRoot>, "className"> & {
  className?: string;
}) {
  return (
    <DrawerTitleRoot
      className={cn("font-semibold text-foreground", className)}
      data-slot="drawer-title"
      {...props}
    />
  );
}

function DrawerDescription({
  className,
  ...props
}: Omit<React.ComponentProps<typeof DrawerDescriptionRoot>, "className"> & {
  className?: string;
}) {
  return (
    <DrawerDescriptionRoot
      className={cn("text-muted-foreground text-sm", className)}
      data-slot="drawer-description"
      {...props}
    />
  );
}

export {
  Drawer,
  DrawerOverlay,
  DrawerTrigger,
  DrawerClose,
  DrawerContent,
  DrawerHeader,
  DrawerFooter,
  DrawerTitle,
  DrawerDescription,
};
