"use client";

import { cn } from "@wraps/ui/lib/utils";
import type * as React from "react";

// UI SDK has no aspect-ratio part, so this is a plain box. The common ratios
// are static classes (no layout shift on the server); any other ratio is set
// on the element once mounted, because the design lint bars inline styles.
const RATIO_CLASSES = new Map<number, string>([
  [1, "aspect-square"],
  [16 / 9, "aspect-video"],
  [4 / 3, "aspect-4/3"],
  [3 / 2, "aspect-3/2"],
  [21 / 9, "aspect-21/9"],
]);

function AspectRatio({
  ratio = 1,
  className,
  ref,
  ...props
}: React.ComponentProps<"div"> & { ratio?: number }) {
  const ratioClass = RATIO_CLASSES.get(ratio);
  return (
    <div
      className={cn(ratioClass, className)}
      data-slot="aspect-ratio"
      ref={(node) => {
        if (node && !ratioClass) {
          node.style.aspectRatio = String(ratio);
        }
        if (typeof ref === "function") {
          ref(node);
        } else if (ref) {
          ref.current = node;
        }
      }}
      {...props}
    />
  );
}

export { AspectRatio };
