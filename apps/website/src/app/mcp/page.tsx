import type { Metadata } from "next";
import { LandingFooter } from "@/app/landing/components/footer";
import { LandingNavbar } from "@/app/landing/components/navbar";
import { JsonLd } from "@/components/json-ld";
import { pageMetadata } from "@/lib/page-metadata";
import { McpCtaSection } from "./components/cta-section";
import { McpGuardrailsSection } from "./components/guardrails-section";
import { McpHeroSection } from "./components/hero-section";
import { McpSetupSection } from "./components/setup-section";
import { McpToolsSection } from "./components/tools-section";

const softwareSchema = {
  "@context": "https://schema.org",
  "@type": "SoftwareApplication",
  name: "Wraps MCP Server",
  applicationCategory: "DeveloperApplication",
  operatingSystem: "macOS, Linux, Windows",
  offers: {
    "@type": "Offer",
    price: "0",
    priceCurrency: "USD",
  },
  description:
    "MCP server for AWS SES email infrastructure. Query send history, delivery events, domain status, and suppressions — and send email with guardrails — from Claude Code, Claude Desktop, Cursor, or any MCP client. The local server runs on your machine and your AWS credentials never leave it. A hosted endpoint at https://api.wraps.dev/mcp serves the Wraps account tools with an API key, with nothing to install.",
  url: "https://wraps.dev/mcp",
  author: {
    "@type": "Organization",
    name: "Wraps",
    url: "https://wraps.dev",
  },
  license: "https://opensource.org/licenses/MIT",
  programmingLanguage: "TypeScript",
};

export const metadata: Metadata = pageMetadata({
  title: "MCP server for Amazon SES email",
  description:
    "Give your AI agent your email infrastructure: SES send history, delivery events, domain status and guarded sending locally (npx -y @wraps.dev/mcp), or your Wraps account tools hosted at api.wraps.dev/mcp.",
  path: "/mcp",
  social: {
    description:
      "Give your AI agent your email infrastructure. The local server runs against your AWS account: send history, delivery events, domain status, suppressions and guarded sending. The hosted one at api.wraps.dev/mcp serves your Wraps account tools with an API key.",
    twitterCopy: {
      description:
        "Local: seven MCP tools over the AWS SES stack in your account, eight in enforced mode, read by default. Hosted: your Wraps account tools at api.wraps.dev/mcp, nothing to install.",
    },
  },
});

export default function McpPage() {
  return (
    <>
      <JsonLd data={softwareSchema} />
      <div className="min-h-screen bg-background">
        <LandingNavbar />
        <main>
          <McpHeroSection />
          <McpToolsSection />
          <McpSetupSection />
          <McpGuardrailsSection />
          <McpCtaSection />
        </main>
        <LandingFooter />
      </div>
    </>
  );
}
