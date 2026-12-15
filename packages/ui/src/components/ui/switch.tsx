"use client";

import { Switch as SwitchRoot, SwitchThumb } from "@ui-sdk/react/switch";
import { cn } from "@wraps/ui/lib/utils";
import type * as React from "react";

function Switch({
  className,
  ...props
}: Omit<React.ComponentProps<typeof SwitchRoot>, "className"> & {
  className?: string;
}) {
  return (
    <SwitchRoot
      className={cn(
        "peer inline-flex h-[1.15rem] w-8 shrink-0 items-center rounded-full border border-transparent outline-none transition-all focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 data-checked:bg-primary data-unchecked:bg-input dark:data-unchecked:bg-input/80",
        className
      )}
      data-slot="switch"
      {...props}
    >
      <SwitchThumb
        className={cn(
          "pointer-events-none block size-4 rounded-full bg-background ring-0 transition-transform data-checked:translate-x-[calc(100%-2px)] data-unchecked:translate-x-0 dark:data-checked:bg-primary-foreground dark:data-unchecked:bg-foreground"
        )}
        data-slot="switch-thumb"
      />
    </SwitchRoot>
  );
}

export { Switch };
