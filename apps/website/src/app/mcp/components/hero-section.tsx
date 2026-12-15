import { DotPattern } from "@wraps/ui/components/dot-pattern";
import { Badge } from "@wraps/ui/components/ui/badge";
import { Button } from "@wraps/ui/components/ui/button";
import { ArrowRight, BookOpen } from "lucide-react";
import Link from "next/link";

const tools = [
  {
    name: "list_recent_sends",
    description: "Recent sends from your email history",
    write: false,
  },
  {
    name: "get_email_event_log",
    description: "Full delivery timeline for a message",
    write: false,
  },
  {
    name: "verify_domain_status",
    description: "DKIM + verification status of a domain",
    write: false,
  },
  {
    name: "list_suppressions",
    description: "Bounce and complaint suppression list",
    write: false,
  },
  {
    name: "get_setup_status",
    description: "SES sandbox status and the next step to send",
    write: false,
  },
  {
    name: "estimate_cost",
    description: "Real Wraps + AWS cost for a volume",
    write: false,
  },
  {
    name: "send_email",
    description: "Send via your SES account, once write is on",
    write: true,
  },
  {
    name: "check_send_status",
    description: "Poll a send awaiting approval (enforced mode)",
    write: false,
  },
];

export function McpHeroSection() {
  return (
    <section className="relative overflow-hidden bg-linear-to-b from-background to-background/80 pt-20 pb-16 sm:pt-28">
      <div className="absolute inset-0">
        <DotPattern className="opacity-100" fadeStyle="ellipse" size="md" />
      </div>

      <div className="container relative mx-auto px-4 sm:px-6 lg:px-8">
        <div className="grid items-center gap-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)] lg:gap-14">
          {/* Left column — mono-forward copy */}
          <div>
            <div className="mb-5 inline-flex items-center gap-2 font-mono text-2xs text-muted-foreground uppercase tracking-eyebrow">
              <span className="size-1.5 rounded-full bg-brand" />
              <span>wraps · mcp server</span>
            </div>

            <h1 className="mb-6 text-pretty font-heading font-semibold text-4xl leading-tight tracking-tight sm:text-5xl">
              The MCP server for email{" "}
              <span className="text-brand-text">your agent owns.</span>
            </h1>

            {/* Mono anchor: the install command IS the marketing */}
            <pre className="mb-6 overflow-x-auto rounded-lg border border-border bg-card/60 px-4 py-3 font-mono text-sm leading-relaxed text-foreground/90">
              <span className="text-muted-foreground">$</span> npx -y{" "}
              <span className="text-brand-text">@wraps.dev/mcp</span>
            </pre>

            <p className="mb-3 max-w-md text-muted-foreground">
              Run it locally for seven tools over the AWS SES stack in your
              account, eight in enforced mode: send history, delivery events,
              domain status, suppressions, setup status, cost estimates and
              guarded sending. It runs over stdio, and your AWS credentials
              never leave your machine. With a Wraps API key it serves the
              account tools too.
            </p>
            <p className="mb-6 max-w-md text-muted-foreground">
              Or connect to{" "}
              <code className="font-mono text-foreground/90 text-sm">
                https://api.wraps.dev/mcp
              </code>{" "}
              for the account tools: contacts, templates, broadcasts, workflows.
              It takes a Wraps API key, there is nothing to install, and it
              needs no AWS credentials.
            </p>

            <div className="flex flex-col gap-3 sm:flex-row">
              <Button
                size="lg"
                variant="brand"
                render={<Link href="/docs/mcp-reference" />}
              >
                Read the MCP docs
                <ArrowRight className="ml-2 size-4" />
              </Button>
              <Button
                size="lg"
                variant="outline"
                render={
                  <a
                    href="https://www.npmjs.com/package/@wraps.dev/mcp"
                    rel="noopener noreferrer"
                    target="_blank"
                  />
                }
              >
                <BookOpen className="size-4" />
                View on npm
              </Button>
            </div>
          </div>

          {/* Right column — the tool surface */}
          <div className="relative">
            <div className="absolute -inset-4 rounded-3xl bg-brand/10 opacity-60 blur-2xl" />
            <div className="relative overflow-hidden rounded-xl border border-border bg-card/80 shadow-sm backdrop-blur">
              <div className="flex items-center gap-2 border-border border-b px-4 py-2.5">
                <span className="size-1.5 rounded-full bg-brand" />
                <span className="font-mono text-muted-foreground text-xs">
                  local · 7 tools · 8 in enforced mode
                </span>
              </div>
              <ul className="divide-y divide-border">
                {tools.map((tool) => (
                  <li
                    className="flex items-center justify-between gap-3 px-4 py-3"
                    key={tool.name}
                  >
                    <div className="min-w-0">
                      <p className="truncate font-mono text-sm text-foreground/90">
                        {tool.name}
                      </p>
                      <p className="truncate text-muted-foreground text-xs">
                        {tool.description}
                      </p>
                    </div>
                    <Badge
                      className="shrink-0"
                      variant={tool.write ? "brand" : "outline"}
                    >
                      {tool.write ? "write" : "read"}
                    </Badge>
                  </li>
                ))}
              </ul>
              <div className="flex items-center justify-between gap-3 border-border border-t bg-muted/30 px-4 py-3">
                <div className="min-w-0">
                  <p className="truncate font-mono text-sm text-foreground/90">
                    hosted · api.wraps.dev/mcp
                  </p>
                  <p className="truncate text-muted-foreground text-xs">
                    Account tools with a wraps_ key, no install
                  </p>
                </div>
                <Badge className="shrink-0" variant="outline">
                  http
                </Badge>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
