"use client";

import { Button } from "@wraps/ui/components/ui/button";
import Link from "next/link";
import { trackEvent } from "@/utils/analytics";

const SIGNUP_URL = "https://app.wraps.dev/auth?mode=signup";

/**
 * A page's primary "Start free" button and one secondary link, both reporting
 * `cta_click` with the visible text and the section they sit in. Internal
 * secondary links go through `next/link` for prefetch and client navigation.
 */
export function TrackedCtaPair({
  location,
  secondary,
}: {
  location: string;
  secondary: { label: string; href: string };
}) {
  const track = (ctaText: string) =>
    trackEvent("cta_click", { location, cta_text: ctaText });
  const internal = secondary.href.startsWith("/");

  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button
        className="cursor-pointer"
        size="lg"
        variant="brand"
        render={<a href={SIGNUP_URL} onClick={() => track("Start free")} />}
      >
        Start free
      </Button>
      <Button
        className="cursor-pointer"
        size="lg"
        variant="outline"
        render={
          internal ? (
            <Link
              href={secondary.href}
              onClick={() => track(secondary.label)}
            />
          ) : (
            <a href={secondary.href} onClick={() => track(secondary.label)} />
          )
        }
      >
        {secondary.label}
      </Button>
    </div>
  );
}
