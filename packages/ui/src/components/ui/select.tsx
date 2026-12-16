"use client";

import {
  SelectContent as SelectContentPrimitive,
  SelectGroupLabel,
  SelectGroup as SelectGroupPrimitive,
  SelectItemIndicator,
  SelectItem as SelectItemPrimitive,
  SelectItemText,
  SelectList,
  Select as SelectRoot,
  type SelectProps as SelectRootProps,
  SelectScrollDownArrow,
  SelectScrollUpArrow,
  SelectSeparator as SelectSeparatorPrimitive,
  SelectTrigger as SelectTriggerPrimitive,
  SelectValue as SelectValuePrimitive,
} from "@ui-sdk/react/select";
import { stopMenuClick } from "@wraps/ui/lib/menu-click";
import { usePopupContainer } from "@wraps/ui/lib/popup-container";
import { partRender } from "@wraps/ui/lib/render";
import { cn } from "@wraps/ui/lib/utils";
import { CheckIcon, ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import * as React from "react";

type SelectValueDetails = Parameters<
  NonNullable<SelectRootProps<string, false>["onValueChange"]>
>[1];

type SelectBaseProps = Omit<
  SelectRootProps<string, false>,
  "value" | "defaultValue" | "onValueChange" | "multiple"
>;

// Radix's Select took and gave plain strings, with `""` meaning "no value" (it
// showed the placeholder). UI SDK uses `null` for that and gives `null` back
// after a form reset or a controller clear. The wrapper keeps Radix's string
// contract in both directions, so a reset still reaches a controlled caller as
// `""`.
// UI SDK labels a value no item matches with the raw value. Radix showed
// nothing there (a saved id that has since left the list), so SelectValue asks
// which values the items declare. `scanned` is the items found among the
// children, the way UI SDK finds labels before anything mounts; `mounted` is
// the items that reached the DOM at any point, for items a helper component
// renders (kept after unmount, since UI SDK remembers their labels).
type KnownValues = {
  scanned: Set<string>;
  mounted: Set<string>;
  version: number;
  listeners: Set<() => void>;
};

const KnownValuesContext = React.createContext<KnownValues | null>(null);

function collectItemValues(node: React.ReactNode, into: Set<string>) {
  if (Array.isArray(node)) {
    for (const child of node) {
      collectItemValues(child, into);
    }
    return;
  }
  if (
    !React.isValidElement<{ value?: unknown; children?: React.ReactNode }>(node)
  ) {
    return;
  }
  if (typeof node.type !== "string" && typeof node.props.value === "string") {
    into.add(node.props.value);
  }
  collectItemValues(node.props.children, into);
}

function Select({
  value,
  defaultValue,
  onValueChange,
  children,
  ...props
}: SelectBaseProps & {
  value?: string | null;
  defaultValue?: string | null;
  onValueChange?: (value: string, details: SelectValueDetails) => void;
}) {
  const container = usePopupContainer();
  const known = React.useRef<KnownValues>({
    scanned: new Set(),
    mounted: new Set(),
    version: 0,
    listeners: new Set(),
  }).current;
  known.scanned = new Set();
  collectItemValues(children, known.scanned);
  return (
    <KnownValuesContext.Provider value={known}>
      <SelectRoot<string, false>
        container={container}
        modal
        {...props}
        {...(value === undefined ? {} : { value: value === "" ? null : value })}
        {...(defaultValue === undefined
          ? {}
          : { defaultValue: defaultValue === "" ? null : defaultValue })}
        onValueChange={
          onValueChange
            ? (next, details) => {
                // A block body: a Promise returned by the caller must not
                // reach UI SDK, which would hold the popup pending on it.
                onValueChange(next ?? "", details);
              }
            : undefined
        }
      >
        {children}
      </SelectRoot>
    </KnownValuesContext.Provider>
  );
}

function SelectGroup({
  render,
  ...props
}: React.ComponentProps<typeof SelectGroupPrimitive>) {
  return (
    <SelectGroupPrimitive
      render={partRender({ slot: "select-group", tag: "div", render })}
      {...props}
    />
  );
}

function SelectValue({
  render,
  placeholder,
  children,
  ...props
}: Omit<React.ComponentProps<typeof SelectValuePrimitive>, "placeholder"> & {
  placeholder?: string | number;
}) {
  const known = React.useContext(KnownValuesContext);
  // A late-mounting item fills `known.mounted`; re-render when it does, since
  // a label equal to its value gives UI SDK no label change to re-render on.
  React.useSyncExternalStore(
    (listener) => {
      known?.listeners.add(listener);
      return () => {
        known?.listeners.delete(listener);
      };
    },
    () => known?.version ?? 0,
    () => 0
  );
  const text = placeholder === undefined ? undefined : String(placeholder);
  return (
    <SelectValuePrimitive
      placeholder={text}
      render={partRender({ slot: "select-value", tag: "span", render })}
      {...props}
    >
      {children !== undefined
        ? children
        : (state) => {
            // Read the label first: UI SDK re-renders the part only for the
            // state it read, and the label is what changes when items mount.
            const label = state.label;
            if (state.placeholder) {
              return text ?? null;
            }
            // No item declares the value: show nothing, as Radix did.
            const value = state.value;
            const declared =
              typeof value !== "string" ||
              !known ||
              known.scanned.has(value) ||
              known.mounted.has(value);
            return declared ? label : null;
          }}
    </SelectValuePrimitive>
  );
}

// UI SDK always renders the closed content and a hidden form input after the
// trigger. A parent's `space-y-*` / `space-x-*` (`:not(:last-child)`) would
// then add a trailing margin Radix's lone trigger never got. Radix rendered
// its hidden input only inside a form, so outside one drop the margin on both
// axes while only those two follow the trigger; inside a form keep it.
function SelectTrigger({
  className,
  size = "default",
  children,
  render,
  ...props
}: Omit<
  React.ComponentProps<typeof SelectTriggerPrimitive>,
  "className" | "children"
> & {
  children?: React.ReactNode;
  className?: string;
  /** `touch` matches the Button variant of the same name, for mixed groups. */
  size?: "sm" | "default" | "touch";
}) {
  return (
    <SelectTriggerPrimitive
      className={cn(
        "flex w-fit items-center justify-between gap-2 whitespace-nowrap rounded-md border border-input bg-transparent px-3 py-2 text-sm outline-none transition-[color,box-shadow] focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 data-[size=default]:h-9 data-[size=sm]:h-8 data-[size=touch]:h-10 md:data-[size=touch]:h-9 data-[placeholder]:text-muted-foreground *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-2 dark:bg-input/30 dark:aria-invalid:ring-destructive/40 dark:hover:bg-input/50 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&:not(form_*):not(:has(~:not([data-slot=select-content],[data-slot=select-form-input])))]:mb-0 [&:not(form_*):not(:has(~:not([data-slot=select-content],[data-slot=select-form-input])))]:me-0",
        className
      )}
      data-size={size}
      render={partRender({
        slot: "select-trigger",
        tag: "button",
        render,
        button: true,
      })}
      {...props}
    >
      {children}
      <ChevronDownIcon className="size-4 opacity-50" />
    </SelectTriggerPrimitive>
  );
}

function SelectContent({
  className,
  children,
  align = "center",
  alignItemWithTrigger = false,
  collisionPadding = 10,
  sideOffset = 0,
  render,
  onClick,
  ...props
}: Omit<React.ComponentProps<typeof SelectContentPrimitive>, "className"> & {
  className?: string;
}) {
  return (
    <SelectContentPrimitive
      align={align}
      alignItemWithTrigger={alignItemWithTrigger}
      className={cn(
        "data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 relative z-50 flex max-h-(--available-height) min-w-[max(8rem,calc(var(--anchor-width)+2px))] origin-(--transform-origin) flex-col overflow-hidden rounded-md border bg-popover text-popover-foreground shadow-md data-closed:animate-out data-open:animate-in",
        !alignItemWithTrigger &&
          "data-[side=left]:-translate-x-1 data-[side=top]:-translate-y-1 data-[side=right]:translate-x-1 data-[side=bottom]:translate-y-1",
        className
      )}
      collisionPadding={collisionPadding}
      onClick={(event) => {
        stopMenuClick(event);
        onClick?.(event);
      }}
      render={partRender({ slot: "select-content", tag: "div", render })}
      sideOffset={sideOffset}
      {...props}
    >
      <SelectScrollUpButton />
      <SelectList className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-1">
        {children}
      </SelectList>
      <SelectScrollDownButton />
    </SelectContentPrimitive>
  );
}

function SelectLabel({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof SelectGroupLabel>, "className"> & {
  className?: string;
}) {
  return (
    <SelectGroupLabel
      className={cn("px-2 py-1.5 text-muted-foreground text-xs", className)}
      render={partRender({ slot: "select-label", tag: "div", render })}
      {...props}
    />
  );
}

function SelectItem({
  className,
  children,
  render,
  ...props
}: Omit<
  React.ComponentProps<typeof SelectItemPrimitive<string>>,
  "className" | "children"
> & {
  children?: React.ReactNode;
  className?: string;
}) {
  const known = React.useContext(KnownValuesContext);
  const { value } = props;
  React.useEffect(() => {
    if (known && typeof value === "string" && !known.mounted.has(value)) {
      known.mounted.add(value);
      known.version += 1;
      for (const listener of known.listeners) {
        listener();
      }
    }
  }, [known, value]);
  return (
    <SelectItemPrimitive<string>
      className={cn(
        "relative flex w-full cursor-default select-none items-center gap-2 rounded-sm py-1.5 pr-8 pl-2 text-sm outline-hidden focus:bg-accent focus:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2",
        className
      )}
      render={partRender({ slot: "select-item", tag: "div", render })}
      {...props}
    >
      <span className="absolute right-2 flex size-3.5 items-center justify-center">
        <SelectItemIndicator>
          <CheckIcon className="size-4" />
        </SelectItemIndicator>
      </span>
      {/* SelectItemText renders text only; anything else goes in as a function. */}
      <SelectItemText>
        {typeof children === "string" ? children : () => children}
      </SelectItemText>
    </SelectItemPrimitive>
  );
}

function SelectSeparator({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof SelectSeparatorPrimitive>, "className"> & {
  className?: string;
}) {
  return (
    <SelectSeparatorPrimitive
      className={cn("-mx-1 pointer-events-none my-1 h-px bg-border", className)}
      render={partRender({ slot: "select-separator", tag: "div", render })}
      {...props}
    />
  );
}

function SelectScrollUpButton({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof SelectScrollUpArrow>, "className"> & {
  className?: string;
}) {
  return (
    <SelectScrollUpArrow
      className={cn(
        "flex cursor-default items-center justify-center py-1",
        className
      )}
      render={partRender({
        slot: "select-scroll-up-button",
        tag: "div",
        render,
      })}
      {...props}
    >
      <ChevronUpIcon className="size-4" />
    </SelectScrollUpArrow>
  );
}

function SelectScrollDownButton({
  className,
  render,
  ...props
}: Omit<React.ComponentProps<typeof SelectScrollDownArrow>, "className"> & {
  className?: string;
}) {
  return (
    <SelectScrollDownArrow
      className={cn(
        "flex cursor-default items-center justify-center py-1",
        className
      )}
      render={partRender({
        slot: "select-scroll-down-button",
        tag: "div",
        render,
      })}
      {...props}
    >
      <ChevronDownIcon className="size-4" />
    </SelectScrollDownArrow>
  );
}

export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
};
