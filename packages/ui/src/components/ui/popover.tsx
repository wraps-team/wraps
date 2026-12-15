"use client";

import {
  PopoverContent as PopoverContentRoot,
  Popover as PopoverRoot,
  PopoverTrigger as PopoverTriggerRoot,
} from "@ui-sdk/react/popover";
import { usePopupContainer } from "@wraps/ui/lib/popup-container";
import { partRender } from "@wraps/ui/lib/render";
import { cn } from "@wraps/ui/lib/utils";
import type * as React from "react";

function Popover({ ...props }: React.ComponentProps<typeof PopoverRoot>) {
  const container = usePopupContainer();
  return <PopoverRoot container={container} {...props} />;
}

function PopoverTrigger({
  render,
  ...props
}: React.ComponentProps<typeof PopoverTriggerRoot>) {
  return (
    <PopoverTriggerRoot
      render={partRender({
        slot: "popover-trigger",
        tag: "button",
        render,
        button: true,
      })}
      {...props}
    />
  );
}

function PopoverContent({
  className,
  align = "center",
  sideOffset = 4,
  collisionPadding = 0,
  ...props
}: Omit<React.ComponentProps<typeof PopoverContentRoot>, "className"> & {
  className?: string;
}) {
  return (
    <PopoverContentRoot
      align={align}
      className={cn(
        "data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 w-72 origin-(--transform-origin) rounded-md border bg-popover p-4 text-popover-foreground shadow-md outline-hidden data-closed:animate-out data-open:animate-in",
        className
      )}
      collisionPadding={collisionPadding}
      data-slot="popover-content"
      sideOffset={sideOffset}
      {...props}
    />
  );
}

export { Popover, PopoverTrigger, PopoverContent };
