"use client";

import * as NavigationMenuPrimitive from "@ui-sdk/react/navigation-menu";
import { usePopupContainer } from "@wraps/ui/lib/popup-container";
import { partRender } from "@wraps/ui/lib/render";
import { cn } from "@wraps/ui/lib/utils";
import { cva } from "class-variance-authority";
import { ChevronDownIcon } from "lucide-react";
import * as React from "react";

function NavigationMenu({
  className,
  children,
  viewport = true,
  ...props
}: Omit<
  React.ComponentProps<typeof NavigationMenuPrimitive.NavigationMenu>,
  "className" | "children"
> & {
  children?: React.ReactNode;
  className?: string;
  viewport?: boolean;
}) {
  const container = usePopupContainer();
  const [root, setRoot] = React.useState<HTMLElement | null>(null);
  return (
    <NavigationMenuPrimitive.NavigationMenu
      className={cn(
        "group/navigation-menu relative flex max-w-max flex-1 items-center justify-center",
        className
      )}
      container={container}
      data-slot="navigation-menu"
      data-viewport={viewport}
      ref={setRoot}
      {...props}
    >
      {children}
      {viewport && <NavigationMenuViewport anchor={root} />}
    </NavigationMenuPrimitive.NavigationMenu>
  );
}

function NavigationMenuList({
  className,
  ...props
}: React.ComponentProps<typeof NavigationMenuPrimitive.NavigationMenuList>) {
  return (
    <NavigationMenuPrimitive.NavigationMenuList
      className={cn(
        "group flex flex-1 list-none items-center justify-center gap-1",
        className
      )}
      data-slot="navigation-menu-list"
      {...props}
    />
  );
}

function NavigationMenuItem({
  className,
  ...props
}: React.ComponentProps<typeof NavigationMenuPrimitive.NavigationMenuItem>) {
  return (
    <NavigationMenuPrimitive.NavigationMenuItem
      className={cn("relative", className)}
      data-slot="navigation-menu-item"
      {...props}
    />
  );
}

const navigationMenuTriggerStyle = cva(
  "group inline-flex h-9 w-max items-center justify-center rounded-md bg-background px-4 py-2 font-medium text-sm outline-none transition-[color,box-shadow] hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground focus-visible:outline-1 focus-visible:ring-[3px] focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 data-open:bg-accent/50 data-open:text-accent-foreground data-open:focus:bg-accent data-open:hover:bg-accent"
);

function NavigationMenuTrigger({
  className,
  children,
  render,
  ...props
}: Omit<
  React.ComponentProps<typeof NavigationMenuPrimitive.NavigationMenuTrigger>,
  "children"
> & {
  children?: React.ReactNode;
}) {
  return (
    <NavigationMenuPrimitive.NavigationMenuTrigger
      className={cn(navigationMenuTriggerStyle(), "group", className)}
      render={partRender({
        slot: "navigation-menu-trigger",
        tag: "button",
        render,
        button: true,
      })}
      {...props}
    >
      {children}{" "}
      <ChevronDownIcon
        aria-hidden="true"
        className="relative top-[1px] ml-1 size-3 transition duration-300 group-data-open:rotate-180"
      />
    </NavigationMenuPrimitive.NavigationMenuTrigger>
  );
}

function NavigationMenuContent({
  className,
  ...props
}: React.ComponentProps<typeof NavigationMenuPrimitive.NavigationMenuContent>) {
  return (
    <NavigationMenuPrimitive.NavigationMenuContent
      className={cn(
        "data-[motion^=from-]:fade-in data-[motion^=to-]:fade-out data-[motion=from-end]:slide-in-from-right-52 data-[motion=from-start]:slide-in-from-left-52 data-[motion=to-end]:slide-out-to-right-52 data-[motion=to-start]:slide-out-to-left-52 top-0 left-0 w-full p-2 pr-2.5 data-[motion^=from-]:animate-in data-[motion^=to-]:animate-out md:absolute md:w-auto",
        "group-data-[viewport=false]/navigation-menu:data-closed:zoom-out-95 group-data-[viewport=false]/navigation-menu:data-open:zoom-in-95 group-data-[viewport=false]/navigation-menu:data-open:fade-in-0 group-data-[viewport=false]/navigation-menu:data-closed:fade-out-0 group-data-[viewport=false]/navigation-menu:top-full group-data-[viewport=false]/navigation-menu:mt-1.5 group-data-[viewport=false]/navigation-menu:overflow-hidden group-data-[viewport=false]/navigation-menu:rounded-md group-data-[viewport=false]/navigation-menu:border group-data-[viewport=false]/navigation-menu:bg-popover group-data-[viewport=false]/navigation-menu:text-popover-foreground group-data-[viewport=false]/navigation-menu:shadow group-data-[viewport=false]/navigation-menu:duration-200 group-data-[viewport=false]/navigation-menu:data-closed:animate-out group-data-[viewport=false]/navigation-menu:data-open:animate-in",
        className
      )}
      data-slot="navigation-menu-content"
      {...props}
    />
  );
}

function NavigationMenuViewport({
  className,
  side = "bottom",
  align = "start",
  sideOffset = 6,
  collisionPadding = 0,
  ...props
}: Omit<
  React.ComponentProps<typeof NavigationMenuPrimitive.NavigationMenuViewport>,
  "className"
> & {
  className?: string;
}) {
  return (
    <NavigationMenuPrimitive.NavigationMenuViewport
      align={align}
      className={cn(
        "data-closed:zoom-out-95 data-open:zoom-in-90 isolate z-50 h-[calc(var(--viewport-height)-2px)] w-full origin-top overflow-hidden rounded-md border bg-popover text-popover-foreground shadow data-closed:animate-out data-open:animate-in md:w-[calc(var(--viewport-width)-2px)]",
        className
      )}
      collisionPadding={collisionPadding}
      data-slot="navigation-menu-viewport"
      side={side}
      sideOffset={sideOffset}
      {...props}
    />
  );
}

function NavigationMenuLink({
  className,
  ...props
}: React.ComponentProps<typeof NavigationMenuPrimitive.NavigationMenuLink>) {
  return (
    <NavigationMenuPrimitive.NavigationMenuLink
      className={cn(
        "flex flex-col gap-1 rounded-sm p-2 text-sm outline-none transition-all hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground focus-visible:outline-1 focus-visible:ring-[3px] focus-visible:ring-ring data-[active=true]:bg-accent/50 data-[active=true]:text-accent-foreground data-[active=true]:focus:bg-accent data-[active=true]:hover:bg-accent [&_svg:not([class*='size-'])]:size-4 [&_svg:not([class*='text-'])]:text-muted-foreground",
        className
      )}
      data-slot="navigation-menu-link"
      {...props}
    />
  );
}

function NavigationMenuIndicator({
  className,
  ...props
}: React.ComponentProps<
  typeof NavigationMenuPrimitive.NavigationMenuIndicator
>) {
  return (
    <NavigationMenuPrimitive.NavigationMenuIndicator
      className={cn(
        "not-data-visible:fade-out data-visible:fade-in absolute top-full left-(--active-item-left) z-[1] flex h-1.5 w-(--active-item-width) items-end justify-center overflow-hidden not-data-visible:animate-out data-visible:animate-in",
        className
      )}
      data-slot="navigation-menu-indicator"
      {...props}
    >
      <div className="relative top-[60%] h-2 w-2 rotate-45 rounded-tl-sm bg-border shadow-md" />
    </NavigationMenuPrimitive.NavigationMenuIndicator>
  );
}

export {
  NavigationMenu,
  NavigationMenuList,
  NavigationMenuItem,
  NavigationMenuContent,
  NavigationMenuTrigger,
  NavigationMenuLink,
  NavigationMenuIndicator,
  NavigationMenuViewport,
  navigationMenuTriggerStyle,
};
