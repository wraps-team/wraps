"use client";

import { Button } from "@wraps/ui/components/ui/button";
import { ArrowRight } from "lucide-react";
import { trackEvent } from "@/utils/analytics";

function track(location: string, ctaText: string) {
  trackEvent("cta_click", { location, cta_text: ctaText });
}

export function SmsHeroCTA() {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button
        className="cursor-pointer"
        render={
          <a
            href="/docs/quickstart/sms"
            onClick={() => track("sms_hero", "Get started")}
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
            href="/docs/cli-reference/sms"
            onClick={() => track("sms_hero", "CLI reference")}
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

export function SmsClosingActions() {
  return (
    <div className="flex flex-wrap gap-3">
      <Button
        className="cursor-pointer"
        render={
          <a
            href="/docs/quickstart/sms"
            onClick={() => track("sms_closing", "Get started")}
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
            href="/docs/sms-sdk-reference"
            onClick={() => track("sms_closing", "SMS SDK reference")}
          />
        }
        size="lg"
        variant="outline"
      >
        SMS SDK reference
      </Button>
    </div>
  );
}
