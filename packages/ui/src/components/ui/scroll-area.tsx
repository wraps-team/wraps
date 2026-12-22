"use client";

import {
  ScrollAreaContent,
  ScrollAreaCorner,
  ScrollArea as ScrollAreaRoot,
  ScrollAreaScrollbar,
  ScrollAreaThumb,
  ScrollAreaViewport,
} from "@ui-sdk/react/scroll-area";
import { cn } from "@wraps/ui/lib/utils";
import type * as React from "react";

function ScrollArea({
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof ScrollAreaRoot>, "className"> & {
  className?: string;
}) {
  return (
    <ScrollAreaRoot
      className={cn("relative", className)}
      data-slot="scroll-area"
      {...props}
    >
      <ScrollAreaViewport
        className="size-full overflow-x-hidden! rounded-[inherit] outline-none transition-[color,box-shadow] focus-visible:outline-1 focus-visible:ring-[3px] focus-visible:ring-ring"
        data-slot="scroll-area-viewport"
      >
        {/* Radix wrapped the content in a table so wide content sized the
            scroller; keep that layout. */}
        <ScrollAreaContent className="table min-w-full">
          {children}
        </ScrollAreaContent>
      </ScrollAreaViewport>
      <ScrollBar />
      <ScrollAreaCorner />
    </ScrollAreaRoot>
  );
}

function ScrollBar({
  className,
  orientation = "vertical",
  ...props
}: Omit<React.ComponentProps<typeof ScrollAreaScrollbar>, "className"> & {
  className?: string;
}) {
  return (
    <ScrollAreaScrollbar
      className={cn(
        "flex touch-none select-none p-px opacity-0 transition-[color,opacity] data-visible:opacity-100",
        orientation === "vertical" &&
          "h-full w-2.5 border-l border-l-transparent",
        orientation === "horizontal" &&
          "h-2.5 flex-col border-t border-t-transparent",
        className
      )}
      data-slot="scroll-area-scrollbar"
      orientation={orientation}
      {...props}
    >
      <ScrollAreaThumb
        className="relative flex-1 rounded-full bg-border"
        data-slot="scroll-area-thumb"
      />
    </ScrollAreaScrollbar>
  );
}

export { ScrollArea, ScrollBar };
