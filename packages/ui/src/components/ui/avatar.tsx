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
}: React.ComponentProps<typeof AvatarRoot>) {
  return (
    <AvatarRoot
      className={cn(
        "relative flex size-8 shrink-0 overflow-hidden rounded-full",
        className as string
      )}
      data-slot="avatar"
      {...props}
    />
  );
}

function AvatarImage({
  className,
  ...props
}: React.ComponentProps<typeof AvatarImagePart>) {
  return (
    <AvatarImagePart
      className={cn("aspect-square size-full", className as string)}
      data-slot="avatar-image"
      {...props}
    />
  );
}

function AvatarFallback({
  className,
  ...props
}: React.ComponentProps<typeof AvatarFallbackPart>) {
  return (
    <AvatarFallbackPart
      className={cn(
        "flex size-full items-center justify-center rounded-full bg-muted",
        className as string
      )}
      data-slot="avatar-fallback"
      {...props}
    />
  );
}

export { Avatar, AvatarImage, AvatarFallback };
