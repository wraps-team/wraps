"use client";

import { Button } from "@wraps/ui/components/ui/button";
import { ArrowRight } from "lucide-react";
import { trackEvent } from "@/utils/analytics";

const SIGNUP_URL = "https://app.wraps.dev/auth?mode=signup";

function track(location: string, ctaText: string) {
  trackEvent("cta_click", { location, cta_text: ctaText });
}

export function FoundersHeroCTA() {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button
        className="cursor-pointer"
        render={
          <a
            href={SIGNUP_URL}
            onClick={() => track("for_founders_hero", "Start free")}
          />
        }
        size="lg"
        variant="brand"
      >
        Start free
      </Button>
      <Button
        className="cursor-pointer"
        render={
          <a
            href="#how"
            onClick={() => track("for_founders_hero", "See how it works")}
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

export function FoundersClosingActions() {
  return (
    <div className="flex flex-wrap gap-3">
      <Button
        className="cursor-pointer"
        render={
          <a
            href={SIGNUP_URL}
            onClick={() => track("for_founders_closing", "Start free")}
          />
        }
        size="lg"
        variant="brand"
      >
        Start free
        <ArrowRight aria-hidden="true" className="ms-2 size-4" />
      </Button>
      <Button
        className="cursor-pointer"
        render={
          <a
            href="/tools/ses-calculator"
            onClick={() =>
              track("for_founders_closing", "Estimate your sending cost")
            }
          />
        }
        size="lg"
        variant="outline"
      >
        Estimate your sending cost
      </Button>
    </div>
  );
}
