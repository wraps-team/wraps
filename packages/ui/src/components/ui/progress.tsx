"use client";

import {
  ProgressIndicator,
  Progress as ProgressRoot,
} from "@ui-sdk/react/progress";
import { cn } from "@wraps/ui/lib/utils";
import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";

const progressVariants = cva("h-full w-full flex-1 transition-all", {
  variants: {
    variant: {
      default: "bg-primary",
      success: "bg-success",
      warning: "bg-warning",
      destructive: "bg-destructive",
    },
  },
  defaultVariants: { variant: "default" },
});

export interface ProgressProps
  extends React.ComponentProps<typeof ProgressRoot>,
    VariantProps<typeof progressVariants> {
  indicatorClassName?: string;
}

function Progress({
  className,
  variant,
  indicatorClassName,
  ...props
}: ProgressProps) {
  return (
    <ProgressRoot
      className={cn(
        "relative h-2 w-full overflow-hidden bg-primary/20",
        className as string
      )}
      data-slot="progress"
      {...props}
    >
      <ProgressIndicator
        className={cn(
          progressVariants({ variant }),
          "data-[indeterminate]:w-0",
          indicatorClassName
        )}
        data-slot="progress-indicator"
      />
    </ProgressRoot>
  );
}

export { Progress, progressVariants };
