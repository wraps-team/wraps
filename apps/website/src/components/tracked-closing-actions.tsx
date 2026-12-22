"use client";

import { Button } from "@wraps/ui/components/ui/button";
import { ArrowRight } from "lucide-react";
import { trackEvent } from "@/utils/analytics";

type Action = { label: string; href: string };

/** The two buttons for a ClosingPanel, each firing `cta_click` with the page's location. */
export function TrackedClosingActions({
  location,
  primary,
  secondary,
}: {
  location: string;
  primary: Action;
  secondary?: Action;
}) {
  return (
    <div className="flex flex-wrap gap-3">
      <Button
        className="cursor-pointer"
        render={
          <a
            href={primary.href}
            onClick={() =>
              trackEvent("cta_click", { location, cta_text: primary.label })
            }
          />
        }
        size="lg"
        variant="brand"
      >
        {primary.label}
        <ArrowRight aria-hidden="true" className="ms-2 size-4" />
      </Button>
      {secondary && (
        <Button
          className="cursor-pointer"
          render={
            <a
              href={secondary.href}
              onClick={() =>
                trackEvent("cta_click", {
                  location,
                  cta_text: secondary.label,
                })
              }
            />
          }
          size="lg"
          variant="outline"
        >
          {secondary.label}
        </Button>
      )}
    </div>
  );
}
