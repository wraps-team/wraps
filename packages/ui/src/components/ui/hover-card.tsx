"use client";

import {
  HoverCardContent as HoverCardContentRoot,
  HoverCard as HoverCardRoot,
  HoverCardTrigger as HoverCardTriggerRoot,
} from "@ui-sdk/react/hover-card";
import { usePopupContainer } from "@wraps/ui/lib/popup-container";
import { cn } from "@wraps/ui/lib/utils";
import type * as React from "react";

// Radix opened after 700ms; UI SDK's default is 600ms.
function HoverCard({
  delay = 700,
  ...props
}: React.ComponentProps<typeof HoverCardRoot>) {
  const container = usePopupContainer();
  return <HoverCardRoot container={container} delay={delay} {...props} />;
}

function HoverCardTrigger({
  ...props
}: React.ComponentProps<typeof HoverCardTriggerRoot>) {
  return <HoverCardTriggerRoot data-slot="hover-card-trigger" {...props} />;
}

function HoverCardContent({
  className,
  align = "center",
  sideOffset = 4,
  collisionPadding = 0,
  ...props
}: Omit<React.ComponentProps<typeof HoverCardContentRoot>, "className"> & {
  className?: string;
}) {
  return (
    <HoverCardContentRoot
      align={align}
      className={cn(
        "data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 w-64 origin-(--transform-origin) rounded-md border bg-popover p-4 text-popover-foreground shadow-md outline-hidden data-closed:animate-out data-open:animate-in",
        className
      )}
      collisionPadding={collisionPadding}
      data-slot="hover-card-content"
      sideOffset={sideOffset}
      {...props}
    />
  );
}

export { HoverCard, HoverCardTrigger, HoverCardContent };
