"use client";

import {
  CollapsiblePanel,
  Collapsible as CollapsibleRoot,
  CollapsibleTrigger as CollapsibleTriggerPrimitive,
} from "@ui-sdk/react/collapsible";
import { partRender } from "@wraps/ui/lib/render";
import type * as React from "react";

function Collapsible({
  render,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof CollapsibleRoot>) {
  return (
    <CollapsibleRoot
      render={partRender({ slot: "collapsible", tag: "div", render })}
      {...props}
      onOpenChange={
        onOpenChange
          ? (open, details) => {
              // Block body: UI SDK would wait on a returned Promise.
              onOpenChange(open, details);
            }
          : undefined
      }
    />
  );
}

function CollapsibleTrigger({
  render,
  ...props
}: React.ComponentProps<typeof CollapsibleTriggerPrimitive>) {
  return (
    <CollapsibleTriggerPrimitive
      render={partRender({
        slot: "collapsible-trigger",
        tag: "button",
        render,
        button: true,
      })}
      {...props}
    />
  );
}

function CollapsibleContent({
  render,
  ...props
}: React.ComponentProps<typeof CollapsiblePanel>) {
  return (
    <CollapsiblePanel
      render={partRender({ slot: "collapsible-content", tag: "div", render })}
      {...props}
    />
  );
}

export { Collapsible, CollapsibleTrigger, CollapsibleContent };
