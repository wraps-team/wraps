"use client";

import {
  SliderControl,
  SliderIndicator,
  Slider as SliderRoot,
  SliderThumb,
  SliderTrack,
} from "@ui-sdk/react/slider";
import { cn } from "@wraps/ui/lib/utils";
import * as React from "react";

// Radix named a range's thumbs itself; the SDK leaves them unnamed.
function thumbLabel(index: number, count: number) {
  if (count > 2) {
    return `Value ${index + 1} of ${count}`;
  }
  if (count === 2) {
    return index === 0 ? "Minimum" : "Maximum";
  }
  return;
}

function Slider({
  className,
  defaultValue,
  value,
  min = 0,
  max = 100,
  ...props
}: Omit<React.ComponentProps<typeof SliderRoot<number[]>>, "className"> & {
  className?: string;
}) {
  const _values = React.useMemo(
    () =>
      Array.isArray(value)
        ? value
        : Array.isArray(defaultValue)
          ? defaultValue
          : [min, max],
    [value, defaultValue, min, max]
  );

  return (
    <SliderRoot
      className={cn(
        "relative flex w-full touch-none select-none items-center data-[orientation=vertical]:h-full data-[orientation=vertical]:min-h-44 data-[orientation=vertical]:w-auto data-[orientation=vertical]:flex-col data-[disabled]:opacity-50",
        className
      )}
      data-slot="slider"
      defaultValue={defaultValue}
      max={max}
      min={min}
      thumbAlignment="edge"
      value={value}
      {...props}
    >
      <SliderControl className="relative flex size-full items-center data-[orientation=vertical]:flex-col">
        <SliderTrack
          className="relative grow overflow-hidden rounded-full bg-muted data-[orientation=horizontal]:h-1.5 data-[orientation=vertical]:h-full data-[orientation=horizontal]:w-full data-[orientation=vertical]:w-1.5"
          data-slot="slider-track"
        >
          <SliderIndicator className="absolute bg-primary data-[orientation=horizontal]:h-full data-[orientation=vertical]:w-full" />
        </SliderTrack>
        {Array.from({ length: _values.length }, (_, index) => (
          <SliderThumb
            aria-label={thumbLabel(index, _values.length)}
            className="block size-4 shrink-0 rounded-full border border-primary bg-background ring-ring transition-[color,box-shadow] hover:ring-4 has-[:focus-visible]:ring-4 disabled:pointer-events-none disabled:opacity-50"
            data-slot="slider-thumb"
            index={index}
            key={`thumb-${index}`}
          />
        ))}
      </SliderControl>
    </SliderRoot>
  );
}

export { Slider };
