import { Button as SdkButton } from "@ui-sdk/react/button";
import { mergeProps } from "@ui-sdk/react/primitive";
import { Spinner } from "@wraps/ui/components/ui/spinner";
import { cn } from "@wraps/ui/lib/utils";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";

const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-md font-medium text-sm outline-none transition-all focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0 aria-pressed:bg-accent aria-pressed:text-accent-foreground",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/90",
        destructive:
          "bg-destructive text-destructive-foreground hover:bg-destructive/90",
        outline:
          "border bg-background hover:bg-accent hover:text-accent-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50",
        secondary:
          "bg-secondary text-secondary-foreground hover:bg-secondary/80",
        ghost:
          "hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/50",
        link: "text-primary underline-offset-4 hover:underline",
        // Brand CTAs are ink, not orange: no label reaches 7:1 on the #ff6900
        // fill except pure black. Orange stays on non-text accents only.
        brand: "bg-primary text-primary-foreground hover:bg-primary/90",
        "ghost-destructive":
          "text-destructive hover:bg-destructive/10 hover:text-destructive dark:hover:bg-destructive/20",
      },
      size: {
        default: "h-9 px-4 py-2 has-[>svg]:px-3",
        sm: "h-8 gap-1.5 rounded-md px-3 has-[>svg]:px-2.5",
        lg: "h-10 rounded-md px-6 has-[>svg]:px-4",
        touch: "h-10 px-4 py-2 has-[>svg]:px-3 md:h-9",
        icon: "size-9",
        "icon-sm": "size-8",
        "icon-lg": "size-10",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  }
);

function reportClickError(error: unknown) {
  if (typeof globalThis.reportError === "function") {
    globalThis.reportError(error);
    return;
  }
  queueMicrotask(() => {
    throw error;
  });
}

function Button({
  className,
  variant,
  size,
  asChild = false,
  loading = false,
  children,
  disabled,
  type,
  onClick,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
    loading?: boolean;
  }) {
  const classes = cn(buttonVariants({ variant, size, className }));
  const callerSlot = (props as { "data-slot"?: string })["data-slot"];

  // Like Radix Slot: merge onto the single child with no button semantics, so a
  // link stays a plain link (no type, no role, no pending handling). Unlike
  // Slot, mergeProps skips this onClick when the child's onClick prevented default.
  if (asChild) {
    const child = React.Children.only(children) as React.ReactElement<
      Record<string, unknown>
    >;
    return React.cloneElement(
      child,
      mergeProps(
        {
          "data-slot": "button",
          ...props,
          className: classes,
          disabled: disabled || loading,
          onClick,
          type,
        },
        child.props
      )
    );
  }

  return (
    <SdkButton
      data-slot="button"
      {...props}
      // The SDK stamps its own data-slot over the caller's; put the caller's back.
      className={classes}
      disabled={disabled || loading}
      onClick={
        onClick
          ? (event) => {
              try {
                onClick(event as React.MouseEvent<HTMLButtonElement>);
              } catch (error) {
                reportClickError(error);
              }
            }
          : undefined
      }
      // The SDK makes a button pending while a returned Promise settles. Callers
      // here never opted into that, so the handler's return value is dropped. The
      // SDK also swallows a synchronous throw, so rethrow it where React would
      // have: the window error event, which Sentry listens to.
      render={
        callerSlot
          ? (rootProps) => <button {...rootProps} data-slot={callerSlot} />
          : undefined
      }
      // @ui-sdk defaults to type="button"; a native button defaults to submit.
      type={type ?? "submit"}
    >
      {loading && <Spinner />}
      {children}
    </SdkButton>
  );
}

export { Button, buttonVariants };
