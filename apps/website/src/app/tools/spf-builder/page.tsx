import { Card, CardContent } from "@wraps/ui/components/ui/card";
import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { LandingFooter } from "@/app/landing/components/footer";
import { LandingNavbar } from "@/app/landing/components/navbar";
import { JsonLd } from "@/components/json-ld";
import { pageMetadata } from "@/lib/page-metadata";
import SPFBuilderWidget from "./page-content";

const description =
  "Select your email providers, add IPs, get an SPF record with a live count of DNS lookups against the 10-lookup limit, or look up your domain's current record.";

export const metadata: Metadata = pageMetadata({
  title: "SPF Record Builder",
  description,
  path: "/tools/spf-builder",
});

const sections = [
  {
    heading: "What the builder writes",
    paragraphs: [
      "Choose the services that send mail as your domain, and the tool writes one v=spf1 TXT value. Kept terms with a -, ~ or ? qualifier from an imported record come first. Then come any IP addresses you add, as ip4: or ip6:, the other kept terms, the provider include: mechanisms, any custom includes, and the catch-all, or a kept redirect= in its place. It starts with AWS SES selected and ~all as the catch-all.",
      "There are 22 providers built in, including Google Workspace, Microsoft 365, AWS SES, Resend, SendGrid, Postmark, Mailchimp, Mailgun, HubSpot, Salesforce, Zendesk and Stripe. Each one carries a fixed lookup count. Providers change their own SPF records over time, so treat those counts as a close estimate and confirm the final record with a live check once it is published.",
    ],
  },
  {
    heading: "How the lookup counter works",
    paragraphs: [
      "SPF lets a receiver spend at most 10 DNS lookups while it evaluates your record (RFC 7208, section 4.6.4). The include, a, mx, ptr and exists mechanisms and the redirect modifier each cost one. The ip4, ip6 and all mechanisms cost none. If a record goes over, the receiver returns a permerror and SPF stops evaluating. Because each provider include can pull in includes of its own, the count grows faster than the number of providers.",
      "The counter adds up the built-in count for each provider you select. For a custom include, the tool queries the domain's SPF record over DNS-over-HTTPS and counts the include itself plus what it finds there, following nested includes and redirects. Until the answer arrives it assumes 2. If that name, or an include inside it, has no readable SPF record, the include still counts as 1 and the tool shows a warning, because receivers return a permerror for an include of a name with no SPF record. Each a, mx, ptr or exists term kept from your own record counts as 1, a kept ip4 or ip6 counts as none, and a kept include or redirect= counts like a custom include: 1 plus what the tool finds at the name it points to. The bar turns to a warning above 7 and an error above 10. Mailgun (5), Zoho (6) and Freshdesk (7) are the heaviest built-in providers, so they use up the budget fastest.",
    ],
    link: {
      href: "/blog/spf-guide",
      text: "Why the limit exists, and the ways around it: the SPF 10-lookup limit explained",
    },
  },
  {
    heading: "Other providers, IPs, and what to do over 10",
    paragraphs: [
      "If a service is not in the list, type its include domain into the Other Provider box, for example _spf.example.com. The tool adds it to the record and shows the lookup count it found next to it. Dedicated sending IPs go in the IP box. It accepts IPv4 (with an optional /prefix) or IPv6, and writes ip6: when the address contains a colon and ip4: otherwise.",
      "IP mechanisms do not count toward the limit, so they are the cheapest way to authorize a server you control. The trade-off is upkeep: if the address changes, the record has to change with it. The same is true of flattening, which swaps an include for the IPs it resolves to. It saves lookups, but you then have to keep those IPs current as the provider changes them.",
      "Start by removing includes for services you no longer send from. Old marketing tools are the usual culprit. Then look at the heavy ones: if a provider costs five lookups and you send one email a month through it, it may belong on a subdomain with its own SPF record instead. A subdomain gets its own budget of 10, which is a common way to split transactional mail from marketing mail.",
    ],
  },
  {
    heading: "Check your record and pick the catch-all",
    paragraphs: [
      "Enter your domain at the top and the tool fetches the current SPF record, counts its lookups and shows the result out of 10. It warns when the record uses above 7 lookups, or over 10, uses a +all or ?all catch-all, lacks -all or ~all, uses the deprecated ptr mechanism, uses a or mx (each costs a lookup), repeats an include, has a redirect that an all mechanism overrides, has mechanisms after its all, has nothing but the catch-all, has 8 or more includes, or is longer than 255 characters. It then replaces the builder's contents with that record: built-in providers it recognizes, other includes as custom includes, IPs and the -all, ~all or ?all catch-all. Everything else is cleared, so nothing you picked earlier carries over. A record with no catch-all and no redirect= gets ~all, which turns its neutral result into a soft fail. The builder has no control for a, mx, ptr, exists, redirect=, or an include, ip4 or ip6 with a -, ~ or ? qualifier, so it lists them under Kept from your record and lets you remove each one. Kept terms with a -, ~ or ? qualifier go first, before the IPs, and the rest go after the IPs, each group in its original order. A redirect= goes last and the record then has no catch-all, and a redirect= beside an all is dropped, since receivers ignore it. Anything after the first all is left out too, because receivers never test it. SPF uses the first term that matches, so the builder warns whenever it keeps a term with a -, ~ or ? qualifier. exp=, unknown modifiers and anything the builder doesn't recognize are dropped. If the record ends in +all, the builder warns and selects ~all. Compare the generated record with your current one before you publish it.",
      "Three options are offered. ~all (soft fail) marks mail from unlisted sources and lets DMARC decide what to do with it, which suits a domain that sends mail. -all (hard fail) tells receivers to reject it, and fits a parked domain that never sends. ?all (neutral) makes no assertion, so use it for testing only.",
    ],
  },
  {
    heading: "Publishing it, and what the tool leaves to you",
    paragraphs: [
      "Add the generated value as a TXT record at the root of your domain, which most DNS hosts show as @. If you already have an SPF record, edit that one instead of adding a second. A TXT value longer than 255 characters is stored as several quoted strings that receivers join back together. Most DNS hosts do this for you, but some need you to split it by hand. DNS changes can take a while to reach every resolver, so check the record again after publishing.",
      "The tool builds text. It does not publish anything to your DNS. It does not flatten records or count void lookups, which RFC 7208 says receivers should limit to 2 for names that return nothing. A valid SPF record is one input to deliverability, next to DKIM, DMARC, reputation and content. It does not guarantee inbox placement.",
    ],
  },
];

const faqs = [
  {
    question: "How many includes can an SPF record have?",
    answer:
      "There is no limit on includes as such. The limit is 10 DNS lookups for the whole evaluation, and every include costs one plus whatever it includes itself. Three or four providers can reach 10 if they nest.",
  },
  {
    question: "Can I have more than one SPF record?",
    answer:
      "No. A domain can publish only one SPF record, the TXT value that starts v=spf1. If a receiver finds two, it returns a permerror. Merge the includes from both into a single v=spf1 value.",
  },
  {
    question: "Should I end with ~all or -all?",
    answer:
      "Use ~all on a domain that sends mail and let DMARC enforce the result. Use -all on a domain that never sends. Under either, mail from an unlisted source doesn't pass SPF for DMARC, but a hard fail can get mail from a sender you forgot rejected outright, and some forwarding breaks SPF whatever you choose.",
  },
  {
    question: "Why does the tool warn about ptr?",
    answer:
      "RFC 7208 says the ptr mechanism should not be used. It is slow, unreliable and costs a lookup. Replace it with ip4, ip6 or an include for the service that sends your mail.",
  },
];

const webAppSchema = {
  "@context": "https://schema.org",
  "@type": "WebApplication",
  name: "SPF Record Builder",
  description,
  url: "https://wraps.dev/tools/spf-builder",
  applicationCategory: "DeveloperApplication",
  operatingSystem: "Any",
  offers: {
    "@type": "Offer",
    price: "0",
    priceCurrency: "USD",
  },
  provider: {
    "@type": "Organization",
    name: "Wraps",
    url: "https://wraps.dev",
  },
  featureList: [
    "Real-time DNS lookup counter",
    "Pre-configured email provider includes",
    "Custom IP address support",
    "Look up and check an existing SPF record",
    "Copy-to-clipboard functionality",
  ],
};

const faqSchema = {
  "@context": "https://schema.org",
  "@type": "FAQPage",
  mainEntity: faqs.map((faq) => ({
    "@type": "Question",
    name: faq.question,
    acceptedAnswer: { "@type": "Answer", text: faq.answer },
  })),
};

const linkClass = "text-brand-text underline underline-offset-2";

export default function SPFBuilderPage() {
  return (
    <>
      <JsonLd data={webAppSchema} />
      <JsonLd data={faqSchema} />
      <div className="min-h-screen bg-background">
        <LandingNavbar />

        {/* Main Content */}
        <main className="container mx-auto px-4 pt-24 pb-12">
          <div className="mx-auto max-w-4xl">
            <div className="mb-12">
              <div className="mb-5 inline-flex items-center gap-2 font-sans font-semibold text-2xs text-muted-foreground uppercase tracking-eyebrow">
                <span className="size-1.5 rounded-full bg-brand" />
                <span>wraps · free tool</span>
              </div>
              <h1 className="mb-4 text-pretty font-heading font-semibold text-3xl tracking-tight sm:text-5xl">
                SPF Record <span className="text-brand-text">Builder</span>
              </h1>
              <p className="max-w-2xl text-base text-muted-foreground sm:text-lg">
                Build valid SPF records while tracking the 10-lookup limit.
                Select your email providers and we'll generate the correct
                syntax.
              </p>
            </div>

            <Suspense>
              <SPFBuilderWidget />
            </Suspense>

            <div className="mt-12 space-y-8">
              {sections.map((section) => (
                <section key={section.heading}>
                  <h2 className="mb-3 font-heading font-semibold text-2xl tracking-tight">
                    {section.heading}
                  </h2>
                  <div className="space-y-3 wrap-anywhere text-muted-foreground">
                    {section.paragraphs.map((paragraph) => (
                      <p key={paragraph}>{paragraph}</p>
                    ))}
                  </div>
                  {"link" in section && section.link ? (
                    <p className="mt-3">
                      <Link className={linkClass} href={section.link.href}>
                        {section.link.text}
                      </Link>
                    </p>
                  ) : null}
                </section>
              ))}
            </div>

            <section className="mt-12">
              <h2 className="mb-4 font-heading font-semibold text-2xl tracking-tight">
                Questions
              </h2>
              <div className="space-y-4">
                {faqs.map((faq) => (
                  <Card className="border-border bg-card" key={faq.question}>
                    <CardContent>
                      <h3 className="mb-2 font-heading font-semibold text-base tracking-tight">
                        {faq.question}
                      </h3>
                      <p className="text-muted-foreground text-sm">
                        {faq.answer}
                      </p>
                    </CardContent>
                  </Card>
                ))}
              </div>
            </section>

            <section className="mt-12">
              <h2 className="mb-3 font-heading font-semibold text-2xl tracking-tight">
                Keep going
              </h2>
              <p className="text-muted-foreground">
                Published it? Build the matching{" "}
                <Link className={linkClass} href="/tools/dmarc-builder">
                  DMARC record
                </Link>
                , confirm your signing keys with the{" "}
                <Link className={linkClass} href="/tools/dkim-checker">
                  DKIM checker
                </Link>
                , or run the full scan of your domain from the{" "}
                <Link className={linkClass} href="/tools">
                  email deliverability tools
                </Link>
                .
              </p>
            </section>
          </div>
        </main>

        <LandingFooter />
      </div>
    </>
  );
}
