"use client";

// A search field over a list of commands, on UI SDK's Command. `command.tsx`
// is cmdk's, for the command palette.

import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@ui-sdk/react/command";
import { partRender } from "@wraps/ui/lib/render";
import { cn } from "@wraps/ui/lib/utils";
import { SearchIcon } from "lucide-react";
import type * as React from "react";

function CommandMenu({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof Command>, "className"> & {
  className?: string;
}) {
  return (
    <Command
      className={cn("flex w-full flex-col overflow-hidden", className)}
      render={partRender({ slot: "command-menu", tag: "div", render })}
      {...props}
    />
  );
}

function CommandMenuInput({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof CommandInput>, "className"> & {
  className?: string;
}) {
  return (
    <div className="flex h-9 items-center gap-2 border-b px-3">
      <SearchIcon className="size-4 shrink-0 opacity-50" />
      <CommandInput
        className={cn(
          "h-full w-full bg-transparent text-sm outline-hidden placeholder:text-muted-foreground",
          className
        )}
        render={partRender({
          slot: "command-menu-input",
          tag: "input",
          render,
        })}
        {...props}
      />
    </div>
  );
}

function CommandMenuList({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof CommandList>, "className"> & {
  className?: string;
}) {
  return (
    <CommandList
      className={cn(
        "max-h-80 scroll-py-1 overflow-y-auto overflow-x-hidden p-1",
        className
      )}
      render={partRender({ slot: "command-menu-list", tag: "div", render })}
      {...props}
    />
  );
}

function CommandMenuItem({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof CommandItem>, "className"> & {
  className?: string;
}) {
  return (
    <CommandItem
      className={cn(
        "relative flex cursor-default select-none items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-hidden data-highlighted:bg-accent data-highlighted:text-accent-foreground data-disabled:pointer-events-none data-disabled:opacity-50",
        className
      )}
      render={partRender({ slot: "command-menu-item", tag: "div", render })}
      {...props}
    />
  );
}

function CommandMenuEmpty({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof CommandEmpty>, "className"> & {
  className?: string;
}) {
  return (
    <CommandEmpty
      // It stays on the page to be announced, so it takes no room until it speaks.
      className={cn("py-6 text-center text-sm empty:py-0", className)}
      render={partRender({ slot: "command-menu-empty", tag: "div", render })}
      {...props}
    />
  );
}

export {
  CommandMenu,
  CommandMenuInput,
  CommandMenuList,
  CommandMenuItem,
  CommandMenuEmpty,
};
