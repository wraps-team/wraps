"use client";

import {
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent as AlertDialogContentRoot,
  AlertDialogDescription as AlertDialogDescriptionRoot,
  AlertDialog as AlertDialogRoot,
  AlertDialogTitle as AlertDialogTitleRoot,
  AlertDialogTrigger as AlertDialogTriggerRoot,
} from "@ui-sdk/react/alert-dialog";
import { buttonVariants } from "@wraps/ui/components/ui/button";
import { usePopupContainer } from "@wraps/ui/lib/popup-container";
import { partRender } from "@wraps/ui/lib/render";
import { cn } from "@wraps/ui/lib/utils";
import type * as React from "react";

function AlertDialog({
  ...props
}: React.ComponentProps<typeof AlertDialogRoot>) {
  const container = usePopupContainer();
  return <AlertDialogRoot container={container} {...props} />;
}

function AlertDialogTrigger({
  render,
  ...props
}: React.ComponentProps<typeof AlertDialogTriggerRoot>) {
  return (
    <AlertDialogTriggerRoot
      render={partRender({
        slot: "alert-dialog-trigger",
        tag: "button",
        render,
        button: true,
      })}
      {...props}
    />
  );
}

function AlertDialogOverlay({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof AlertDialogBackdrop>, "className"> & {
  className?: string;
}) {
  return (
    <AlertDialogBackdrop
      className={cn(
        "data-closed:fade-out-0 data-open:fade-in-0 fixed inset-0 z-50 bg-black/50 data-closed:animate-out data-open:animate-in",
        className
      )}
      render={partRender({ slot: "alert-dialog-overlay", tag: "div", render })}
      {...props}
    />
  );
}

function AlertDialogContent({
  className,
  ...props
}: Omit<React.ComponentProps<typeof AlertDialogContentRoot>, "className"> & {
  className?: string;
}) {
  return (
    <>
      <AlertDialogOverlay />
      <AlertDialogContentRoot
        className={cn(
          "data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 fixed top-[50%] left-[50%] z-50 grid w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] gap-4 rounded-none border bg-background p-6 shadow-lg duration-200 data-closed:animate-out data-open:animate-in sm:max-w-lg",
          className
        )}
        data-slot="alert-dialog-content"
        {...props}
      />
    </>
  );
}

function AlertDialogHeader({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      className={cn("flex flex-col gap-2 text-center sm:text-left", className)}
      data-slot="alert-dialog-header"
      {...props}
    />
  );
}

function AlertDialogFooter({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        className
      )}
      data-slot="alert-dialog-footer"
      {...props}
    />
  );
}

function AlertDialogTitle({
  className,
  ...props
}: Omit<React.ComponentProps<typeof AlertDialogTitleRoot>, "className"> & {
  className?: string;
}) {
  return (
    <AlertDialogTitleRoot
      className={cn("font-semibold text-lg", className)}
      data-slot="alert-dialog-title"
      {...props}
    />
  );
}

function AlertDialogDescription({
  className,
  ...props
}: Omit<
  React.ComponentProps<typeof AlertDialogDescriptionRoot>,
  "className"
> & {
  className?: string;
}) {
  return (
    <AlertDialogDescriptionRoot
      className={cn("text-muted-foreground text-sm", className)}
      data-slot="alert-dialog-description"
      {...props}
    />
  );
}

// Radix's Action and Cancel are both Close parts that style themselves as buttons.
function AlertDialogAction({
  className,
  variant,
  render,
  ...props
}: Omit<React.ComponentProps<typeof AlertDialogClose>, "className"> & {
  className?: string;
  variant?:
    | "default"
    | "destructive"
    | "outline"
    | "secondary"
    | "ghost"
    | "link";
}) {
  return (
    <AlertDialogClose
      className={cn(buttonVariants({ variant }), className)}
      render={partRender({ tag: "button", render, button: true })}
      {...props}
    />
  );
}

function AlertDialogCancel({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof AlertDialogClose>, "className"> & {
  className?: string;
}) {
  return (
    <AlertDialogClose
      className={cn(buttonVariants({ variant: "outline" }), className)}
      render={partRender({ tag: "button", render, button: true })}
      {...props}
    />
  );
}

export {
  AlertDialog,
  AlertDialogOverlay,
  AlertDialogTrigger,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogAction,
  AlertDialogCancel,
};
