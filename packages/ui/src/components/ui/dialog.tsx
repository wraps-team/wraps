"use client";

import {
  DialogBackdrop,
  DialogClose as DialogCloseRoot,
  DialogContent as DialogContentRoot,
  DialogDescription as DialogDescriptionRoot,
  Dialog as DialogRoot,
  DialogTitle as DialogTitleRoot,
  DialogTrigger as DialogTriggerRoot,
} from "@ui-sdk/react/dialog";
import { usePopupContainer } from "@wraps/ui/lib/popup-container";
import { partRender } from "@wraps/ui/lib/render";
import { cn } from "@wraps/ui/lib/utils";
import { XIcon } from "lucide-react";
import type * as React from "react";

function Dialog({ ...props }: React.ComponentProps<typeof DialogRoot>) {
  const container = usePopupContainer();
  return <DialogRoot container={container} {...props} />;
}

function DialogTrigger({
  render,
  ...props
}: React.ComponentProps<typeof DialogTriggerRoot>) {
  return (
    <DialogTriggerRoot
      render={partRender({
        slot: "dialog-trigger",
        tag: "button",
        render,
        button: true,
      })}
      {...props}
    />
  );
}

function DialogClose({
  render,
  ...props
}: React.ComponentProps<typeof DialogCloseRoot>) {
  return (
    <DialogCloseRoot
      render={partRender({
        slot: "dialog-close",
        tag: "button",
        render,
        button: true,
      })}
      {...props}
    />
  );
}

function DialogOverlay({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof DialogBackdrop>, "className"> & {
  className?: string;
}) {
  return (
    <DialogBackdrop
      className={cn(
        "data-closed:fade-out-0 data-open:fade-in-0 fixed inset-0 z-50 bg-black/50 data-closed:animate-out data-open:animate-in",
        className
      )}
      render={partRender({ slot: "dialog-overlay", tag: "div", render })}
      {...props}
    />
  );
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  ...props
}: Omit<
  React.ComponentProps<typeof DialogContentRoot>,
  "className" | "children"
> & {
  className?: string;
  children?: React.ReactNode;
  showCloseButton?: boolean;
}) {
  return (
    <>
      <DialogOverlay />
      <DialogContentRoot
        className={cn(
          "data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 fixed top-[50%] left-[50%] z-50 grid w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] gap-4 rounded-none border bg-background p-6 shadow-lg duration-200 data-closed:animate-out data-open:animate-in sm:max-w-lg",
          className
        )}
        data-slot="dialog-content"
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogCloseRoot
            className="absolute top-4 right-4 rounded-xs ring-offset-background focus:outline-hidden focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:pointer-events-none data-open:bg-accent data-open:text-muted-foreground [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0"
            data-slot="dialog-close"
          >
            <XIcon />
            <span className="sr-only">Close</span>
          </DialogCloseRoot>
        )}
      </DialogContentRoot>
    </>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("flex flex-col gap-2 text-center sm:text-left", className)}
      data-slot="dialog-header"
      {...props}
    />
  );
}

function DialogFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        className
      )}
      data-slot="dialog-footer"
      {...props}
    />
  );
}

function DialogTitle({
  className,
  ...props
}: Omit<React.ComponentProps<typeof DialogTitleRoot>, "className"> & {
  className?: string;
}) {
  return (
    <DialogTitleRoot
      className={cn("font-semibold text-lg leading-none", className)}
      data-slot="dialog-title"
      {...props}
    />
  );
}

function DialogDescription({
  className,
  ...props
}: Omit<React.ComponentProps<typeof DialogDescriptionRoot>, "className"> & {
  className?: string;
}) {
  return (
    <DialogDescriptionRoot
      className={cn("text-muted-foreground text-sm", className)}
      data-slot="dialog-description"
      {...props}
    />
  );
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogTitle,
  DialogTrigger,
};
