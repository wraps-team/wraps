"use client";

import {
  TooltipArrow,
  TooltipContent as TooltipContentRoot,
  Tooltip as TooltipRoot,
  TooltipTrigger as TooltipTriggerRoot,
} from "@ui-sdk/react/tooltip";
import { usePopupContainer } from "@wraps/ui/lib/popup-container";
import { partRender } from "@wraps/ui/lib/render";
import { cn } from "@wraps/ui/lib/utils";
import type * as React from "react";

// UI SDK shares the open delay between tooltips without a provider, so this
// only keeps the old import working. Radix's per-Tooltip provider always reset
// the delay to 0, so no caller's `delayDuration` was ever honoured.
function TooltipProvider({ children }: { children?: React.ReactNode }) {
  return <>{children}</>;
}

function Tooltip({
  delay = 0,
  ...props
}: React.ComponentProps<typeof TooltipRoot>) {
  const container = usePopupContainer();
  return <TooltipRoot container={container} delay={delay} {...props} />;
}

function TooltipTrigger({
  render,
  ...props
}: React.ComponentProps<typeof TooltipTriggerRoot>) {
  return (
    <TooltipTriggerRoot
      render={partRender({
        slot: "tooltip-trigger",
        tag: "button",
        render,
        button: true,
      })}
      {...props}
    />
  );
}

// Radix pushed the content off its trigger by the arrow's height as well; UI SDK
// does not. The arrow is `size-2.5`.
const ARROW_SIZE = 10;

function TooltipContent({
  className,
  sideOffset = 0,
  collisionPadding = 0,
  children,
  ...props
}: Omit<
  React.ComponentProps<typeof TooltipContentRoot>,
  "className" | "children"
> & {
  className?: string;
  children?: React.ReactNode;
}) {
  return (
    <TooltipContentRoot
      className={cn(
        "fade-in-0 zoom-in-95 data-closed:fade-out-0 data-closed:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 w-fit origin-(--transform-origin) animate-in text-balance rounded-md bg-foreground px-3 py-1.5 text-background text-xs data-closed:animate-out",
        className
      )}
      collisionPadding={collisionPadding}
      data-slot="tooltip-content"
      sideOffset={sideOffset + ARROW_SIZE}
      {...props}
    >
      {children}
      <TooltipArrow className="z-50 size-2.5 translate-y-[calc(-50%_-_2px)] rotate-45 rounded-sm bg-foreground fill-foreground data-[side=bottom]:top-1 data-[side=left]:top-1/2! data-[side=left]:-right-1 data-[side=left]:-translate-y-1/2 data-[side=right]:top-1/2! data-[side=right]:-left-1 data-[side=right]:-translate-y-1/2 data-[side=top]:-bottom-2.5" />
    </TooltipContentRoot>
  );
}

export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider };
