"use client";

import { Button } from "@wraps/ui/components/ui/button";
import { ArrowRight } from "lucide-react";
import { trackEvent } from "@/utils/analytics";

function track(location: string, ctaText: string) {
  trackEvent("cta_click", { location, cta_text: ctaText });
}

export function InboundHeroCTA() {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button
        className="cursor-pointer"
        render={
          <a
            href="/docs/quickstart/email/inbound"
            onClick={() => track("inbound_hero", "Get started")}
          />
        }
        size="lg"
        variant="brand"
      >
        Get started
      </Button>
      <Button
        className="cursor-pointer"
        render={
          <a
            href="#developers"
            onClick={() => track("inbound_hero", "See how it works")}
          />
        }
        size="lg"
        variant="outline"
      >
        See how it works
      </Button>
    </div>
  );
}

export function InboundClosingActions() {
  return (
    <div className="flex flex-wrap gap-3">
      <Button
        className="cursor-pointer"
        render={
          <a
            href="/docs/quickstart/email/inbound"
            onClick={() => track("inbound_closing", "Get started")}
          />
        }
        size="lg"
        variant="brand"
      >
        Get started
        <ArrowRight aria-hidden="true" className="ms-2 size-4" />
      </Button>
      <Button
        className="cursor-pointer"
        render={
          <a
            href="/docs/cli-reference/email"
            onClick={() => track("inbound_closing", "CLI reference")}
          />
        }
        size="lg"
        variant="outline"
      >
        CLI reference
      </Button>
    </div>
  );
}
