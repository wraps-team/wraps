"use client";

import { cn } from "@wraps/ui/lib/utils";
import type * as React from "react";

// UI SDK has no aspect-ratio part, so this is a plain box with a static
// Tailwind class per supported ratio.
const RATIO_CLASSES = {
  "1/1": "aspect-square",
  "16/9": "aspect-video",
  "4/3": "aspect-4/3",
  "3/2": "aspect-3/2",
  "21/9": "aspect-21/9",
} as const;

function AspectRatio({
  ratio = "1/1",
  className,
  ...props
}: React.ComponentProps<"div"> & { ratio?: keyof typeof RATIO_CLASSES }) {
  return (
    <div
      className={cn(RATIO_CLASSES[ratio], className)}
      data-slot="aspect-ratio"
      {...props}
    />
  );
}

export { AspectRatio };
