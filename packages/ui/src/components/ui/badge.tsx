import { type RenderProp, renderElement } from "@wraps/ui/lib/render";
import { cn } from "@wraps/ui/lib/utils";
import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";

const badgeVariants = cva(
  "inline-flex w-fit shrink-0 items-center justify-center gap-1 overflow-hidden whitespace-nowrap rounded-md border px-2 py-0.5 font-medium text-xs transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 [&>svg]:pointer-events-none [&>svg]:size-3",
  {
    variants: {
      variant: {
        default:
          "border-transparent bg-primary text-primary-foreground [a&]:hover:bg-primary/90",
        secondary:
          "border-transparent bg-secondary text-secondary-foreground [a&]:hover:bg-secondary/90",
        destructive:
          "border-transparent bg-destructive text-destructive-foreground [a&]:hover:bg-destructive/90",
        outline:
          "text-foreground [a&]:hover:bg-accent [a&]:hover:text-accent-foreground",
        success:
          "border-success/20 bg-success/10 text-success [a&]:hover:bg-success/20",
        warning:
          "border-warning/30 bg-warning/10 text-warning [a&]:hover:bg-warning/20",
        info: "border-info/20 bg-info/10 text-info [a&]:hover:bg-info/20",
        brand:
          "border-transparent bg-brand text-brand-foreground [a&]:hover:bg-brand/90",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  }
);

function Badge({
  className,
  variant,
  render,
  ...props
}: React.ComponentProps<"span"> &
  VariantProps<typeof badgeVariants> & { render?: RenderProp }) {
  return renderElement(
    "span",
    {
      className: cn(badgeVariants({ variant }), className),
      "data-slot": "badge",
      ...props,
    },
    render
  );
}

export { Badge, badgeVariants };
