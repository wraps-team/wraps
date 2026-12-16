"use client";

import {
  TabsList as TabsListPrimitive,
  TabsPanel,
  Tabs as TabsRoot,
  TabsTab,
} from "@ui-sdk/react/tabs";
import { partRender } from "@wraps/ui/lib/render";
import { cn } from "@wraps/ui/lib/utils";
import type * as React from "react";

type TabsDetails = Parameters<
  NonNullable<React.ComponentProps<typeof TabsRoot<string>>["onValueChange"]>
>[1];

// Radix's Tabs took and gave plain strings; UI SDK gives `null` when nothing
// is selected. The wrapper keeps Radix's contract: `""` both ways.
function Tabs({
  className,
  render,
  value,
  defaultValue,
  onValueChange,
  ...props
}: Omit<
  React.ComponentProps<typeof TabsRoot<string>>,
  "className" | "value" | "defaultValue" | "onValueChange"
> & {
  className?: string;
  value?: string | null;
  defaultValue?: string | null;
  onValueChange?: (value: string, details: TabsDetails) => void;
}) {
  return (
    <TabsRoot<string>
      className={cn("flex flex-col gap-2", className)}
      render={partRender({
        slot: "tabs",
        tag: "div",
        render: render as never,
      })}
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

function TabsList({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof TabsListPrimitive>, "className"> & {
  className?: string;
}) {
  return (
    <TabsListPrimitive
      className={cn(
        "inline-flex h-9 w-fit items-center justify-center rounded-lg bg-muted p-[3px] text-muted-foreground",
        className
      )}
      render={partRender({ slot: "tabs-list", tag: "div", render })}
      {...props}
    />
  );
}

function TabsTrigger({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof TabsTab>, "className"> & {
  className?: string;
}) {
  return (
    <TabsTab
      className={cn(
        "inline-flex h-[calc(100%-1px)] flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-transparent px-2 py-1 font-medium text-foreground text-sm transition-[color,box-shadow] focus-visible:border-ring focus-visible:outline-1 focus-visible:outline-ring focus-visible:ring-[3px] focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 data-selected:bg-background dark:text-muted-foreground dark:data-selected:border-input dark:data-selected:bg-input/30 dark:data-selected:text-foreground [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        className
      )}
      render={partRender({
        slot: "tabs-trigger",
        tag: "button",
        render,
        button: true,
      })}
      {...props}
    />
  );
}

function TabsContent({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof TabsPanel>, "className"> & {
  className?: string;
}) {
  return (
    <TabsPanel
      className={cn("flex-1 outline-none", className)}
      render={partRender({ slot: "tabs-content", tag: "div", render })}
      {...props}
    />
  );
}

export { Tabs, TabsList, TabsTrigger, TabsContent };
