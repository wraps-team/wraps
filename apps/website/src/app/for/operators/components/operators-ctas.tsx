"use client";

import { Button } from "@wraps/ui/components/ui/button";
import { ArrowRight } from "lucide-react";
import { trackEvent } from "@/utils/analytics";

const SIGNUP_URL = "https://app.wraps.dev/auth?mode=signup";

function track(location: string, ctaText: string) {
  trackEvent("cta_click", { location, cta_text: ctaText });
}

export function OperatorsHeroCTA() {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button
        className="cursor-pointer"
        render={
          <a
            href={SIGNUP_URL}
            onClick={() => track("for_operators_hero", "Start free")}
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
            href="/tools"
            onClick={() =>
              track("for_operators_hero", "Check your sending setup")
            }
          />
        }
        size="lg"
        variant="outline"
      >
        Check your sending setup
      </Button>
    </div>
  );
}

export function OperatorsClosingActions() {
  return (
    <div className="flex flex-wrap gap-3">
      <Button
        className="cursor-pointer"
        render={
          <a
            href={SIGNUP_URL}
            onClick={() => track("for_operators_cta", "Start free")}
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
            href="/tools"
            onClick={() => track("for_operators_cta", "Audit a sending domain")}
          />
        }
        size="lg"
        variant="outline"
      >
        Audit a sending domain
      </Button>
    </div>
  );
}
