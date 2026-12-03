import { Badge } from "@wraps/ui/components/ui/badge";
import { Card, CardContent } from "@wraps/ui/components/ui/card";

const tools = [
  {
    name: "list_recent_sends",
    write: false,
    description:
      "List recent sends from your email history table — who, what, when, and current status.",
    prompt: "“What did we send to acme.com this week?”",
  },
  {
    name: "get_email_event_log",
    write: false,
    description:
      "The full delivery event log for one message: Send, Delivery, Bounce, Complaint, Open, Click.",
    prompt: "“Why did the reset email to dana@ bounce?”",
  },
  {
    name: "verify_domain_status",
    write: false,
    description:
      "Verification and DKIM status of a sending domain, straight from SES.",
    prompt: "“Is mail.myapp.com verified yet?”",
  },
  {
    name: "list_suppressions",
    write: false,
    description:
      "Addresses on your SES suppression list, filterable by BOUNCE or COMPLAINT.",
    prompt: "“Who complained in the last import?”",
  },
  {
    name: "get_setup_status",
    write: false,
    description:
      "Whether the SES account is still in the sandbox, with the one next step that unblocks a first send.",
    prompt: "“Can this account send to real customers yet?”",
  },
  {
    name: "estimate_cost",
    write: false,
    description:
      "What a given send volume actually costs on Wraps + AWS, itemized — including whether the account is on the SES rate it should be.",
    prompt: "“What would 500K emails a month cost us?”",
  },
  {
    name: "send_email",
    write: true,
    description:
      "Send a transactional email through your SES account. Refuses to send until you set WRAPS_WRITE_ENABLED, and caps recipients per call.",
    prompt: "“Email the weekly report to the team.”",
  },
  {
    name: "check_send_status",
    write: false,
    description:
      "Poll the outcome of a send that's waiting on operator approval (enforced mode).",
    prompt: "“Did anyone approve that send yet?”",
  },
];

const hostedGroups = [
  {
    name: "Contacts and segments",
    tools: "list_contacts, create_contact, import_contacts, create_segment",
    description:
      "Look up, add, import and segment the contacts in your Wraps organization.",
    prompt: "“Add these 40 signups and put them in the beta segment.”",
  },
  {
    name: "Templates and broadcasts",
    tools: "list_templates, create_template, create_broadcast, send_broadcast",
    description:
      "Create and publish a template, make a broadcast draft, then send it now or at a set time. send_broadcast needs confirm: true.",
    prompt: "“Draft the November update broadcast for the beta segment.”",
  },
  {
    name: "Workflows and events",
    tools: "list_workflows, trigger_workflow, track_event, list_events",
    description:
      "Track custom events, trigger a workflow, and read its executions and their status.",
    prompt: "“Did the onboarding workflow run for dana@?”",
  },
  {
    name: "Account and inbound",
    tools:
      "get_account_health, get_email_metrics, list_inbound_emails, email_check",
    description:
      "Account health, email metrics, inbound email, brand kits, adding and removing suppressions and the email_check pre-send check.",
    prompt: "“Is the account healthy enough to send to the full list?”",
  },
];

export function McpToolsSection() {
  return (
    <section className="bg-muted/30 py-16 sm:py-24">
      <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        <div className="mb-12 max-w-3xl">
          <h2 className="mb-3 font-bold text-3xl tracking-tight sm:text-4xl">
            Your agent can answer email questions itself.
          </h2>
          <p className="text-lg text-muted-foreground">
            Deliverability debugging, domain checks, suppression lookups — the
            questions you'd open the AWS console for become one tool call in
            Claude Code, Claude Desktop, Cursor, or any MCP client.
          </p>
        </div>

        <h3 className="mb-4 font-medium text-muted-foreground text-sm uppercase tracking-wide">
          Local server · SES in your AWS account
        </h3>
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {tools.map((tool) => (
            <Card key={tool.name}>
              <CardContent className="p-5">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <p className="truncate font-mono text-sm">{tool.name}</p>
                  <Badge
                    className="shrink-0"
                    variant={tool.write ? "brand" : "outline"}
                  >
                    {tool.write ? "write" : "read"}
                  </Badge>
                </div>
                <p className="mb-3 text-muted-foreground text-sm">
                  {tool.description}
                </p>
                <p className="font-mono text-muted-foreground text-xs">
                  {tool.prompt}
                </p>
              </CardContent>
            </Card>
          ))}
        </div>

        <div className="mt-14 mb-6 max-w-3xl">
          <h3 className="mb-2 font-medium text-muted-foreground text-sm uppercase tracking-wide">
            Hosted server · your Wraps account
          </h3>
          <p className="text-muted-foreground">
            <code className="font-mono text-foreground text-sm">
              https://api.wraps.dev/mcp
            </code>{" "}
            serves the API-backed tools with a Wraps API key and no AWS
            credentials. It has none of the local tools above (
            <code className="font-mono text-foreground text-sm">
              estimate_cost
            </code>{" "}
            is on the public docs server), and what a call may change comes from
            the key&apos;s scopes and your plan.
          </p>
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          {hostedGroups.map((group) => (
            <Card key={group.name}>
              <CardContent className="p-5">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <p className="font-medium text-sm">{group.name}</p>
                  <Badge className="shrink-0" variant="outline">
                    hosted
                  </Badge>
                </div>
                <p className="mb-3 text-muted-foreground text-sm">
                  {group.description}
                </p>
                <p className="mb-3 font-mono text-foreground/80 text-xs">
                  {group.tools}
                </p>
                <p className="font-mono text-muted-foreground text-xs">
                  {group.prompt}
                </p>
              </CardContent>
            </Card>
          ))}
        </div>
      </div>
    </section>
  );
}
