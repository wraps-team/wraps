"use client";

import { Badge } from "@wraps/ui/components/ui/badge";
import { Button } from "@wraps/ui/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@wraps/ui/components/ui/card";
import { ArrowLeft, ArrowRight, Terminal } from "lucide-react";
import Link from "next/link";
import { CLICommand } from "@/components/docs/cli-command";
import { DocsLayout } from "@/components/docs-layout";

type EmailDataCommand = {
  command: string;
  summary: string;
  flags?: string;
  data?: string;
  notes?: string;
};

const EMAIL_DATA_COMMANDS: EmailDataCommand[] = [
  {
    command: "email templates list",
    summary: "List templates.",
    flags:
      "--limit (1-100), --cursor, --status (DRAFT, PUBLISHED or ARCHIVED), --channel (email or sms), --search",
    data: "templates, nextCursor",
  },
  {
    command: "email templates get <id>",
    summary: "Show one template. The source is included by default.",
    flags: "--without-source",
    data: "id, name, slug, channel, emailType, status, subject, previewText, description, variables, source, sourceHash, compiledHtml, compiledText, lastEditedFrom, publishedAt, createdAt, updatedAt",
  },
  {
    command: "email templates pull",
    summary: "Write every template to <slug>.tsx files in a local folder.",
    flags:
      "--out-dir (default wraps/templates), --dry-run, --yes (needed to overwrite existing files)",
    data: "outDir, dryRun, files (id, slug, path, exists, written), skipped",
    notes: "Refuses to overwrite existing local files unless --yes is given.",
  },
  {
    command: "email templates publish <id>",
    summary: "Publish a template to SES. This makes it live.",
    flags:
      "--yes (required), --aws-account-id (required when the organization has more than one AWS account)",
    data: "id, publishedAt, sesTemplateName, awsAccountId",
  },
  {
    command: "email templates duplicate <id>",
    summary: "Copy a template as a new draft.",
    data: "The same keys as email templates get",
    notes: "The copy is always a DRAFT.",
  },
  {
    command: "email templates delete <id...>",
    summary:
      "Delete up to 100 templates, with their versions. A published SES copy is removed too if Wraps has a record of creating it, unless another template uses the same SES name.",
    flags:
      "--yes (required), --dry-run (previews the delete and makes no request)",
    data: "dryRun, route (single or bulk), deleted, notFound, count, and wouldDelete in a dry run",
    notes:
      "If any template is still used by a draft, scheduled, queued or processing broadcast, or by an enabled workflow, the whole delete is refused with CONFLICT and nothing is deleted. The error names the blocking template ids.",
  },
  {
    command: "email suppressions list",
    summary: "List the SES suppression list.",
    flags:
      "--account <awsAccountId>, --reason (bounce or complaint), --limit (1-100), --cursor",
    data: "entries (email, reason, awsAccountId, lastUpdated), nextCursor, hasMore, deniedAccountIds, unreachableAccountIds",
    notes:
      "Without --account it covers every connected AWS account. --account takes the id that email health lists, not the 12-digit AWS account number. The cursor is opaque: repeat the same --account and --reason with it. A page can be empty while hasMore is true.",
  },
  {
    command: "email suppressions add <email...>",
    summary:
      "Add up to 100 addresses to an AWS account's SES suppression list, so Wraps stops sending to them.",
    flags:
      "--account <awsAccountId> (required), --reason bounce|complaint (required), --file <path> (one address per line), --yes (required), --dry-run",
    data: "awsAccountId, reason, dryRun, results (email, success, alreadyPresent, error on a failure), added, alreadyPresent, failed",
    notes:
      "Adds are idempotent: an address that is already suppressed is reported as alreadyPresent. If any address fails, the command exits with code 1. Undo one address with email suppressions remove.",
  },
  {
    command: "email suppressions remove <email>",
    summary: "Remove one address from an AWS account's suppression list.",
    flags:
      "--account <awsAccountId> (required), --yes (required), --dry-run, --acknowledge-complaint",
    data: "email, awsAccountId, dryRun, wasPresent",
    notes:
      "An address suppressed for a spam complaint also needs --acknowledge-complaint. The CLI sends that flag only when you pass it. Pass it only after you have confirmed that sending to the address is safe. --dry-run previews the removal and makes no request.",
  },
  {
    command: "email metrics",
    summary:
      "Aggregate sends, opens, clicks, bounces and cost for the organization.",
    flags:
      "--start-date, --end-date (ISO 8601), --timezone, --granularity (hourly, daily, weekly or monthly), --dimensions (period, domain, broadcast, template, source, account, region), --broadcast-id, --template-id, --aws-account-id",
    data: "object, totals, data, meta",
    notes:
      "Not paginated. Errors: INVALID_DATE, INVALID_DATE_RANGE, INVALID_GRANULARITY.",
  },
  {
    command: "email health",
    summary:
      "Check SES health per AWS account. Each account's id is the value for --aws-account-id.",
    data: "status, checkedAt, accounts (each with id, accountNumber, region, status, checkedAt, sandbox, productionAccessEnabled, sendingEnabled, enforcementStatus, quota, reputation)",
  },
  {
    command: "email agent approvals list",
    summary: "List the approval queue.",
    flags: "--status (PENDING, APPROVED, REJECTED, SENT or FAILED)",
    data: "approvals, nextCursor",
    notes:
      "No --limit or --cursor. The whole queue is returned, and nextCursor is always null.",
  },
  {
    command: "email agent approvals approve --id <id>",
    summary: "Approve a pending send. This executes it.",
    flags: "--id (required), --yes (required)",
    data: "id, agentId, organizationId, status, payload, reason, messageId, errorMessage, decidedAt, decidedBy, createdAt, updatedAt",
  },
  {
    command: "email agent approvals reject --id <id>",
    summary: "Reject a pending send.",
    flags: "--id (required), --yes (required)",
    data: "id, agentId, organizationId, status, payload, reason, messageId, errorMessage, decidedAt, decidedBy, createdAt, updatedAt",
  },
];

export default function CLIReferenceEmailPageContent() {
  return (
    <DocsLayout>
      {/* Breadcrumb */}
      <div className="mb-6">
        <Button
          className="gap-2"
          render={<Link href="/docs/cli-reference" />}
          size="sm"
          variant="ghost"
        >
          <ArrowLeft className="h-4 w-4" />
          CLI Reference
        </Button>
      </div>

      {/* Page Header */}
      <div className="mb-12">
        <Badge className="mb-4" variant="outline">
          CLI Reference / Email
        </Badge>
        <h1 className="mb-4 font-bold text-4xl tracking-tight">
          Email Commands
        </h1>
        <p className="text-lg text-muted-foreground">
          Deploy and manage AWS SES email infrastructure with event tracking,
          analytics, and domain management.
        </p>
      </div>

      {/* wraps email init */}
      <section className="mb-12">
        <h2 className="mb-4 flex items-center gap-2 font-bold text-2xl">
          <Terminal className="h-6 w-6 text-primary" />
          wraps email init
        </h2>
        <p className="mb-4 text-muted-foreground">
          Deploy new email infrastructure to your AWS account. This is the
          primary command for setting up Wraps email for the first time.
        </p>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Usage</CardTitle>
          </CardHeader>
          <CardContent>
            <CLICommand command="npx @wraps.dev/cli email init [options]" />
          </CardContent>
        </Card>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Options</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              <div>
                <code className="rounded bg-muted px-2 py-1">
                  -d, --domain &lt;domain&gt;
                </code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Domain to configure for sending emails (e.g., yourdomain.com)
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">
                  -r, --region &lt;region&gt;
                </code>
                <p className="mt-2 text-muted-foreground text-sm">
                  AWS region to deploy infrastructure (default: us-east-1)
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">
                  --preset &lt;preset&gt;
                </code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Configuration preset: starter, production, enterprise, or
                  custom
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">
                  -p, --provider &lt;provider&gt;
                </code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Hosting provider: vercel, aws, railway, or other
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">--preview</code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Preview infrastructure changes without deploying
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">-y, --yes</code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Skip the deploy confirmation
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">--quick</code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Fast path: sensible defaults, minimal prompts
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">--json</code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Machine-readable output; suppresses interactive UI
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">-f, --force</code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Proceed past preflight resource conflicts without the
                  "Continue anyway?" confirm
                </p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">What It Does</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="list-disc space-y-2 pl-5 text-muted-foreground text-sm">
              <li>Validates your AWS credentials and account access</li>
              <li>
                Prompts for configuration preferences (if not provided via
                flags)
              </li>
              <li>
                Shows estimated monthly AWS costs based on selected features
              </li>
              <li>
                Deploys AWS SES, DynamoDB, Lambda, EventBridge, SQS, and IAM
                roles
              </li>
              <li>
                Sets up OIDC provider for Vercel deployments (if selected)
              </li>
              <li>Creates configuration metadata for future commands</li>
              <li>Takes 1-2 minutes to complete</li>
            </ul>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Examples</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div>
              <p className="mb-2 text-muted-foreground text-sm">
                Interactive setup (recommended for first time):
              </p>
              <CLICommand command="npx @wraps.dev/cli email init" />
            </div>
            <div className="mt-4">
              <p className="mb-2 text-muted-foreground text-sm">
                Non-interactive with all options:
              </p>
              <CLICommand command="npx @wraps.dev/cli email init --domain yourdomain.com --region us-west-2 --preset production --provider vercel --yes" />
            </div>
          </CardContent>
        </Card>
      </section>

      {/* wraps email status */}
      <section className="mb-12">
        <h2 className="mb-4 flex items-center gap-2 font-bold text-2xl">
          <Terminal className="h-6 w-6 text-primary" />
          wraps email status
        </h2>
        <p className="mb-4 text-muted-foreground">
          Display detailed status for email infrastructure, including SES
          domains, verification status, and configuration details.
        </p>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Usage</CardTitle>
          </CardHeader>
          <CardContent>
            <CLICommand command="npx @wraps.dev/cli email status" />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">What It Displays</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="list-disc space-y-2 pl-5 text-muted-foreground text-sm">
              <li>SES domain verification and DKIM status</li>
              <li>MAIL FROM domain configuration</li>
              <li>Active features and preset</li>
              <li>Deployed AWS resources</li>
              <li>DNS records that need configuration</li>
            </ul>
          </CardContent>
        </Card>
      </section>

      {/* wraps email plan */}
      <section className="mb-12">
        <h2 className="mb-4 flex items-center gap-2 font-bold text-2xl">
          <Terminal className="h-6 w-6 text-primary" />
          wraps email plan
        </h2>
        <p className="mb-4 text-muted-foreground">
          Show the SES pricing plan for each Region you've deployed to, price
          your recent sending volume under all four billing modes, and
          optionally switch a Region's plan.
        </p>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Usage</CardTitle>
          </CardHeader>
          <CardContent>
            <CLICommand command="npx @wraps.dev/cli email plan" />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Options</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="space-y-2 text-sm">
              <li>
                <code className="rounded bg-muted px-2 py-1">
                  --region &lt;region&gt;
                </code>{" "}
                <span className="text-muted-foreground">
                  Region to read or change. Required with{" "}
                  <code className="rounded bg-muted px-1">--set</code> when
                  you've deployed to more than one Region and the terminal isn't
                  interactive.
                </span>
              </li>
              <li>
                <code className="rounded bg-muted px-2 py-1">
                  --volume &lt;n&gt;
                </code>{" "}
                <span className="text-muted-foreground">
                  Monthly volume to price. Defaults to your last 24 hours of
                  sending × 30.
                </span>
              </li>
              <li>
                <code className="rounded bg-muted px-2 py-1">
                  --set &lt;NONE|ESSENTIALS|PRO|ENTERPRISE&gt;
                </code>{" "}
                <span className="text-muted-foreground">
                  Switch the Region's plan.{" "}
                  <code className="rounded bg-muted px-1">NONE</code> is à la
                  carte. Asks for confirmation.
                </span>
              </li>
              <li>
                <code className="rounded bg-muted px-2 py-1">--yes</code>{" "}
                <span className="text-muted-foreground">
                  Skip the confirmation for{" "}
                  <code className="rounded bg-muted px-1">--set</code>.
                </span>
              </li>
              <li>
                <code className="rounded bg-muted px-2 py-1">--json</code>{" "}
                <span className="text-muted-foreground">
                  Machine-readable output.
                </span>
              </li>
            </ul>
          </CardContent>
        </Card>
      </section>

      {/* wraps email vdm */}
      <section className="mb-12">
        <h2 className="mb-4 flex items-center gap-2 font-bold text-2xl">
          <Terminal className="h-6 w-6 text-primary" />
          wraps email vdm
        </h2>
        <p className="mb-4 text-muted-foreground">
          Show, and optionally switch, Virtual Deliverability Manager (VDM) for
          the account in a Region — the dashboard and advisor recommendations
          bundled with the Essentials, Pro and Enterprise SES pricing plans.
        </p>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Usage</CardTitle>
          </CardHeader>
          <CardContent>
            <CLICommand command="npx @wraps.dev/cli email vdm" />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Options</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="space-y-2 text-sm">
              <li>
                <code className="rounded bg-muted px-2 py-1">
                  --region &lt;region&gt;
                </code>{" "}
                <span className="text-muted-foreground">
                  Region to read or change. Required when you've deployed to
                  more than one Region and the terminal isn't interactive.
                </span>
              </li>
              <li>
                <code className="rounded bg-muted px-2 py-1">--enable</code>{" "}
                <span className="text-muted-foreground">
                  Turn VDM on for the account. With no other flags, also turns
                  on engagement metrics and optimized shared delivery.
                </span>
              </li>
              <li>
                <code className="rounded bg-muted px-2 py-1">--disable</code>{" "}
                <span className="text-muted-foreground">
                  Turn VDM off for the account. Mutually exclusive with{" "}
                  <code className="rounded bg-muted px-1">--enable</code>.
                </span>
              </li>
              <li>
                <code className="rounded bg-muted px-2 py-1">
                  --engagement / --no-engagement
                </code>{" "}
                <span className="text-muted-foreground">
                  Override the engagement-metrics sub-setting when enabling.
                </span>
              </li>
              <li>
                <code className="rounded bg-muted px-2 py-1">
                  --optimized-delivery / --no-optimized-delivery
                </code>{" "}
                <span className="text-muted-foreground">
                  Override the optimized-shared-delivery sub-setting when
                  enabling.
                </span>
              </li>
              <li>
                <code className="rounded bg-muted px-2 py-1">--yes</code>{" "}
                <span className="text-muted-foreground">
                  Skip the confirmation for{" "}
                  <code className="rounded bg-muted px-1">--enable</code>/
                  <code className="rounded bg-muted px-1">--disable</code>.
                </span>
              </li>
              <li>
                <code className="rounded bg-muted px-2 py-1">--json</code>{" "}
                <span className="text-muted-foreground">
                  Machine-readable output.
                </span>
              </li>
            </ul>
          </CardContent>
        </Card>
      </section>

      {/* wraps email domains */}
      <section className="mb-12">
        <h2 className="mb-4 flex items-center gap-2 font-bold text-2xl">
          <Terminal className="h-6 w-6 text-primary" />
          wraps email domains
        </h2>
        <p className="mb-4 text-muted-foreground">
          Manage domains in AWS SES. Add domains, list all configured domains,
          retrieve DKIM tokens, verify DNS records, and remove domains from SES.
        </p>

        {/* domains add */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email domains add
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            Add a new domain to AWS SES with DKIM signing enabled. The command
            asks what the domain is for. For a new domain, opens and clicks are
            tracked for Marketing and Notifications, and not tracked for
            Transactional and Other. With{" "}
            <code className="rounded bg-muted px-1">--yes</code> the purpose is
            Other, so the domain is not tracked. If the domain&apos;s event
            destination already exists, it is left as it is: the command reads
            it, saves and prints what it has, and names the command that applies
            your choice. Change it later with{" "}
            <code className="rounded bg-muted px-1">
              wraps email domains config --domain &lt;domain&gt; --opens
              --clicks
            </code>
            .
          </p>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email domains add -d <domain>" />
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Options</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-2 text-sm">
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    -d, --domain &lt;domain&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    (required) Domain name to add
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --tracking-domain &lt;host|none&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Custom redirect domain for open/click links. Defaults to{" "}
                    <code className="rounded bg-muted px-1">
                      track.&lt;domain&gt;
                    </code>
                    ; pass <code className="rounded bg-muted px-1">none</code>{" "}
                    to skip.
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --tracking-https / --no-tracking-https
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Serve tracking links over HTTPS via a CloudFront
                    distribution + free ACM certificate in your account
                    (defaults to on when a tracking domain is set). Costs a
                    CloudFront distribution: fractions of a cent per 10k
                    tracking requests; the certificate is free.
                  </span>
                </li>
              </ul>
            </CardContent>
          </Card>
        </div>

        {/* domains list */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email domains list
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            List all domains configured in AWS SES with their verification and
            DKIM status.
          </p>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email domains list" />
            </CardContent>
          </Card>
        </div>

        {/* domains get-dkim */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email domains get-dkim
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            Retrieve DKIM tokens for a domain to configure DNS records.
          </p>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email domains get-dkim -d <domain>" />
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Options</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-2 text-sm">
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    -d, --domain &lt;domain&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    (required) Domain name to get DKIM tokens for
                  </span>
                </li>
              </ul>
            </CardContent>
          </Card>
        </div>

        {/* domains verify */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email domains verify
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            Check the DNS verification status of a domain, including DKIM, SPF,
            and DMARC records.
          </p>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email domains verify -d <domain>" />
            </CardContent>
          </Card>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">What It Checks</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="list-disc space-y-2 pl-5 text-muted-foreground text-sm">
                <li>SES domain verification status</li>
                <li>DKIM DNS records (3 CNAME records)</li>
                <li>SPF record (TXT record for sender verification)</li>
                <li>
                  DMARC record (TXT record for email authentication policy)
                </li>
                <li>MAIL FROM MX records (if custom MAIL FROM configured)</li>
                <li>Provides copy-paste ready DNS record values</li>
              </ul>
            </CardContent>
          </Card>
        </div>

        {/* domains remove */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email domains remove
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            Remove a domain from AWS SES. This action cannot be undone.
          </p>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email domains remove -d <domain>" />
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Options</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-2 text-sm">
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    -d, --domain &lt;domain&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    (required) Domain name to remove
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    -f, --force
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Skip confirmation prompt
                  </span>
                </li>
              </ul>
            </CardContent>
          </Card>
        </div>

        {/* domains config */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email domains config
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            Configure SES configuration set options for a domain. Adjusts
            tracking, delivery, reputation, suppression, archiving, sending, and
            VDM settings directly on the domain&apos;s SES configuration set.
            Works in interactive menu mode or non-interactively via flags.
          </p>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email domains config [options]" />
            </CardContent>
          </Card>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Options</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-3 text-sm">
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    -d, --domain &lt;domain&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Domain to configure (prompted interactively if omitted)
                  </span>
                </li>
                <li className="pt-1 font-medium text-foreground">Tracking</li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --opens / --no-opens
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Enable or disable open tracking. Clicks keep their current
                    setting, except that clicks you turned off earlier stay off
                    (even if SES still has them on). Off leaves OPEN out of the
                    domain&apos;s SES event destination.
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --clicks / --no-clicks
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Enable or disable click tracking. Opens keep their current
                    setting, except that opens you turned off earlier stay off
                    (even if SES still has them on). Off leaves CLICK out of the
                    domain&apos;s SES event destination.
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --tracking-domain &lt;host|none&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Set or clear the custom redirect domain on this
                    domain&apos;s configuration set. Must be a subdomain of the
                    domain. Not available for the primary domain — use{" "}
                    <code className="rounded bg-muted px-1">
                      wraps email upgrade
                    </code>
                    .
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --tracking-https / --no-tracking-https
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Enable or disable HTTPS for the tracking domain, backed by a
                    CloudFront distribution and an ACM certificate in your
                    account. Requires a tracking domain to already be set. Costs
                    a CloudFront distribution: fractions of a cent per 10k
                    tracking requests; the certificate is free.
                  </span>
                </li>
                <li className="pt-1 font-medium text-foreground">Delivery</li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --tls-required / --no-tls-required
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Require TLS encryption for delivery
                  </span>
                </li>
                <li className="pt-1 font-medium text-foreground">Sending</li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --sending-enabled / --no-sending-enabled
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Enable or disable sending for this domain
                  </span>
                </li>
                <li className="pt-1 font-medium text-foreground">Reputation</li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --reputation-metrics / --no-reputation-metrics
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Enable or disable reputation metrics tracking
                  </span>
                </li>
                <li className="pt-1 font-medium text-foreground">
                  Suppression
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --suppress-bounce / --no-suppress-bounce
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Add or remove BOUNCE from the suppression list
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --suppress-complaint / --no-suppress-complaint
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Add or remove COMPLAINT from the suppression list
                  </span>
                </li>
                <li className="pt-1 font-medium text-foreground">Archive</li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --archive / --no-archive
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Enable or disable email archiving via Mail Manager
                  </span>
                </li>
                <li className="pt-1 font-medium text-foreground">
                  VDM (Virtual Deliverability Manager)
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --vdm-engagement / --no-vdm-engagement
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Enable or disable VDM engagement tracking
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --vdm-inbox / --no-vdm-inbox
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Enable or disable VDM optimized shared delivery (AWS picks
                    the best shared IPs per mailbox provider)
                  </span>
                </li>
                <li className="pt-1 font-medium text-foreground">
                  Email validation
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --auto-validation / --no-auto-validation
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Enable or disable SES Auto Validation (suppress sends that
                    fail address validation before they're attempted)
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --validation-threshold &lt;medium|high|managed&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Confidence threshold for Auto Validation. Defaults to{" "}
                    <code className="rounded bg-muted px-1">managed</code> (AWS
                    picks).
                  </span>
                </li>
              </ul>
            </CardContent>
          </Card>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">How It Works</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="list-disc space-y-2 pl-5 text-muted-foreground text-sm">
                <li>
                  <strong className="text-foreground">Interactive mode</strong>{" "}
                  — when no flags are passed, displays a menu with all 7
                  configuration groups. Select a group, adjust its setting, then
                  return to the menu. Select &quot;Done&quot; to apply all
                  changes.
                </li>
                <li>
                  <strong className="text-foreground">Flag mode</strong> — when
                  any flag is passed, applies only those settings immediately
                  without showing the menu.
                </li>
                <li>
                  <strong className="text-foreground">Primary domain</strong> —
                  changes are applied directly to the SES configuration set. A
                  note is shown afterward to run{" "}
                  <code className="rounded bg-muted px-1 py-0.5">
                    wraps email upgrade
                  </code>{" "}
                  to sync Pulumi state.
                </li>
                <li>
                  <strong className="text-foreground">
                    Additional domains
                  </strong>{" "}
                  — changes are applied to the domain&apos;s configuration set
                  and saved to local metadata.
                </li>
                <li>
                  <strong className="text-foreground">Email archive</strong> —
                  uses a shared{" "}
                  <code className="rounded bg-muted px-1 py-0.5">
                    wraps-email-archive
                  </code>{" "}
                  Mail Manager archive, created automatically on first use.
                </li>
                <li>
                  <strong className="text-foreground">VDM options</strong> —
                  only shown when your AWS account has Virtual Deliverability
                  Manager enabled.
                </li>
              </ul>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Examples</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div>
                <p className="mb-2 text-muted-foreground text-sm">
                  Interactive configuration wizard:
                </p>
                <CLICommand command="npx @wraps.dev/cli email domains config" />
              </div>
              <div className="mt-4">
                <p className="mb-2 text-muted-foreground text-sm">
                  Enable open and click tracking for a domain:
                </p>
                <CLICommand command="npx @wraps.dev/cli email domains config -d yourdomain.com --opens --clicks" />
              </div>
              <div className="mt-4">
                <p className="mb-2 text-muted-foreground text-sm">
                  Require TLS and disable reputation metrics:
                </p>
                <CLICommand command="npx @wraps.dev/cli email domains config -d yourdomain.com --tls-required --no-reputation-metrics" />
              </div>
              <div className="mt-4">
                <p className="mb-2 text-muted-foreground text-sm">
                  Enable archiving and suppress bounces:
                </p>
                <CLICommand command="npx @wraps.dev/cli email domains config -d yourdomain.com --archive --suppress-bounce" />
              </div>
              <div className="mt-4">
                <p className="mb-2 text-muted-foreground text-sm">
                  Set a custom tracking domain for open/click links:
                </p>
                <CLICommand command="npx @wraps.dev/cli email domains config -d news.yourdomain.com --tracking-domain track.news.yourdomain.com" />
              </div>
              <div className="mt-4">
                <p className="mb-2 text-muted-foreground text-sm">
                  Then serve those links over HTTPS. The tracking domain has to
                  exist first, and the certificate takes 5 to 30 minutes to
                  validate:
                </p>
                <CLICommand command="npx @wraps.dev/cli email domains config -d news.yourdomain.com --tracking-https" />
              </div>
              <div className="mt-4">
                <p className="mb-2 text-muted-foreground text-sm">
                  Give every managed domain its own tracking domain.{" "}
                  <code className="rounded bg-muted px-1">--domain</code> is
                  required in JSON mode, so this loops instead of running once:
                </p>
                <CLICommand
                  command={`npx @wraps.dev/cli email domains list --json \\
  | jq -r '.data.domains[]
      | select(.managed and (.isPrimary | not) and (.trackingDomain == null))
      | .domain' \\
  | while read -r d; do
      npx @wraps.dev/cli email domains config -d "$d" --tracking-domain "track.$d"
    done`}
                />
              </div>
            </CardContent>
          </Card>
        </div>
      </section>

      {/* wraps email inbound */}
      <section className="mb-12">
        <h2 className="mb-4 flex items-center gap-2 font-bold text-2xl">
          <Terminal className="h-6 w-6 text-primary" />
          wraps email inbound
        </h2>
        <p className="mb-4 text-muted-foreground">
          Deploy and manage inbound email receiving infrastructure. Receive
          emails at your domain, parse them automatically, and process with your
          application.
        </p>

        {/* inbound init */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email inbound init
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            Deploy inbound email receiving infrastructure to your AWS account.
            SES allows one active receipt rule set per region, and init
            activates <code>wraps-inbound-rules</code>. If another set is
            active, or the active set can&apos;t be read, init asks before
            deploying anything, because activating the Wraps set stops the other
            set&apos;s rules from applying. With <code>--yes</code> it refuses
            with <code>RECEIPT_RULE_SET_CONFLICT</code> unless you also pass{" "}
            <code>--replace-active-rule-set</code>. Without <code>--yes</code>,
            a run that can&apos;t prompt (<code>--json</code> or no terminal)
            stops earlier with <code>NON_INTERACTIVE_INPUT</code>, at the first
            input it would ask for (the domain, the subdomain, the webhook URL
            or the deploy confirmation). <code>--json</code> reports{" "}
            <code>deactivatedRuleSet</code> and{" "}
            <code>previousRuleSetUnreadable</code>.
          </p>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email inbound init [options]" />
            </CardContent>
          </Card>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Options</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-2 text-sm">
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    -d, --domain &lt;domain&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Parent domain to receive on (must be a domain Wraps tracks
                    for email), as for <code>inbound add</code>
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --subdomain &lt;name&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Subdomain label (default: inbound), so{" "}
                    <code>--domain example.com --subdomain support</code>{" "}
                    receives on support.example.com
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">--root</code>{" "}
                  <span className="text-muted-foreground">
                    Receive on the parent domain itself instead of a subdomain
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">--preview</code>{" "}
                  <span className="text-muted-foreground">
                    Show the planned infrastructure changes without deploying
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --replace-active-rule-set
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Deactivate another active SES receipt rule set when
                    activating wraps-inbound-rules. SES allows one active set
                    per region, so that set&apos;s rules stop applying to
                    incoming mail. Without it the command asks first (default
                    No), and with --yes it refuses. Pass it only after the AWS
                    account owner agrees.
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">-y, --yes</code>{" "}
                  <span className="text-muted-foreground">
                    Skip prompts and use defaults (the primary tracked domain,
                    subdomain inbound, the saved webhook URL if any). Not the
                    receipt rule set consent; see --replace-active-rule-set
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    -r, --region &lt;region&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    AWS region (must support SES inbound)
                  </span>
                </li>
              </ul>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">What It Deploys</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="list-disc space-y-2 pl-5 text-muted-foreground text-sm">
                <li>S3 bucket for storing incoming emails</li>
                <li>SES receipt rule set with active rule</li>
                <li>Lambda function to parse and process emails</li>
                <li>EventBridge rule for email.received events</li>
                <li>IAM roles and policies for cross-service access</li>
              </ul>
            </CardContent>
          </Card>
        </div>

        {/* inbound status */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email inbound status
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            Display the status of inbound email infrastructure, including MX
            records and receipt rules. Also shows the trigger mode (how the
            receipt rule starts the processor) and warns when the
            deployment&apos;s trigger pieces (receipt rule, permission, bucket
            policy, saved mode) disagree. Where a redeploy fixes a mismatch (the
            receipt rule does not match the saved mode, the SES invoke
            permission or the <code>mail/*</code> bucket policy is missing, or
            the deployment is still on the old trigger), it prints the repair
            command,{" "}
            <code>
              wraps email upgrade --action redeploy --region &lt;r&gt; --yes
            </code>{" "}
            (add <code>--preview</code> first to see the stack changes). A
            missing or disabled receipt rule, or an inactive rule set, is
            reported without that command because a redeploy does not fix it. If
            a different receipt rule set is active in the region, status warns
            that <code>inbound init</code> (and <code>inbound add</code>, when
            it has to recreate the missing rule) would deactivate it by
            activating the Wraps set; those commands ask first, and with{" "}
            <code>--yes</code> need <code>--replace-active-rule-set</code>.
            Wraps leaves the other set as it finds it. If no set is active it
            says so, and if the active set cannot be read it reports unknown
            rather than inactive. Status also shows the inbound dead-letter
            queue depth and, when it is above zero, the{" "}
            <code>inbound reprocess</code> command. <code>--json</code> always
            includes <code>triggerCheck.repairCommand</code>,{" "}
            <code>dlq.reprocessCommand</code> and{" "}
            <code>activeRuleSetReadable</code>.
          </p>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email inbound status" />
            </CardContent>
          </Card>
        </div>

        {/* inbound test */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email inbound test
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            Send a test email to verify your inbound configuration is working
            correctly.
          </p>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email inbound test [options]" />
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Options</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="text-muted-foreground text-sm">
                Sends a test email to your configured inbound receiving domain.
                Accepts{" "}
                <code className="rounded bg-muted px-1 py-0.5">
                  -r, --region
                </code>{" "}
                and <code className="rounded bg-muted px-1 py-0.5">--json</code>{" "}
                flags.
              </p>
            </CardContent>
          </Card>
        </div>

        {/* inbound verify */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email inbound verify
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            Check that DNS records for your inbound receiving domain(s) are
            correctly configured. Verifies MX records point to SES inbound SMTP
            and SPF records include amazonses.com. Also confirms the SES receipt
            rule set is active.
          </p>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email inbound verify [options]" />
            </CardContent>
          </Card>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Options</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-2 text-sm">
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    -r, --region &lt;region&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    AWS region to check
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">--json</code>{" "}
                  <span className="text-muted-foreground">
                    Output result as JSON
                  </span>
                </li>
              </ul>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">What It Checks</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="list-disc space-y-2 pl-5 text-muted-foreground text-sm">
                <li>
                  MX record points to{" "}
                  <code className="rounded bg-muted px-1 py-0.5">
                    inbound-smtp.&lt;region&gt;.amazonaws.com
                  </code>
                </li>
                <li>
                  SPF TXT record includes{" "}
                  <code className="rounded bg-muted px-1 py-0.5">
                    amazonses.com
                  </code>
                </li>
                <li>SES receipt rule set is active</li>
                <li>
                  Checks all configured inbound domains when multiple exist
                </li>
              </ul>
            </CardContent>
          </Card>
        </div>

        {/* inbound add */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email inbound add
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            Add an additional receiving domain to your inbound email
            infrastructure. Requires inbound to already be deployed via{" "}
            <code className="rounded bg-muted px-1 py-0.5">
              wraps email inbound init
            </code>
            . Updates the SES receipt rule and optionally auto-creates DNS
            records. If the deployment still uses the old trigger,{" "}
            <code className="rounded bg-muted px-1 py-0.5">inbound init</code>,{" "}
            <code className="rounded bg-muted px-1 py-0.5">inbound add</code>{" "}
            and{" "}
            <code className="rounded bg-muted px-1 py-0.5">email upgrade</code>{" "}
            all move it to the new one. Deploy with CLI v3.21.0 or later
            everywhere. An older CLI that deploys the stack afterwards removes
            the <code>wraps-inbound-ses-invoke</code> permission and narrows the
            bucket policy to <code>raw/*</code>, while the receipt rule still
            sends new mail to <code>mail/</code>. New inbound mail then stops
            being processed, and may not be stored.{" "}
            <code className="rounded bg-muted px-1 py-0.5">
              wraps email inbound status
            </code>{" "}
            flags the mismatch, and{" "}
            <code className="rounded bg-muted px-1 py-0.5">
              wraps email upgrade --action redeploy
            </code>{" "}
            with the new CLI repairs it.
          </p>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email inbound add [options]" />
            </CardContent>
          </Card>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Options</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-2 text-sm">
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    -d, --domain &lt;domain&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Parent domain for the new inbound subdomain
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --subdomain &lt;name&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Subdomain prefix (e.g., inbound, support)
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">--root</code>{" "}
                  <span className="text-muted-foreground">
                    Use root domain instead of a subdomain
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    -r, --region &lt;region&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    AWS region (must support SES inbound)
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">--preview</code>{" "}
                  <span className="text-muted-foreground">
                    Show what would change, including a trigger switch, without
                    applying anything
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --replace-active-rule-set
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Deactivate another active SES receipt rule set when
                    activating wraps-inbound-rules. SES allows one active set
                    per region, so that set&apos;s rules stop applying to
                    incoming mail. Without it the command asks first (default
                    No). With --yes it refuses, and so does a --json or
                    no-terminal run once add&apos;s other inputs (--domain,
                    --subdomain or --root) are given. Only needed when the
                    receipt rule is missing and add recreates it. Pass it only
                    after the AWS account owner agrees.
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">-y, --yes</code>{" "}
                  <span className="text-muted-foreground">
                    Skip confirmation prompts (not the receipt rule set consent;
                    see --replace-active-rule-set)
                  </span>
                </li>
              </ul>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Examples</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div>
                <p className="mb-2 text-muted-foreground text-sm">
                  Add a support subdomain interactively:
                </p>
                <CLICommand command="npx @wraps.dev/cli email inbound add" />
              </div>
              <div className="mt-4">
                <p className="mb-2 text-muted-foreground text-sm">
                  Add a specific subdomain non-interactively:
                </p>
                <CLICommand command="npx @wraps.dev/cli email inbound add --domain yourdomain.com --subdomain support --yes" />
              </div>
            </CardContent>
          </Card>
        </div>

        {/* inbound remove */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email inbound remove
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            Remove an inbound receiving domain from SES receipt rules and
            metadata. Cannot remove the last domain — use{" "}
            <code className="rounded bg-muted px-1 py-0.5">
              wraps email inbound destroy
            </code>{" "}
            to remove all inbound infrastructure instead.
          </p>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email inbound remove [options]" />
            </CardContent>
          </Card>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Options</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-2 text-sm">
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    -d, --domain &lt;domain&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    The receiving domain to remove (e.g.,
                    support.yourdomain.com)
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    -r, --region &lt;region&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">AWS region</span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">-y, --yes</code>{" "}
                  <span className="text-muted-foreground">
                    Skip confirmation prompt
                  </span>
                </li>
              </ul>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Important Notes</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="list-disc space-y-2 pl-5 text-muted-foreground text-sm">
                <li>
                  You must have at least two inbound domains to use this command
                </li>
                <li>
                  After removal, manually delete the MX and SPF DNS records for
                  the removed domain
                </li>
              </ul>
            </CardContent>
          </Card>
        </div>

        {/* inbound list */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email inbound list
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            List one page of parsed inbound emails from each connected AWS
            account&apos;s SES inbound bucket. Wraps stores nothing; the emails
            are read live from your account. Results come in S3 key order, not
            received time, so the newest email is not necessarily first.
          </p>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email inbound list [options]" />
            </CardContent>
          </Card>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Options</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-2 text-sm">
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --account &lt;id&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Read one account only. Use the id that{" "}
                    <code>wraps email health</code> lists, not the 12-digit AWS
                    account number
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --limit &lt;n&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Page size, 1-100 (default 20)
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --cursor &lt;c&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    The nextCursor from the previous page, passed unchanged
                  </span>
                </li>
              </ul>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Important Notes</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="list-disc space-y-2 pl-5 text-muted-foreground text-sm">
                <li>
                  A page can be empty, or hold fewer than --limit entries, while
                  nextCursor is still set. Keep following nextCursor until it is
                  null
                </li>
                <li>
                  The response also lists deniedAccountIds and
                  unreachableAccountIds. When either is not empty, the listing
                  is incomplete
                </li>
                <li>
                  Attachments appear as metadata only (hasAttachments and
                  attachmentCount); their contents cannot be downloaded
                </li>
              </ul>
            </CardContent>
          </Card>
        </div>

        {/* inbound get */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email inbound get
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            Show one inbound email: headers, text body, HTML body and attachment
            metadata. Pass the emailId from{" "}
            <code>wraps email inbound list</code>. When the email has{" "}
            <code>envelopeRecipients</code> (the addresses SES delivered to, Bcc
            included, limited to addresses this deployment receives for), a
            &quot;Delivered to&quot; line lists them when the list holds an
            address To and Cc do not show; <code>--json</code> returns the field
            whenever it is present.
          </p>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email inbound get <emailId> [options]" />
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Options</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-2 text-sm">
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --account &lt;id&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Read only this account. Without it, every account is tried
                    in order and the first match is returned
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">--json</code>{" "}
                  <span className="text-muted-foreground">
                    Print the JSON envelope. Use it to read the html field
                  </span>
                </li>
              </ul>
            </CardContent>
          </Card>
        </div>

        {/* inbound reprocess */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email inbound reprocess
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            Replay inbound emails that failed every Lambda retry and landed in
            the dead-letter queue (<code>wraps-inbound-events-dlq</code>, kept
            14 days). Each message is handed back to the processor and deleted
            from the queue once Lambda accepts the hand-off. Accepting is not
            processing: a replay that fails again returns to the queue later as
            a new message. A message Lambda does not accept stays queued. If
            Lambda accepts a message but the delete fails, the run reports it as
            replayed but not deleted (<code>replayed-not-deleted</code> in{" "}
            <code>--json</code>) and the message stays in the queue. The
            processor already has it, but the next run takes it from the queue
            and replays it again, so the email is delivered twice. Delete it
            from the SQS console (<code>wraps-inbound-events-dlq</code>, Send
            and receive messages, poll, find the id) before running reprocess
            again, or leave it to expire: any run before the 14 days are up
            replays it. The run lists the ids at its end; if it stopped early,
            they are in the <code>--json</code> error <code>data</code>. The run
            stops at the first denied <code>lambda:InvokeFunction</code> or{" "}
            <code>sqs:DeleteMessage</code>, or if the processor is missing;
            messages not handed off stay queued.
          </p>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email inbound reprocess [options]" />
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Options</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-2 text-sm">
                <li>
                  <code className="rounded bg-muted px-2 py-1">--dry-run</code>{" "}
                  <span className="text-muted-foreground">
                    List what would be replayed (time, key, envelope recipient
                    count); changes nothing
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --max &lt;n&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Most messages to handle in one run (default 100)
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">-y, --yes</code>{" "}
                  <span className="text-muted-foreground">
                    Skip the confirmation prompt. Required in non-interactive
                    shells and with --json, not with --dry-run
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">--json</code>{" "}
                  <span className="text-muted-foreground">
                    Machine-readable output with the counts found, replayed,
                    replayedNotDeleted and failed, and one entry per message
                    (outcome, sentTime, keys). A stopped run is an error whose
                    data lists handedOff and handedOffNotDeleted message ids
                  </span>
                </li>
              </ul>
            </CardContent>
          </Card>
        </div>

        {/* inbound destroy */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email inbound destroy
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            Remove inbound email infrastructure. Stored emails in S3 will remain
            unless you delete the bucket manually.
          </p>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email inbound destroy [options]" />
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Options</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-2 text-sm">
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    -f, --force
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Skip confirmation prompt
                  </span>
                </li>
              </ul>
            </CardContent>
          </Card>
        </div>
      </section>

      {/* wraps email connect */}
      <section className="mb-12">
        <h2 className="mb-4 flex items-center gap-2 font-bold text-2xl">
          <Terminal className="h-6 w-6 text-primary" />
          wraps email connect
        </h2>
        <p className="mb-4 text-muted-foreground">
          Connect to existing AWS SES resources and add Wraps features
          non-destructively. Never modifies your existing SES setup.
        </p>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Usage</CardTitle>
          </CardHeader>
          <CardContent>
            <CLICommand command="npx @wraps.dev/cli email connect [options]" />
          </CardContent>
        </Card>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Options</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              <div>
                <code className="rounded bg-muted px-2 py-1">
                  --region &lt;region&gt;
                </code>
                <p className="mt-2 text-muted-foreground text-sm">
                  AWS region to scan for existing resources
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">--preview</code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Preview infrastructure changes without deploying
                </p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">What It Does</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="list-disc space-y-2 pl-5 text-muted-foreground text-sm">
              <li>Scans existing SES domains and configuration sets</li>
              <li>Prompts for which features to add</li>
              <li>
                Creates new resources with{" "}
                <code className="rounded bg-muted px-1 py-0.5">wraps-</code>{" "}
                prefix
              </li>
              <li>Never modifies or deletes existing resources</li>
              <li>Configures event tracking and analytics</li>
            </ul>
          </CardContent>
        </Card>
      </section>

      {/* wraps email upgrade */}
      <section className="mb-12">
        <h2 className="mb-4 flex items-center gap-2 font-bold text-2xl">
          <Terminal className="h-6 w-6 text-primary" />
          wraps email upgrade
        </h2>
        <p className="mb-4 text-muted-foreground">
          Add additional features to your existing Wraps deployment. Upgrade
          from Starter to Production, or add individual features incrementally.
          If inbound email is enabled and still uses the old trigger, it also
          moves inbound to the new one (see{" "}
          <code className="rounded bg-muted px-1 py-0.5">
            wraps email inbound add
          </code>
          ).
        </p>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Usage</CardTitle>
          </CardHeader>
          <CardContent>
            <CLICommand command="npx @wraps.dev/cli email upgrade [options]" />
          </CardContent>
        </Card>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">What It Does</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="list-disc space-y-2 pl-5 text-muted-foreground text-sm">
              <li>Shows currently enabled features</li>
              <li>Prompts for additional features to enable</li>
              <li>Deploys new resources incrementally</li>
              <li>Updates IAM policies with new permissions</li>
              <li>Shows updated cost estimates</li>
            </ul>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Example Upgrades</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="list-disc space-y-2 pl-5 text-muted-foreground text-sm">
              <li>
                Starter → Production: Adds fast event processing and 90-day
                history
              </li>
              <li>
                Production → Enterprise: Adds 1-year history retention and
                stricter alert thresholds
              </li>
              <li>
                Add individual features: Enable specific event types or extend
                storage
              </li>
              <li>
                <code>--action managed-dedicated-ips</code>: Toggle an SES
                managed dedicated IP pool and show the cost for your SES plan
              </li>
              <li>
                <code>--action redeploy</code>: Redeploy the saved
                configuration. Re-applies it with the current CLI version (a
                newer stack program can add or change Wraps resources, and the
                deploy reverts out-of-band drift in them) and moves a deployment
                still on the old inbound trigger to the new one. The CLI&apos;s
                own DNS steps (CAA, DKIM, ACM validation records) are skipped,
                and it never activates a receipt rule set. Works with{" "}
                <code>--yes</code>; <code>--preview</code> shows the stack
                changes first and notes a pending trigger switch. With{" "}
                <code>--json</code> it reports <code>trigger</code> when inbound
                is enabled. Use it to finish a failed switch, or to repair a
                deployment an older CLI redeployed.
              </li>
            </ul>
          </CardContent>
        </Card>
      </section>

      {/* wraps email sync */}
      <section className="mb-12">
        <h2 className="mb-4 flex items-center gap-2 font-bold text-2xl">
          <Terminal className="h-6 w-6 text-primary" />
          wraps email sync
        </h2>
        <p className="mb-4 text-muted-foreground">
          Synchronize local state with deployed infrastructure. Useful after CLI
          updates or manual AWS console changes.
        </p>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Usage</CardTitle>
          </CardHeader>
          <CardContent>
            <CLICommand command="npx @wraps.dev/cli email sync [options]" />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">What It Does</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="list-disc space-y-2 pl-5 text-muted-foreground text-sm">
              <li>
                Detects differences between local config and deployed
                infrastructure
              </li>
              <li>
                Applies CLI updates (bug fixes, new features) to resources
              </li>
              <li>Updates Lambda functions and IAM policies</li>
              <li>Does not change your configuration preset or features</li>
            </ul>
          </CardContent>
        </Card>
      </section>

      {/* wraps email restore */}
      <section className="mb-12">
        <h2 className="mb-4 flex items-center gap-2 font-bold text-2xl">
          <Terminal className="h-6 w-6 text-primary" />
          wraps email restore
        </h2>
        <p className="mb-4 text-muted-foreground">
          Restore Wraps deployment from existing metadata. Useful if you've lost
          local configuration but infrastructure still exists in AWS.
        </p>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Usage</CardTitle>
          </CardHeader>
          <CardContent>
            <CLICommand command="npx @wraps.dev/cli email restore [options]" />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">What It Does</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="list-disc space-y-2 pl-5 text-muted-foreground text-sm">
              <li>Scans AWS for existing Wraps resources</li>
              <li>Reconstructs deployment metadata</li>
              <li>Re-imports Pulumi stack state</li>
              <li>Restores local configuration</li>
            </ul>
          </CardContent>
        </Card>
      </section>

      {/* wraps email destroy */}
      <section className="mb-12">
        <h2 className="mb-4 flex items-center gap-2 font-bold text-2xl">
          <Terminal className="h-6 w-6 text-primary" />
          wraps email destroy
        </h2>
        <p className="mb-4 text-muted-foreground">
          Remove email infrastructure. Use this to remove only the email service
          while keeping other services intact.
        </p>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Usage</CardTitle>
          </CardHeader>
          <CardContent>
            <CLICommand command="npx @wraps.dev/cli email destroy [options]" />
          </CardContent>
        </Card>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Options</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              <div>
                <code className="rounded bg-muted px-2 py-1">-f, --force</code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Skip confirmation prompt (use with caution)
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">--preview</code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Preview what would be destroyed without making changes
                </p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">What It Removes</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="list-disc space-y-2 pl-5 text-muted-foreground text-sm">
              <li>Email-specific IAM roles and policies</li>
              <li>DynamoDB tables (email history will be lost)</li>
              <li>Lambda functions for event processing</li>
              <li>EventBridge rules and SQS queues</li>
              <li>Route53 DNS records (DKIM, DMARC, MAIL FROM) if confirmed</li>
              <li>Local metadata for email service</li>
            </ul>
          </CardContent>
        </Card>
      </section>

      {/* wraps email doctor */}
      <section className="mb-12">
        <h2 className="mb-4 flex items-center gap-2 font-bold text-2xl">
          <Terminal className="h-6 w-6 text-primary" />
          wraps email doctor
        </h2>
        <p className="mb-4 text-muted-foreground">
          Diagnose email infrastructure health by scanning your AWS account for
          all <code className="rounded bg-muted px-1 py-0.5">wraps-*</code>{" "}
          resources and checking whether they are managed by a Pulumi stack or
          orphaned.
        </p>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Usage</CardTitle>
          </CardHeader>
          <CardContent>
            <CLICommand command="npx @wraps.dev/cli email doctor [options]" />
          </CardContent>
        </Card>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Options</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              <div>
                <code className="rounded bg-muted px-2 py-1">
                  -r, --region &lt;region&gt;
                </code>
                <p className="mt-2 text-muted-foreground text-sm">
                  AWS region to scan (auto-detected from metadata when omitted)
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">--cleanup</code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Delete{" "}
                  <code className="rounded bg-muted px-1 py-0.5">wraps-*</code>{" "}
                  resources that Wraps has proved are orphaned — no Pulumi
                  stack, no CloudFormation stack, and not recorded in connection
                  metadata. Lists every resource it will delete (and every one
                  it is keeping because it is managed) and asks for confirmation
                  before deleting anything. Refuses to delete anything when a
                  Pulumi stack exists (suggests{" "}
                  <code className="rounded bg-muted px-1 py-0.5">
                    wraps email destroy
                  </code>{" "}
                  or{" "}
                  <code className="rounded bg-muted px-1 py-0.5">
                    wraps email upgrade
                  </code>{" "}
                  instead), when Pulumi state could not be read, or when
                  CloudFormation ownership could not be checked.
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">--json</code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Output result as JSON
                </p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">What It Scans</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="list-disc space-y-2 pl-5 text-muted-foreground text-sm">
              <li>SES configuration sets</li>
              <li>SNS topics</li>
              <li>DynamoDB tables</li>
              <li>Lambda functions</li>
              <li>IAM roles</li>
            </ul>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">Examples</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div>
              <p className="mb-2 text-muted-foreground text-sm">
                Scan for issues:
              </p>
              <CLICommand command="npx @wraps.dev/cli email doctor" />
            </div>
            <div className="mt-4">
              <p className="mb-2 text-muted-foreground text-sm">
                Scan and clean up orphaned resources:
              </p>
              <CLICommand command="npx @wraps.dev/cli email doctor --cleanup" />
            </div>
          </CardContent>
        </Card>
      </section>

      {/* wraps email test */}
      <section className="mb-12">
        <h2 className="mb-4 flex items-center gap-2 font-bold text-2xl">
          <Terminal className="h-6 w-6 text-primary" />
          wraps email test
        </h2>
        <p className="mb-4 text-muted-foreground">
          Send a test email using the AWS SES mailbox simulator. Verify your
          email infrastructure is working without affecting your sender
          reputation.
        </p>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Usage</CardTitle>
          </CardHeader>
          <CardContent>
            <CLICommand command="npx @wraps.dev/cli email test [options]" />
          </CardContent>
        </Card>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Options</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              <div>
                <code className="rounded bg-muted px-2 py-1">
                  --to &lt;email&gt;
                </code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Recipient email address (defaults to SES simulator address)
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">
                  --scenario &lt;type&gt;
                </code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Simulator scenario: success, bounce, complaint, ooto, or
                  suppression_list
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">--json</code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Output result as JSON
                </p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">What It Does</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="list-disc space-y-2 pl-5 text-muted-foreground text-sm">
              <li>Sends a test email via the AWS SES mailbox simulator</li>
              <li>Shows the delivery result and message ID</li>
              <li>
                Supports different scenarios to test bounce and complaint
                handling
              </li>
            </ul>
          </CardContent>
        </Card>
      </section>

      {/* wraps email check */}
      <section className="mb-12">
        <h2 className="mb-4 flex items-center gap-2 font-bold text-2xl">
          <Terminal className="h-6 w-6 text-primary" />
          wraps email check
        </h2>
        <p className="mb-4 text-muted-foreground">
          Run a comprehensive deliverability audit on your domain. Checks all
          critical email authentication records and provides an overall
          deliverability score.
        </p>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Usage</CardTitle>
          </CardHeader>
          <CardContent>
            <CLICommand command="npx @wraps.dev/cli email check [options]" />
          </CardContent>
        </Card>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Options</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              <div>
                <code className="rounded bg-muted px-2 py-1">
                  --domain &lt;domain&gt;
                </code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Domain to audit
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">-q, --quick</code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Quick mode: check fewer DKIM selectors and a smaller blacklist
                  set (the domain against 5 lists, each IPv4 mail server against
                  10)
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">--verbose</code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Show all checks including passing ones (e.g., full SPF lookup
                  tree)
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">
                  --dkim-selector &lt;selector&gt;
                </code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Check a specific DKIM selector instead of scanning common
                  ones. If omitted and a Wraps deployment exists, SES DKIM
                  tokens are used automatically.
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">
                  --skip-blacklists
                </code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Skip all blacklist checks entirely
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">--skip-tls</code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Skip MX server TLS (STARTTLS) checks
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">
                  --timeout &lt;ms&gt;
                </code>
                <p className="mt-2 text-muted-foreground text-sm">
                  DNS timeout in milliseconds
                </p>
              </div>
              <div>
                <code className="rounded bg-muted px-2 py-1">--json</code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Output result as JSON
                </p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">What It Checks</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="list-disc space-y-2 pl-5 text-muted-foreground text-sm">
              <li>DKIM records and signing configuration</li>
              <li>SPF alignment and record validity</li>
              <li>DMARC policy strength and configuration</li>
              <li>MX record TLS support</li>
              <li>
                Blacklists: the domain against 15 lists and each IPv4 mail
                server against 38. If some lookups do not answer, the report
                says so instead of calling the run clean
              </li>
              <li>Overall deliverability score with recommendations</li>
            </ul>
          </CardContent>
        </Card>
      </section>

      {/* wraps email templates */}
      <section className="mb-12">
        <h2 className="mb-4 flex items-center gap-2 font-bold text-2xl">
          <Terminal className="h-6 w-6 text-primary" />
          wraps email templates
        </h2>
        <p className="mb-4 text-muted-foreground">
          Manage email templates as code. Initialize a templates directory,
          preview with hot-reload, and push compiled templates to SES and the
          Wraps dashboard.
        </p>

        {/* templates init */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email templates init
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            Initialize a templates-as-code directory with an example template,
            configuration file, and brand file.
          </p>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email templates init" />
            </CardContent>
          </Card>
        </div>

        {/* templates preview */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email templates preview
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            Start a local preview server with hot-reload for developing email
            templates. Defaults to port 3333.
          </p>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email templates preview" />
            </CardContent>
          </Card>
        </div>

        {/* templates push */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email templates push
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            Compile and push templates to AWS SES and the Wraps dashboard.
          </p>
          <Card className="mb-4">
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email templates push [options]" />
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Options</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-2 text-sm">
                <li>
                  <code className="rounded bg-muted px-2 py-1">
                    --template &lt;name&gt;
                  </code>{" "}
                  <span className="text-muted-foreground">
                    Push a specific template by name
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">--force</code>{" "}
                  <span className="text-muted-foreground">
                    Overwrite existing templates without confirmation
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">--dry-run</code>{" "}
                  <span className="text-muted-foreground">
                    Preview what would be pushed without making changes
                  </span>
                </li>
                <li>
                  <code className="rounded bg-muted px-2 py-1">--json</code>{" "}
                  <span className="text-muted-foreground">
                    Output result as JSON
                  </span>
                </li>
              </ul>
            </CardContent>
          </Card>
        </div>
      </section>

      {/* wraps email workflows */}
      <section className="mb-12">
        <h2 className="mb-4 flex items-center gap-2 font-bold text-2xl">
          <Terminal className="h-6 w-6 text-primary" />
          wraps email workflows
        </h2>
        <p className="mb-4 text-muted-foreground">
          Validate and push email workflow definitions to the Wraps Platform.
        </p>

        {/* workflows validate */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email workflows validate
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            Validate workflow definitions against the Wraps workflow schema.
            Catches errors before pushing to production.
          </p>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email workflows validate" />
            </CardContent>
          </Card>
        </div>

        {/* workflows push */}
        <div className="mb-8 ml-4">
          <h3 className="mb-3 font-semibold text-xl">
            wraps email workflows push
          </h3>
          <p className="mb-4 text-muted-foreground text-sm">
            Push workflow definitions to the Wraps Platform.
          </p>
          <Card>
            <CardHeader>
              <CardTitle className="text-lg">Usage</CardTitle>
            </CardHeader>
            <CardContent>
              <CLICommand command="npx @wraps.dev/cli email workflows push" />
            </CardContent>
          </Card>
        </div>
      </section>

      {/* wraps workflow init */}
      <section className="mb-12">
        <h2 className="mb-4 flex items-center gap-2 font-bold text-2xl">
          <Terminal className="h-6 w-6 text-primary" />
          wraps workflow init
        </h2>
        <p className="mb-4 text-muted-foreground">
          Scaffold a workflows-as-code project with example workflow files and a
          configuration file. Creates a{" "}
          <code className="rounded bg-muted px-1 py-0.5">wraps/workflows/</code>{" "}
          directory in your current project with ready-to-edit examples.
        </p>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Usage</CardTitle>
          </CardHeader>
          <CardContent>
            <CLICommand command="npx @wraps.dev/cli workflow init [options]" />
          </CardContent>
        </Card>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Options</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              <div>
                <code className="rounded bg-muted px-2 py-1">-y, --yes</code>
                <p className="mt-2 text-muted-foreground text-sm">
                  Overwrite existing example files without prompting
                </p>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">What It Creates</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="list-disc space-y-2 pl-5 text-muted-foreground text-sm">
              <li>
                <code className="rounded bg-muted px-1 py-0.5">
                  wraps/wraps.config.ts
                </code>{" "}
                — Project configuration (org, from address, region)
              </li>
              <li>
                <code className="rounded bg-muted px-1 py-0.5">
                  wraps/workflows/cart-recovery.ts
                </code>{" "}
                — Cross-channel cascade example (email then SMS)
              </li>
              <li>
                <code className="rounded bg-muted px-1 py-0.5">
                  wraps/workflows/welcome-sequence.ts
                </code>{" "}
                — Welcome series with conditional branching
              </li>
            </ul>
          </CardContent>
        </Card>
      </section>

      {/* wraps email config */}
      <section className="mb-12">
        <h2 className="mb-4 flex items-center gap-2 font-bold text-2xl">
          <Terminal className="h-6 w-6 text-primary" />
          wraps email config
        </h2>
        <p className="mb-4 text-muted-foreground">
          Apply CLI configuration updates to deployed infrastructure. Syncs
          local configuration changes with your deployed AWS resources.
        </p>

        <Card className="mb-4">
          <CardHeader>
            <CardTitle className="text-lg">Usage</CardTitle>
          </CardHeader>
          <CardContent>
            <CLICommand command="npx @wraps.dev/cli email config" />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-lg">What It Does</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="list-disc space-y-2 pl-5 text-muted-foreground text-sm">
              <li>
                Reads local configuration and compares with deployed
                infrastructure
              </li>
              <li>
                Applies any pending configuration changes to AWS resources
              </li>
              <li>
                Updates IAM policies, Lambda functions, and EventBridge rules as
                needed
              </li>
            </ul>
          </CardContent>
        </Card>
      </section>

      {/* Templates, metrics, health and approvals */}
      <section className="mb-12">
        <h2 className="mb-4 font-bold text-2xl">
          Templates, Metrics, Health and Approvals
        </h2>
        <p className="mb-6 text-muted-foreground">
          Read and manage email data in your organization over the Wraps API.
          These commands take --token and --json. Every error sets exit code 1.
          Commands that publish a template, send a queued email or approve a
          send need --yes.
        </p>
        <div className="space-y-4">
          {EMAIL_DATA_COMMANDS.map((doc) => (
            <Card key={doc.command}>
              <CardHeader>
                <CardTitle className="font-mono text-base">
                  {`wraps ${doc.command}`}
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                <p className="text-muted-foreground">{doc.summary}</p>
                {doc.flags ? (
                  <p>
                    <span className="font-medium">Flags:</span>{" "}
                    <span className="text-muted-foreground">{doc.flags}</span>
                  </p>
                ) : null}
                {doc.data ? (
                  <p>
                    <span className="font-medium">JSON data:</span>{" "}
                    <span className="text-muted-foreground">{doc.data}</span>
                  </p>
                ) : null}
                {doc.notes ? (
                  <p>
                    <span className="font-medium">Notes:</span>{" "}
                    <span className="text-muted-foreground">{doc.notes}</span>
                  </p>
                ) : null}
              </CardContent>
            </Card>
          ))}
          <Card>
            <CardHeader>
              <CardTitle className="font-mono text-base">
                wraps email logs
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-2 text-sm">
              <p className="text-muted-foreground">
                wraps email logs list lists recent email sends. wraps email logs
                get shows the details for one message. Flags for these commands
                are not covered on this page.
              </p>
            </CardContent>
          </Card>
        </div>
      </section>

      {/* Navigation */}
      <div className="flex justify-between">
        <Button render={<Link href="/docs/cli-reference" />} variant="outline">
          <ArrowLeft className="mr-2 h-4 w-4" />
          Back to CLI Reference
        </Button>
        <Button
          render={<Link href="/docs/cli-reference/cdn" />}
          variant="outline"
        >
          CDN Commands
          <ArrowRight className="ml-2 h-4 w-4" />
        </Button>
      </div>
    </DocsLayout>
  );
}
