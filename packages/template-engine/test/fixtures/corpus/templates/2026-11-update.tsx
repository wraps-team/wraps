import {
  Code,
  DarkCta,
  Figure,
  H1,
  H2,
  Kicker,
  P,
  Panel,
  Rule,
  SecondaryButton,
  Shell,
  Small,
  StatGrid,
  Terminal,
} from "./_components/site-kit";

// -- Metadata --

export const subject =
  "November — inbound mail, brand kits and drafts for your agent, and who an inbound email was really sent to";
export const emailType = "marketing" as const;
export const previewText =
  "An agent with an API key can now read inbound email, manage brand kits, save a broadcast as a draft and add suppressions, from the CLI, the API or MCP.";

// -- Test Data (for preview) --

export const testData = {
  unsubscribeUrl: "https://wraps.dev/unsubscribe",
  preferencesUrl: "https://app.wraps.dev/preferences",
};

// -- Template --

type Props = {
  unsubscribeUrl: string;
  preferencesUrl: string;
};

export default function NovemberUpdateEmail({
  unsubscribeUrl,
  preferencesUrl,
}: Props) {
  return (
    <Shell
      preferencesUrl={preferencesUrl}
      preview={previewText}
      unsubscribeUrl={unsubscribeUrl}
    >
      <Figure
        alt="A dark Wraps card for November 2026 reading: Inbound, drafts and brand kits. For your agent, from the CLI, the API and MCP."
        height={240}
        src="https://wraps.dev/email/2026-11-agents.png"
      />

      <H1>Your agent can read the inbox now.</H1>

      <P>
        Since the October update we shipped 6 CLI releases, v3.19.0 through
        v3.22.0, and 3 releases of <Code>@wraps.dev/mcp</Code>. Most of it
        widens what an agent with an API key can do. It can read inbound email,
        manage brand kits, stage a broadcast without sending it, and clean up
        templates and suppressions. Inbound mail also learned who it was
        actually delivered to, Bcc included.
      </P>

      <StatGrid
        stats={[
          { value: "6", label: "CLI releases since October" },
          { value: "v0.11.1", label: "where the MCP server landed" },
          { value: "v3.22.0", label: "where the CLI landed" },
        ]}
      />

      <Rule />

      <Kicker>Agents</Kicker>

      <H2>Inbound, brand kits, drafts and deletes.</H2>

      <P>
        <Code>wraps email inbound list</Code> and{" "}
        <Code>wraps email inbound get</Code> read your parsed inbound email.{" "}
        <Code>wraps brand-kits</Code> lists, creates, updates and deletes brand
        kits, and sets the default. <Code>wraps broadcasts draft</Code> saves a
        broadcast without sending it, so an agent can stage one and you send it
        after a look. The API routes are <Code>/v1/email/inbound</Code> and{" "}
        <Code>/v1/brand-kits</Code>.
      </P>

      <Terminal
        lines={[
          { kind: "command", text: "wraps email inbound list --json" },
          { kind: "command", text: "wraps brand-kits list --json" },
          {
            kind: "command",
            text: "wraps email suppressions add a@example.com --account <id> --reason bounce --dry-run",
          },
        ]}
      />

      <P>
        <Code>wraps email templates delete</Code> removes up to 100 templates
        and <Code>wraps email suppressions add</Code> suppresses up to 100
        addresses. Both need <Code>--yes</Code>, and <Code>--dry-run</Code>{" "}
        previews without it. A template that a draft, scheduled, queued or
        processing broadcast, or an enabled workflow, still uses is refused, and
        nothing is deleted. The error names what is in the way. The dashboard
        runs the same check now, so a draft can no longer lose its template.
      </P>

      <P>
        <Code>@wraps.dev/mcp</Code> v0.11 gives an MCP client tools across
        contacts, segments, topics, templates, broadcasts, events, workflows,
        suppressions, inbound email and brand kits, plus contact import and
        export and account health. The API-backed tools take a{" "}
        <Code>WRAPS_API_KEY</Code> or the session from{" "}
        <Code>wraps auth login</Code>. Write tools stay off until you set{" "}
        <Code>WRAPS_WRITE_ENABLED=true</Code>, and the ones that delete also
        need <Code>confirm: true</Code>.
      </P>

      <Panel label="Check your API keys">
        <P>
          A key now needs a scope to read, not only to write:{" "}
          <Code>topics:read</Code> for topics, <Code>workflows:read</Code> for
          workflows and their runs, and <Code>contacts:read</Code> for events,
          suppressions and contact export. Event tracking still accepts any key.
          Read-only and billing members can read but not change data, and
          marketing members can read but not change segments, workflows or
          topics. A refused request returns 403 and changes nothing.
        </P>
      </Panel>

      <SecondaryButton href="https://wraps.dev/docs/mcp-reference">
        MCP reference
      </SecondaryButton>

      <Rule />

      <Kicker>Inbound</Kicker>

      <H2>See who an inbound email was delivered to.</H2>

      <P>
        Mail that reaches you by Bcc never names your address in To or Cc.
        Inbound emails now carry the SMTP envelope recipients SES delivered to,
        as <Code>envelopeRecipients</Code>. You get it on the{" "}
        <Code>email.received</Code> event, in <Code>GET /v1/email/inbound</Code>
        , in the dashboard as &ldquo;Delivered to&rdquo;, and in{" "}
        <Code>wraps email inbound get</Code>. Route on that instead of guessing
        from the headers.
      </P>

      <P>
        Inbound mail that fails processing goes to a dead-letter queue.{" "}
        <Code>wraps email inbound status</Code> now shows its depth, and the new{" "}
        <Code>wraps email inbound reprocess</Code> replays it. Delivery is at
        least once, so deduplicate on <Code>emailId</Code>.
      </P>

      <Panel label="To turn it on">
        <P>
          Run <Code>wraps email upgrade</Code> on CLI v3.21.0 or later, then
          keep every CLI that deploys this account on v3.21.0 or later, CI
          included. An older CLI deploying after the upgrade stops new inbound
          mail from being processed. <Code>wraps email inbound status</Code>{" "}
          flags it and <Code>wraps email upgrade --action redeploy</Code>{" "}
          repairs it. New mail is stored under <Code>mail/</Code>, so if your
          code reads <Code>raw/</Code> by prefix, read <Code>rawS3Key</Code>{" "}
          instead. Mail received before the upgrade has no envelope field.
        </P>
      </Panel>

      <P>
        <Code>wraps email inbound init</Code> and <Code>inbound add</Code> now
        ask before they deactivate another active receipt rule set in the
        region, since SES allows only one. With <Code>--yes</Code> or{" "}
        <Code>--json</Code> they refuse unless you pass{" "}
        <Code>--replace-active-rule-set</Code>. Inbound also works in every
        region with an SES receiving endpoint now.
      </P>

      <SecondaryButton href="https://wraps.dev/docs/cli-reference/email">
        Email CLI reference
      </SecondaryButton>

      <Rule />

      <Kicker>Also shipped</Kicker>

      <P>
        <Code>wraps permissions --policy-dir ./wraps-policy</Code> writes the
        deployer policy as numbered files that each fit IAM&rsquo;s
        6,144-character limit for a managed policy. Create one managed policy
        per file, attach them all, then detach an older single{" "}
        <Code>WrapsDeploymentPolicy</Code>. Re-run it after you upgrade and
        paste each file over its policy, since the policy now covers
        event-tracking webhooks and <Code>wraps email reply init</Code>.
      </P>

      <P>
        Removing an address from the suppression list, from the API, the CLI or
        MCP, now puts a suppressed contact back to <Code>active</Code>, so your
        broadcasts include it again. The <Code>contact_updated</Code> event now
        fires on every email-status change and every dashboard edit, so a
        workflow can react to a bounce or a complaint. If one of those workflows
        sends email, set <Code>reentryDelaySeconds</Code> or branch on{" "}
        <Code>changeSource</Code>, so its own bounces don&rsquo;t start it
        again.
      </P>

      <P>
        Destroy and <Code>wraps email restore</Code> now refuse to fall back to
        local Pulumi state when your S3 state backend is unreachable, because a
        migrated account&rsquo;s local copy is stale. Commands that touch Pulumi
        state also refuse when the project name on your machine does not match
        the account&rsquo;s, or the account&rsquo;s stacks are split across two
        projects. On security, we upgraded better-auth and Next.js for their
        November security releases and tightened organization scoping on the
        dashboard&rsquo;s AWS account lookups.
      </P>

      <P>
        The dashboard sidebar marks the page you are on. And wraps.dev has a new
        design. Have a look.
      </P>

      <SecondaryButton href="https://wraps.dev/docs/guides/aws-setup/permissions">
        Deployer permissions guide
      </SecondaryButton>

      <DarkCta
        ctaHref="https://wraps.dev/changelog"
        ctaText="Read the changelog"
        description="Every entry since October, in the order it shipped."
        title="Everything, in full"
      />

      <Small>
        If your agent runs into a 403 it should not, reply with the command and
        the key&rsquo;s scopes and I will help you sort it out. &mdash; Jarod
      </Small>
    </Shell>
  );
}
