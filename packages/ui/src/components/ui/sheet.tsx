"use client";

import {
  DialogBackdrop as SheetBackdrop,
  DialogClose as SheetCloseRoot,
  DialogContent as SheetContentRoot,
  DialogDescription as SheetDescriptionRoot,
  Dialog as SheetRoot,
  DialogTitle as SheetTitleRoot,
  DialogTrigger as SheetTriggerRoot,
} from "@ui-sdk/react/dialog";
import { usePopupContainer } from "@wraps/ui/lib/popup-container";
import { partRender } from "@wraps/ui/lib/render";
import { cn } from "@wraps/ui/lib/utils";
import { XIcon } from "lucide-react";
import type * as React from "react";

function Sheet({ ...props }: React.ComponentProps<typeof SheetRoot>) {
  const container = usePopupContainer();
  return <SheetRoot container={container} {...props} />;
}

function SheetTrigger({
  render,
  ...props
}: React.ComponentProps<typeof SheetTriggerRoot>) {
  return (
    <SheetTriggerRoot
      render={partRender({
        slot: "sheet-trigger",
        tag: "button",
        render,
        button: true,
      })}
      {...props}
    />
  );
}

function SheetClose({
  render,
  ...props
}: React.ComponentProps<typeof SheetCloseRoot>) {
  return (
    <SheetCloseRoot
      render={partRender({
        slot: "sheet-close",
        tag: "button",
        render,
        button: true,
      })}
      {...props}
    />
  );
}

function SheetOverlay({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof SheetBackdrop>, "className"> & {
  className?: string;
}) {
  return (
    <SheetBackdrop
      className={cn(
        "data-closed:fade-out-0 data-open:fade-in-0 fixed inset-0 z-50 bg-black/50 data-closed:animate-out data-open:animate-in",
        className
      )}
      render={partRender({ slot: "sheet-overlay", tag: "div", render })}
      {...props}
    />
  );
}

function SheetContent({
  className,
  children,
  side = "right",
  hideCloseButton = false,
  render,
  ...props
}: Omit<
  React.ComponentProps<typeof SheetContentRoot>,
  "className" | "children"
> & {
  className?: string;
  children?: React.ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  hideCloseButton?: boolean;
}) {
  return (
    <>
      <SheetOverlay />
      <SheetContentRoot
        className={cn(
          "fixed z-50 flex flex-col gap-4 bg-background shadow-lg transition ease-in-out data-closed:animate-out data-open:animate-in data-closed:duration-300 data-open:duration-500",
          side === "right" &&
            "data-closed:slide-out-to-right data-open:slide-in-from-right inset-y-0 right-0 h-full w-3/4 border-l sm:max-w-sm",
          side === "left" &&
            "data-closed:slide-out-to-left data-open:slide-in-from-left inset-y-0 left-0 h-full w-3/4 border-r sm:max-w-sm",
          side === "top" &&
            "data-closed:slide-out-to-top data-open:slide-in-from-top inset-x-0 top-0 h-auto border-b",
          side === "bottom" &&
            "data-closed:slide-out-to-bottom data-open:slide-in-from-bottom inset-x-0 bottom-0 h-auto border-t",
          className
        )}
        render={partRender({ slot: "sheet-content", tag: "div", render })}
        {...props}
      >
        {children}
        {!hideCloseButton && (
          <SheetCloseRoot className="absolute top-4 right-4 rounded-xs ring-offset-background focus:outline-hidden focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:pointer-events-none data-open:bg-secondary">
            <XIcon className="size-4" />
            <span className="sr-only">Close</span>
          </SheetCloseRoot>
        )}
      </SheetContentRoot>
    </>
  );
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("flex flex-col gap-1.5 p-4", className)}
      data-slot="sheet-header"
      {...props}
    />
  );
}

function SheetFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("mt-auto flex flex-col gap-2 p-4", className)}
      data-slot="sheet-footer"
      {...props}
    />
  );
}

function SheetTitle({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof SheetTitleRoot>, "className"> & {
  className?: string;
}) {
  return (
    <SheetTitleRoot
      className={cn("font-semibold text-foreground", className)}
      render={partRender({ slot: "sheet-title", tag: "h2", render })}
      {...props}
    />
  );
}

function SheetDescription({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof SheetDescriptionRoot>, "className"> & {
  className?: string;
}) {
  return (
    <SheetDescriptionRoot
      className={cn("text-muted-foreground text-sm", className)}
      render={partRender({ slot: "sheet-description", tag: "p", render })}
      {...props}
    />
  );
}

export {
  Sheet,
  SheetTrigger,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetFooter,
  SheetTitle,
  SheetDescription,
};
