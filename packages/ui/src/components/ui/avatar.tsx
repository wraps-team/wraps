"use client";

import {
  AvatarFallback as AvatarFallbackPart,
  AvatarImage as AvatarImagePart,
  Avatar as AvatarRoot,
} from "@ui-sdk/react/avatar";
import { cn } from "@wraps/ui/lib/utils";
import type * as React from "react";

function Avatar({
  className,
  ...props
}: Omit<React.ComponentProps<typeof AvatarRoot>, "className"> & {
  className?: string;
}) {
  return (
    <AvatarRoot
      className={cn(
        "relative flex size-8 shrink-0 overflow-hidden rounded-full",
        className
      )}
      data-slot="avatar"
      {...props}
    />
  );
}

function AvatarImage({
  className,
  ...props
}: Omit<React.ComponentProps<typeof AvatarImagePart>, "className"> & {
  className?: string;
}) {
  return (
    <AvatarImagePart
      className={cn("aspect-square size-full", className)}
      data-slot="avatar-image"
      {...props}
    />
  );
}

function AvatarFallback({
  className,
  ...props
}: Omit<React.ComponentProps<typeof AvatarFallbackPart>, "className"> & {
  className?: string;
}) {
  return (
    <AvatarFallbackPart
      className={cn(
        "flex size-full items-center justify-center rounded-full bg-muted",
        className
      )}
      data-slot="avatar-fallback"
      {...props}
    />
  );
}

export { Avatar, AvatarImage, AvatarFallback };
