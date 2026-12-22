import { Button } from "@wraps/ui/components/ui/button";
import Link from "next/link";

export function ByocCtaSection() {
  return (
    <section className="py-24">
      <div className="mx-auto max-w-5xl px-4 sm:px-6 lg:px-8">
        <div className="overflow-hidden rounded-2xl bg-foreground px-8 py-16 text-background">
          <div className="mb-5 inline-flex items-center gap-2 font-mono text-2xs text-background/60 uppercase tracking-eyebrow">
            <span className="size-1.5 rounded-full bg-brand" />
            <span>BYOC sending infrastructure</span>
          </div>

          <h2 className="mb-4 font-heading font-semibold text-3xl tracking-tight md:text-4xl">
            Deploy sending infrastructure you own.
          </h2>
          <p className="mb-8 max-w-xl text-background/70">
            One CLI command deploys email sending into your own AWS account. No
            cluster, no sales call.
          </p>

          <div className="flex flex-wrap items-center gap-3">
            <Button
              render={<a href="https://app.wraps.dev/auth?mode=signup" />}
              size="lg"
              variant="brand"
            >
              Start sending
            </Button>
            <Button
              className="border-background/30 bg-transparent text-background hover:bg-background/10 hover:text-background"
              render={<Link href="/docs/quickstart" />}
              size="lg"
              variant="outline"
            >
              Read the docs
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
