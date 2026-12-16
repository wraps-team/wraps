"use client";

import {
  CheckboxIndicator,
  Checkbox as CheckboxRoot,
} from "@ui-sdk/react/checkbox";
import { cn } from "@wraps/ui/lib/utils";
import { CheckIcon } from "lucide-react";
import type * as React from "react";

function Checkbox({
  className,
  ...props
}: Omit<React.ComponentProps<typeof CheckboxRoot>, "className"> & {
  className?: string;
}) {
  return (
    <CheckboxRoot
      className={cn(
        "peer size-4 shrink-0 rounded-sm border border-input outline-none transition-shadow focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground dark:bg-input/30 dark:data-checked:bg-primary dark:aria-invalid:ring-destructive/40",
        className
      )}
      data-slot="checkbox"
      {...props}
    >
      <CheckboxIndicator
        className="grid place-content-center text-current transition-none"
        data-slot="checkbox-indicator"
      >
        <CheckIcon className="size-3.5" />
      </CheckboxIndicator>
    </CheckboxRoot>
  );
}

export { Checkbox };
