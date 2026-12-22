"use client";

import {
  AccordionHeader,
  AccordionItem as AccordionItemPrimitive,
  AccordionPanel,
  Accordion as AccordionRoot,
  AccordionTrigger as AccordionTriggerPrimitive,
} from "@ui-sdk/react/accordion";
import { partRender } from "@wraps/ui/lib/render";
import { cn } from "@wraps/ui/lib/utils";
import { ChevronDownIcon } from "lucide-react";
import type * as React from "react";

function Accordion<T extends string = string>({
  render,
  onValueChange,
  ...props
}: React.ComponentProps<typeof AccordionRoot<T>>) {
  return (
    <AccordionRoot<T>
      render={partRender({ slot: "accordion", tag: "div", render })}
      {...props}
      onValueChange={
        onValueChange
          ? (value, details) => {
              // Block body: UI SDK would wait on a returned Promise.
              onValueChange(value, details);
            }
          : undefined
      }
    />
  );
}

function AccordionItem<T extends string = string>({
  className,
  ...props
}: Omit<React.ComponentProps<typeof AccordionItemPrimitive<T>>, "className"> & {
  className?: string;
}) {
  return (
    <AccordionItemPrimitive<T>
      className={cn("border-b last:border-b-0", className)}
      {...props}
    />
  );
}

function AccordionTrigger({
  className,
  children,
  render,
  ...props
}: Omit<
  React.ComponentProps<typeof AccordionTriggerPrimitive>,
  "className" | "children"
> & {
  children?: React.ReactNode;
  className?: string;
}) {
  return (
    <AccordionHeader className="flex">
      <AccordionTriggerPrimitive
        className={cn(
          "flex flex-1 items-start justify-between gap-4 rounded-md py-4 text-left font-medium text-sm outline-none transition-all hover:underline focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 [&[data-open]>svg]:rotate-180",
          className
        )}
        render={partRender({
          slot: "accordion-trigger",
          tag: "button",
          render,
          button: true,
        })}
        {...props}
      >
        {children}
        <ChevronDownIcon className="pointer-events-none size-4 shrink-0 translate-y-0.5 text-muted-foreground transition-transform duration-200" />
      </AccordionTriggerPrimitive>
    </AccordionHeader>
  );
}

function AccordionContent({
  className,
  children,
  render,
  ...props
}: Omit<
  React.ComponentProps<typeof AccordionPanel>,
  "className" | "children"
> & {
  children?: React.ReactNode;
  className?: string;
}) {
  return (
    <AccordionPanel
      className="h-(--accordion-panel-height) overflow-hidden text-sm transition-[height] duration-200 ease-out data-ending-style:h-0 data-starting-style:h-0 motion-reduce:transition-none"
      render={partRender({ slot: "accordion-content", tag: "div", render })}
      {...props}
    >
      <div className={cn("pt-0 pb-4", className)}>{children}</div>
    </AccordionPanel>
  );
}

export { Accordion, AccordionItem, AccordionTrigger, AccordionContent };
