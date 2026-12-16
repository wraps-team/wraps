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

/**
 * `cards` is the marketing site's setup chooser: bordered, square options that
 * fill with the foreground colour when chosen, instead of a pill.
 */
type TabsAppearance = "default" | "cards";

type TabsDetails = Parameters<
  NonNullable<React.ComponentProps<typeof TabsRoot<string>>["onValueChange"]>
>[1];

// Radix's Tabs took and gave plain strings; UI SDK gives `null` when nothing
// is selected. The wrapper keeps Radix's contract: `""` both ways.
function Tabs({
  className,
  appearance = "default",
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
  appearance?: TabsAppearance;
  value?: string | null;
  defaultValue?: string | null;
  onValueChange?: (value: string, details: TabsDetails) => void;
}) {
  return (
    <TabsRoot<string>
      className={cn(
        "flex flex-col",
        appearance === "cards" ? "gap-0" : "gap-2",
        className
      )}
      render={partRender({
        slot: "tabs",
        tag: "div",
        render,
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
  appearance = "default",
  render,
  ...props
}: Omit<React.ComponentProps<typeof TabsListPrimitive>, "className"> & {
  className?: string;
  appearance?: TabsAppearance;
}) {
  return (
    <TabsListPrimitive
      className={cn(
        appearance === "cards"
          ? "grid h-auto w-full items-stretch justify-normal rounded-none bg-transparent p-0 text-foreground"
          : "inline-flex h-9 w-fit items-center justify-center rounded-lg bg-muted p-[3px] text-muted-foreground",
        className
      )}
      render={partRender({ slot: "tabs-list", tag: "div", render })}
      {...props}
    />
  );
}

const CARD_TRIGGER =
  "h-auto flex-1 cursor-pointer flex-col items-start justify-start gap-0.5 whitespace-normal rounded-none border border-border px-4 py-3 text-left font-normal text-base text-foreground transition-none focus-visible:border-border focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2 focus-visible:ring-0 data-selected:border-foreground data-selected:bg-foreground data-selected:text-background dark:text-foreground dark:data-selected:border-foreground dark:data-selected:bg-foreground dark:data-selected:text-background";

function TabsTrigger({
  className,
  appearance = "default",
  render,
  ...props
}: Omit<React.ComponentProps<typeof TabsTab>, "className"> & {
  className?: string;
  appearance?: TabsAppearance;
}) {
  return (
    <TabsTab
      className={cn(
        "inline-flex h-[calc(100%-1px)] flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-md border border-transparent px-2 py-1 font-medium text-foreground text-sm transition-[color,box-shadow] focus-visible:border-ring focus-visible:outline-1 focus-visible:outline-ring focus-visible:ring-[3px] focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 data-selected:bg-background dark:text-muted-foreground dark:data-selected:border-input dark:data-selected:bg-input/30 dark:data-selected:text-foreground [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
        appearance === "cards" && CARD_TRIGGER,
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
  appearance = "default",
  render,
  ...props
}: Omit<React.ComponentProps<typeof TabsPanel>, "className"> & {
  className?: string;
  appearance?: TabsAppearance;
}) {
  return (
    <TabsPanel
      className={cn(
        "flex-1 outline-none",
        appearance === "cards" &&
          "focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring focus-visible:outline-offset-4",
        className
      )}
      render={partRender({ slot: "tabs-content", tag: "div", render })}
      {...props}
    />
  );
}

export { Tabs, TabsList, TabsTrigger, TabsContent };
