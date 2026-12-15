"use client";

import { Label as SdkLabel } from "@ui-sdk/react/label";
import { cn } from "@wraps/ui/lib/utils";
import type * as React from "react";

function Label({
  className,
  ...props
}: Omit<React.ComponentProps<typeof SdkLabel>, "className"> & {
  className?: string;
}) {
  return (
    <SdkLabel
      className={cn(
        "flex select-none items-center gap-2 font-medium text-sm leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-50 group-data-[disabled=true]:pointer-events-none group-data-[disabled=true]:opacity-50",
        className
      )}
      data-slot="label"
      {...props}
    />
  );
}

export { Label };
