"use client";

import { Button } from "@wraps/ui/components/ui/button";
import { ArrowRight } from "lucide-react";
import { CLOSING_CTA_LABELS, trackClosingCtaClick } from "@/lib/closing-cta";

/** The closing panel's two buttons, both tracked as `cta_click` with the closing variant. */
export function CTAButtons() {
  return (
    <div className="flex flex-wrap gap-3">
      <Button
        render={
          <a
            href="https://app.wraps.dev/auth?mode=signup"
            onClick={() => trackClosingCtaClick("primary")}
          />
        }
        size="lg"
        variant="brand"
      >
        {CLOSING_CTA_LABELS.primary}
        <ArrowRight aria-hidden="true" className="ms-2 size-4" />
      </Button>
      <Button
        render={<a href="#how" onClick={() => trackClosingCtaClick("how")} />}
        size="lg"
        variant="outline"
      >
        {CLOSING_CTA_LABELS.how}
      </Button>
    </div>
  );
}
