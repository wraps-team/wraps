import {
  Blocks,
  Bot,
  Building2,
  Cloud,
  Compass,
  Gauge,
  Gift,
  HardDrive,
  Inbox,
  Layers,
  LayoutDashboard,
  LayoutTemplate,
  Lock,
  type LucideIcon,
  MessageSquare,
  Package,
  Rocket,
  Search,
  Send,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Tags,
  Terminal,
  Users,
  Workflow,
  Wrench,
  Zap,
} from "lucide-react";
import type { ReactNode } from "react";

/** The surfaces a change can land on. One entry may touch several. */
export type ReleaseTag =
  | "cli"
  | "dashboard"
  | "api"
  | "sdk"
  | "iac"
  | "self-hosted"
  | "agents";

/** Display labels for the tags, used by the index and the entry pages. */
export const TAG_LABELS: Record<ReleaseTag, string> = {
  cli: "CLI",
  dashboard: "Dashboard",
  api: "API",
  sdk: "SDK",
  iac: "CDK & Pulumi",
  "self-hosted": "Self-hosted",
  agents: "Agents",
};

/**
 * The figure at the top of an entry, when the release has something worth
 * showing. Rendered in `wraps-private` and installed under `public/email/` by
 * its `scripts/sync-email.zsh`, so the same file backs the changelog entry and
 * the month's update email — one asset, one crop decision, two places.
 */
export type ReleaseMedia = {
  /** Path under public/, e.g. `/email/2026-09-tracking-domains.png`. */
  src: string;
  /** Describes what the figure shows. Not the release title again. */
  alt: string;
  /** Intrinsic size of the file — 2x the display size it was authored for. */
  width: number;
  height: number;
};

export type Release = {
  /**
   * Stable URL segment. Never change one after it ships — plan 339 turns these
   * into permalinks, and docs and support replies will cite them.
   */
  slug: string;
  /** The capability, sentence case, no version. This is the headline. */
  title: string;
  /**
   * ISO `YYYY-MM-DD`. Sorts the index and, from plan 339, becomes the entry
   * page's sitemap `lastmod`. Entries migrated from the old `"Month YYYY"`
   * strings carry the 1st of their month; new entries carry the real date.
   */
  date: string;
  /** Which surfaces this touched. At least one. */
  tags: ReleaseTag[];
  /**
   * One sentence: what a reader can now do. Optional only because the 63
   * migrated entries predate the field — see the ratchet in
   * `src/__tests__/changelog-entries.test.ts`. Required for new entries.
   */
  summary?: string;
  icon: LucideIcon;
  /** Package versions carrying the change. A footnote, not the headline. */
  versions?: string[];
  items: ReactNode[];
  media?: ReleaseMedia;
  /** Doc page for the capability, e.g. `/docs/tracking-domains`. */
  docs?: string;
  /**
   * Minor fixes that belong in the record but do not each earn an entry.
   * Rendered collapsed under the entry. Plain strings — no JSX, because the
   * feed in plan 340 needs them as text.
   */
  alsoFixed?: string[];
};

export const Code = ({ children }: { children: ReactNode }) => (
  <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-foreground text-xs">
    {children}
  </code>
);

export const releases: Release[] = [
  {
    slug: "reply-threading-secrets-survive-redeploys",
    title: "Reply threading secrets survive redeploys",
    date: "2026-12-31",
    tags: ["cli"],
    summary:
      "Update the CLI to v3.26.0 if you use reply threading: redeploys keep the signing secrets, and wraps-email-role can read them.",
    icon: MessageSquare,
    versions: ["CLI v3.26.0"],
    items: [
      <>
        Update the CLI to v3.26.0 or later everywhere it deploys, CI included,
        then run <Code>wraps email config</Code>, once per Region with{" "}
        <Code>--region</Code>. Older versions delete the reply signing secrets
        when they redeploy the email stack. If one is already gone, this creates
        a new one, and replies to addresses signed with the old one no longer
        verify
      </>,
      <>
        Send with a <Code>conversationId</Code> from{" "}
        <Code>wraps-email-role</Code>. It now has <Code>ssm:GetParameter</Code>{" "}
        on the reply secrets. Add the statement by hand to a role or user you
        manage yourself
      </>,
      <>
        Run <Code>wraps email reply init --domain &lt;domain&gt;</Code> again to
        finish a domain whose first setup stopped partway
      </>,
    ],
    docs: "/docs/guides/reply-threading",
    alsoFixed: [
      "email destroy, email restore, email domains remove and email doctor --cleanup stop before the first change when an SES tenant still uses the domain or configuration set.",
    ],
  },
  {
    slug: "responsive-and-dark-mode-classes-apply-conditionally",
    title: "Responsive and dark mode classes apply conditionally",
    date: "2026-12-31",
    tags: ["cli", "dashboard"],
    summary:
      "Compile templates again if they use sm:, max-sm: or dark: classes, so the classes apply only at their screen size or color mode.",
    icon: LayoutTemplate,
    versions: ["CLI v3.26.1"],
    items: [
      <>
        Compile affected templates again. With <Code>tailwindcss</Code> 4.3.3 or
        later, <Code>sm:</Code>, <Code>max-sm:</Code> and <Code>dark:</Code>{" "}
        classes applied at every screen size and in both color modes, and
        published templates keep that HTML. For a template written in the
        dashboard, edit the source, save, then publish: publishing alone sends
        the old HTML
      </>,
      <>
        For a template you push, run{" "}
        <Code>wraps email templates push &lt;slug&gt; --force</Code> with CLI
        v3.26.1, without <Code>--json</Code>. It overwrites dashboard edits, so
        run <Code>wraps email templates pull</Code> first, and copy a changed
        subject, preview text, email type or variable into the file by hand. If
        the push warns about <Code>@react-email/tailwind</Code>, do what the
        warning says and run it again
      </>,
      <>
        Move <Code>&lt;Head /&gt;</Code> inside <Code>&lt;Tailwind&gt;</Code> if
        a save or a push now fails with a message about it
      </>,
    ],
  },
  {
    slug: "imports-keep-topic-unsubscribes",
    title: "Imports keep topic unsubscribes",
    date: "2026-12-31",
    tags: ["api", "dashboard", "cli"],
    summary:
      "Import contacts into a topic or bulk subscribe them without resubscribing anyone who unsubscribed from it.",
    icon: Users,
    items: [
      "Import contacts with topics, or bulk subscribe them in the dashboard. Anyone who unsubscribed from a topic stays unsubscribed",
      <>
        Compare these topics with your own opt-out records before you send to
        them or import into them again. Through December 30, an import that
        updated existing contacts, or a bulk subscribe, could put people back on
        a topic they had left. Through December 31, replacing a contact&apos;s
        topics deleted the record for each topic you left out, so an import
        could add the person back
      </>,
      <>
        Replace a contact&apos;s topics with{" "}
        <Code>PUT /v1/contacts/:id/topics</Code>. A topic you leave out becomes{" "}
        <Code>unsubscribed</Code>, and the response lists it with that status
      </>,
      <>
        Filter <Code>GET /v1/topics/:id/subscribers</Code> by{" "}
        <Code>status</Code> if you count subscribers from <Code>total</Code>.
        Without the filter it includes contacts who unsubscribed
      </>,
    ],
    docs: "/docs/reference/api",
    alsoFixed: [
      "The Topics column of a contacts CSV export lists only subscribed topics.",
      "A phone number matches an existing contact however it is punctuated.",
    ],
  },
  {
    slug: "broadcast-content-and-send-logs-over-mcp",
    title: "Broadcast content and send logs over MCP",
    date: "2026-12-15",
    tags: ["api", "agents"],
    summary:
      "Let an agent read exactly what a broadcast will send, and search the send log, before it acts.",
    icon: Bot,
    versions: ["MCP v0.15.0"],
    items: [
      <>
        Read a broadcast&apos;s subject, sender, body or template, audience and
        schedule with <Code>get_broadcast_content</Code> or{" "}
        <Code>GET /v1/batch/:id/content</Code>, whatever its status
      </>,
      <>
        Search the send log with <Code>list_email_logs</Code> and{" "}
        <Code>get_email_log</Code>, and list AWS accounts, domains and account
        suppressions
      </>,
      <>
        Delete contacts, track events or trigger a workflow for up to 100
        contacts per call, with <Code>confirm: true</Code>
      </>,
    ],
    docs: "/docs/mcp-reference",
  },
  {
    slug: "api-keys-need-a-scope-for-every-route",
    title: "API keys need a scope for every route",
    date: "2026-12-07",
    tags: ["api", "cli", "agents"],
    summary:
      "Check your API keys: every route names a scope now, and tracking events needs events:write.",
    icon: Lock,
    versions: ["CLI v3.25.0"],
    items: [
      <>
        Add the missing scope to a key that returns 403: edit it in your
        organization settings. Tracking events needs <Code>events:write</Code>,
        inbound email <Code>inbound:read</Code>, and domains and account health{" "}
        <Code>connections:read</Code>
      </>,
      <>
        Give a key <Code>agents:read</Code> to list agents, or{" "}
        <Code>agents:write</Code> to create, change or kill one.{" "}
        <Code>connections:write</Code> connects and disconnects AWS accounts
      </>,
      <>
        Keep using full-access keys as they are. Read-only keys received the new
        read scopes, but not <Code>events:write</Code>: add it if one tracks
        events
      </>,
    ],
    docs: "/docs/cli-reference",
    alsoFixed: [
      "Publishing from the dashboard or the API updates an SES template only if Wraps created it, and returns an error if another template has the name. wraps email templates push doesn't check, and still overwrites an SES template with the same name.",
    ],
  },
  {
    slug: "verify-its-you-before-sensitive-changes",
    title: "Verify it's you before sensitive changes",
    date: "2026-12-05",
    tags: ["dashboard", "api", "cli"],
    summary:
      "Creating an API key, inviting a teammate and changing SSO, SCIM or your email address need a sign-in from the last 10 minutes.",
    icon: ShieldCheck,
    versions: ["CLI v3.24.0"],
    items: [
      "Confirm it's you in the dashboard when it asks, and the action continues",
      <>
        Run <Code>wraps auth login</Code> and retry when{" "}
        <Code>wraps api-keys create</Code> returns <Code>REAUTH_REQUIRED</Code>.
        Verifying in the dashboard doesn&apos;t refresh the CLI session
      </>,
      "Sign in again on your other devices, the CLI included, after you change your password",
    ],
    docs: "/docs/cli-reference",
  },
  {
    slug: "sends-skip-contacts-missing-a-required-variable",
    title: "Sends skip contacts missing a required variable",
    date: "2026-12-05",
    tags: ["api", "dashboard", "cli", "agents"],
    summary:
      "A broadcast or workflow skips a contact with no value for a required template variable instead of sending a blank.",
    icon: Send,
    versions: ["CLI v3.23.0", "MCP v0.13.0"],
    items: [
      <>
        Mark a variable required by declaring it non-optional in the
        template&apos;s <Code>Props</Code> type, then push the template, or save
        and publish it. Make it optional, wrap it in an <Code>{"{{#if}}"}</Code>{" "}
        on its own name or give it a fallback to keep sending without it
      </>,
      "Open the Skipped recipients tab on the broadcast page to see who was skipped and which variable was missing",
      <>
        List them with <Code>GET /v1/batch/:id/recipients?status=skipped</Code>{" "}
        or <Code>wraps broadcasts recipients &lt;id&gt; --status skipped</Code>
      </>,
      <>
        Compile a template again if it was last compiled before December 5: use{" "}
        <Code>wraps email templates push &lt;slug&gt; --force</Code> with CLI
        v3.26.1, which overwrites dashboard edits, or edit, save and publish it.
        Subject lines, the contact fields Wraps fills in (such as{" "}
        <Code>contactFirstName</Code>
        ), workflow steps with their own subject and CLI pushes whose HTML
        differs from the server&apos;s aren&apos;t checked
      </>,
    ],
    docs: "/docs/reference/api",
  },
  {
    slug: "hosted-mcp-endpoint",
    title: "Hosted MCP endpoint",
    date: "2026-12-02",
    tags: ["api", "agents", "sdk"],
    summary:
      "Connect an MCP client to https://api.wraps.dev/mcp with a Wraps API key to work with contacts, templates, broadcasts and workflows, with nothing to install.",
    icon: Bot,
    versions: ["MCP v0.12.0", "MCP v0.12.1"],
    media: {
      src: "/email/2026-12-hosted-mcp.png",
      alt: "A dark Wraps card reading: Wraps MCP, nothing to install. Point an MCP client at api.wraps.dev/mcp with a Wraps API key.",
      width: 1104,
      height: 480,
    },
    items: [
      <>
        Run{" "}
        <Code>
          claude mcp add --transport http wraps-hosted https://api.wraps.dev/mcp
          --header &quot;Authorization: Bearer $WRAPS_API_KEY&quot;
        </Code>{" "}
        to give Claude Code the Wraps API tools, or install the{" "}
        <Code>wraps-mcp-hosted</Code> plugin from the{" "}
        <Code>wraps-team/skills</Code> marketplace. Other clients take the same
        URL and an <Code>Authorization: Bearer wraps_...</Code> header
      </>,
      <>
        Use a Wraps API key. A session token from <Code>wraps auth login</Code>{" "}
        is refused. The tools cover contacts, segments, topics, templates,
        broadcasts, events, workflows, brand kits and inbound email, plus adding
        and removing suppressions, <Code>email_check</Code> and account health
      </>,
      <>
        For an agent that should only read, use a key with read scopes. The
        key&apos;s scopes and your plan decide what each call may do, and
        destructive tools such as <Code>delete_contact</Code> and{" "}
        <Code>send_broadcast</Code> still need <Code>confirm: true</Code>
      </>,
      <>
        Keep the local <Code>@wraps.dev/mcp</Code> server for{" "}
        <Code>send_email</Code> and the other tools that run with your AWS
        credentials. The hosted endpoint has none of them, and no{" "}
        <Code>estimate_cost</Code>. Upgrading the local server to v0.12.0 needs
        Node 22 or later
      </>,
    ],
    docs: "/docs/mcp-reference#hosted-mcp",
  },
  {
    slug: "destroy-and-restore-refuse-stale-local-state",
    title: "Destroy and restore refuse stale local state",
    date: "2026-11-13",
    tags: ["cli"],
    summary:
      "Destroy and email restore stop instead of working from stale local Pulumi state, and the CLI refuses to deploy or destroy when this machine's Pulumi project doesn't match the account's.",
    icon: HardDrive,
    versions: ["CLI v3.21.1", "CLI v3.22.0"],
    items: [
      <>
        Expect <Code>wraps email destroy</Code>, <Code>wraps sms destroy</Code>,{" "}
        <Code>wraps cdn destroy</Code> and <Code>wraps email restore</Code> to
        stop with <Code>STATE_BACKEND_UNREACHABLE</Code> when the S3 state
        bucket can&apos;t be reached. Fix access to{" "}
        <Code>wraps-state-&lt;account&gt;-&lt;region&gt;</Code> and run the same
        command again. Set <Code>WRAPS_LOCAL_ONLY=1</Code> only for an account
        that never used S3 state
      </>,
      <>
        Upgrade to CLI v3.21.1 if <Code>wraps email restore</Code> could not
        find your stack on an account that keeps its state in S3
      </>,
      <>
        Set <Code>name</Code> in this machine&apos;s Pulumi project file to the
        project the error names when you see{" "}
        <Code>PULUMI_PROJECT_MISMATCH</Code>. On{" "}
        <Code>STACK_PROJECT_CONFLICT</Code>, the account&apos;s state is split
        across projects: don&apos;t deploy or destroy it, save a copy of the
        stacks and contact support
      </>,
    ],
    docs: "/docs/reference/errors#pulumi-project-mismatch-or-split",
    alsoFixed: [
      "A stale main entry in ~/.wraps/pulumi/Pulumi.yaml is repaired automatically.",
    ],
  },
  {
    slug: "inbound-email-records-envelope-recipients",
    title: "Inbound email records who it was delivered to",
    date: "2026-11-11",
    tags: ["cli", "dashboard", "api"],
    summary:
      "Inbound emails carry the SMTP envelope recipients SES delivered to, Bcc included, so you can route mail that never names your address in To or Cc.",
    icon: Inbox,
    versions: ["CLI v3.21.0"],
    items: [
      <>
        Run <Code>wraps email upgrade</Code> to move inbound to the new trigger.
        New mail then carries <Code>envelopeRecipients</Code> on the{" "}
        <Code>email.received</Code> event, in the parsed JSON, in{" "}
        <Code>GET /v1/email/inbound</Code>, in the dashboard (&quot;Delivered
        to&quot;) and in <Code>wraps email inbound get</Code>. Mail received
        before the upgrade has no field, which means unknown
      </>,
      <>
        Deploy with CLI v3.21.0 or later everywhere, laptops and CI included. An
        older CLI deploying after the upgrade stops new inbound mail from being
        processed; <Code>wraps email inbound status</Code> flags it and{" "}
        <Code>wraps email upgrade --action redeploy</Code> repairs it. New mail
        is stored under <Code>mail/</Code>: if your code reads <Code>raw/</Code>{" "}
        by prefix, read <Code>rawS3Key</Code> instead
      </>,
      <>
        Expect <Code>inbound init</Code> and <Code>inbound add</Code> to ask
        before they deactivate another active receipt rule set in the region.
        With <Code>--yes</Code> or <Code>--json</Code> they refuse unless you
        pass <Code>--replace-active-rule-set</Code>
      </>,
      <>
        Replay failed inbound mail from the dead-letter queue with{" "}
        <Code>wraps email inbound reprocess</Code>; <Code>inbound status</Code>{" "}
        shows the queue depth. Deduplicate events on <Code>emailId</Code>:
        delivery is at least once
      </>,
    ],
    docs: "/docs/cli-reference/email",
    alsoFixed: [
      "inbound init no longer emits a junk email.received event for SES's setup-notification test object.",
      "Inbound email can be set up in every region with an SES email receiving endpoint.",
    ],
  },
  {
    slug: "permissions-policy-dir-writes-iam-policies-that-fit",
    title: "IAM policies that fit the managed-policy size limit",
    date: "2026-11-11",
    tags: ["cli"],
    summary:
      "wraps permissions --policy-dir writes the deployer policy as files that each fit an IAM managed policy, ready to paste.",
    icon: ShieldCheck,
    versions: ["CLI v3.21.0"],
    items: [
      <>
        Run <Code>wraps permissions --policy-dir ./wraps-policy</Code> to get{" "}
        <Code>wraps-deployer-1.json</Code>, <Code>-2.json</Code> and so on, each
        under IAM&apos;s 6,144-character limit. Create one managed policy per
        file and attach them all; detach an older single{" "}
        <Code>WrapsDeploymentPolicy</Code> once they are attached
      </>,
      <>
        Re-run it after upgrading and paste each file over its policy. The
        deployer policy now covers event-tracking webhooks (EventBridge
        connections and API destinations) and{" "}
        <Code>wraps email reply init</Code>
      </>,
      <>
        Use <Code>--json</Code> for agents: <Code>data.policies</Code> holds the
        split, and <Code>data.policy</Code> is the merged document, which only
        fits an inline role policy
      </>,
    ],
    docs: "/docs/guides/aws-setup/permissions",
  },
  {
    slug: "contact-updated-fires-on-email-status-changes",
    title: "contact_updated fires on email status changes",
    date: "2026-11-03",
    tags: ["api", "dashboard"],
    summary:
      "Workflows on the contact_updated trigger start when a contact bounces, complains, is suppressed, unsubscribes or comes off the suppression list, and when it is edited in the dashboard.",
    icon: Workflow,
    items: [
      <>
        Branch on <Code>changeSource</Code> in the event data to tell an edit
        from a delivery outcome: <Code>api</Code>, <Code>user</Code>,{" "}
        <Code>bounce</Code>, <Code>complaint</Code>,{" "}
        <Code>ses_suppression</Code> or <Code>unsubscribe</Code>. A status
        change lists <Code>emailStatus</Code> in <Code>updatedFields</Code>
      </>,
      <>
        Set <Code>reentryDelaySeconds</Code>, or add a condition on{" "}
        <Code>changeSource</Code>, on any workflow that sends email from this
        trigger, so a bounce or unsubscribe from its own email does not start it
        again
      </>,
      <>
        Expect imports (the dashboard CSV, <Code>POST /v1/contacts/import</Code>{" "}
        and <Code>wraps contacts import</Code>) not to fire it
      </>,
    ],
    docs: "/docs/guides/workflows",
  },
  {
    slug: "template-deletes-check-drafts-and-suppression-removal-restores-contacts",
    title:
      "Template deletes check drafts, and suppression removal restores contacts",
    date: "2026-11-03",
    tags: ["dashboard", "api", "cli", "agents"],
    summary:
      "A template delete is refused while a draft broadcast uses it, in the dashboard as well as the API, CLI and MCP, and removing a suppression puts the contact back in your broadcasts.",
    icon: LayoutTemplate,
    versions: ["MCP v0.11.1"],
    items: [
      <>
        Expect a template delete to be refused while a draft, scheduled, queued
        or processing broadcast, or an enabled workflow, uses the template. A
        draft used to let the delete through and lost its template. Point the
        draft at another template, cancel the live broadcast, or pause the
        workflow, then retry
      </>,
      <>
        Delete templates in bulk, from the row menu or from the editor, and the
        dashboard now applies the same check. The error names the broadcasts and
        workflows in the way, and nothing is deleted. The published SES copy
        stays when another template with the same SES name still uses it
      </>,
      <>
        Remove an address from the suppression list with{" "}
        <Code>DELETE /v1/suppressions/:email</Code>,{" "}
        <Code>wraps email suppressions remove</Code> or{" "}
        <Code>remove_suppression</Code>, and a contact in{" "}
        <Code>suppressed</Code> status goes back to <Code>active</Code>, so
        broadcasts include it again. The dashboard already did this
      </>,
      <>
        Update to <Code>@wraps.dev/mcp</Code> v0.11.1 so the{" "}
        <Code>delete_template</Code> and <Code>remove_suppression</Code> tool
        descriptions match, including the steps that unblock a delete
      </>,
    ],
    docs: "/docs/cli-reference",
  },
  {
    slug: "inbound-brand-kits-drafts-and-deletes-for-agents",
    versions: [
      "CLI v3.19.0",
      "CLI v3.20.0",
      "MCP v0.10.0",
      "MCP v0.11.0",
      "@wraps.dev/client v0.14.0",
      "@wraps.dev/client v0.15.0",
    ],
    date: "2026-11-02",
    icon: Bot,
    title: "Inbound email, brand kits, drafts and deletes for agents",
    tags: ["cli", "api", "agents", "sdk"],
    summary:
      "Read inbound email, manage brand kits, stage broadcast drafts, delete templates and add suppressions from the CLI, the API or an MCP client.",
    items: [
      <>
        Run <Code>wraps email inbound list</Code> and{" "}
        <Code>wraps email inbound get</Code> to read parsed inbound emails, and{" "}
        <Code>wraps brand-kits</Code> to list, create, update, delete and set
        the default brand kit. The API routes are <Code>/v1/email/inbound</Code>{" "}
        and <Code>/v1/brand-kits</Code>
      </>,
      <>
        Run <Code>wraps broadcasts draft</Code> to save a broadcast without
        sending it, <Code>wraps email templates delete &lt;id...&gt;</Code> to
        delete up to 100 templates, and{" "}
        <Code>wraps email suppressions add</Code> to add up to 100 addresses to
        an account&apos;s suppression list. The last two need <Code>--yes</Code>{" "}
        and take <Code>--dry-run</Code>. A template still used by a scheduled,
        queued or processing broadcast, or by an enabled workflow, is refused,
        and nothing is deleted
      </>,
      <>
        Connect an MCP client to <Code>@wraps.dev/mcp</Code> v0.10.0 for tools
        across contacts, segments, topics, templates, broadcasts, events,
        workflows, suppressions, inbound email and brand kits. v0.11.0 adds{" "}
        <Code>delete_template</Code>, <Code>add_suppression</Code>, contact
        import and export, account health and agent tools. Write tools stay off
        until you set <Code>WRAPS_WRITE_ENABLED=true</Code>
      </>,
      <>
        Check the role or key behind your API calls. Read-only and billing
        members can read but not change data, and marketing members can read but
        not change segments, workflows or topics.{" "}
        <Code>wraps platform connect</Code> and <Code>disconnect</Code> from a
        session need an owner or admin. An API key now needs a scope to read
        too: <Code>topics:read</Code> for topics, <Code>workflows:read</Code>{" "}
        for workflows and their runs, and <Code>contacts:read</Code> for events,
        suppressions and contact export. Event tracking still accepts any key. A
        refused request returns 403 and changes nothing
      </>,
    ],
    docs: "/docs/cli-reference",
  },
  {
    slug: "wcag-aaa-contrast-across-the-dashboard",
    date: "2026-10-30",
    icon: LayoutDashboard,
    title: "WCAG AAA contrast across the dashboard",
    tags: ["dashboard"],
    summary:
      "Read every page of the dashboard at WCAG 2.2 AAA contrast in light and dark themes, in the same type and layout as wraps.dev.",
    items: [
      "Read muted text, status badges, alerts and chart labels at 7:1 contrast or better in both themes, and follow a solid focus ring on every control when you move through a page with the keyboard",
      "Find the primary action on a page as an ink button. Orange marks accents such as active tabs and progress, and orange text uses a darker shade that stays readable on white",
      "Check your preference centre if you kept its built-in status colours: warning and success are darker and carry white labels, so subscribers see them at AAA contrast too",
      "Work in a layout that runs to the window edges, with rounded cards, square controls inside them, and the Inter, Space Grotesk and JetBrains Mono type wraps.dev uses",
    ],
    media: {
      src: "/email/2026-10-aaa-contrast.png",
      alt: "A dark Wraps card reading: Every screen at 7:1 contrast. Muted text, badges and focus rings meet WCAG 2.2 AAA in light and dark.",
      width: 1104,
      height: 480,
    },
  },
  {
    slug: "deliverability-tab-and-address-review",
    versions: ["CLI v3.18.0", "@wraps.dev/client v0.13.0"],
    date: "2026-10-29",
    icon: Gauge,
    title: "Deliverability tab and address review",
    tags: ["dashboard", "api", "cli", "sdk"],
    summary:
      "See whether your sending is healthy, what is driving bounces and complaints, and suppress the addresses behind them from the Emails page.",
    items: [
      "Open Emails and switch to the Deliverability tab for a verdict on your bounce and complaint rates, their trend against the SES review line, and the broadcasts, workflows, templates and from addresses driving them. Activity and Engagement are tabs on the same page, under one date range",
      "Review the addresses SES is not suppressing yet: ones that complained, hard bounced, or soft bounced on three or more days since their last delivery. Suppress one, or all of them after a confirmation, or add an address by hand",
      <>
        Contacts that soft bounce now show <Code>soft_bounced</Code> and stay
        sendable. A third soft bounce on separate days marks the contact{" "}
        <Code>bounced</Code>, and a delivery clears it. If you read{" "}
        <Code>emailStatus</Code> from the API or <Code>@wraps.dev/client</Code>{" "}
        v0.13.0, handle the new value
      </>,
      <>
        Run <Code>wraps platform update-role</Code> on CLI v3.18.0 so the
        dashboard can add addresses to the suppression list. Until you do,
        listing and removing suppressions still work
      </>,
    ],
    media: {
      src: "/email/2026-10-deliverability-tab.png",
      alt: "A dark Wraps card reading: See who is behind your bounces. The Deliverability tab rates your sending and lists the addresses to suppress.",
      width: 1104,
      height: 480,
    },
    docs: "/docs/guides/suppression-lists",
  },
  {
    slug: "cli-and-api-for-agents",
    versions: ["CLI v3.18.0"],
    date: "2026-10-29",
    icon: Bot,
    title: "CLI commands and API routes for agents",
    tags: ["cli", "api", "agents"],
    summary:
      "Read and change contacts, segments, topics, broadcasts, workflows, templates, suppressions, events and the audit log from the CLI or the API with an API key.",
    items: [
      <>
        Run <Code>wraps contacts</Code>, <Code>wraps segments</Code>,{" "}
        <Code>wraps topics</Code>, <Code>wraps broadcasts</Code>,{" "}
        <Code>wraps workflows</Code>, <Code>wraps events</Code> and{" "}
        <Code>wraps audit-logs</Code>, plus <Code>wraps email templates</Code>,{" "}
        <Code>wraps email suppressions</Code>, <Code>wraps email metrics</Code>,{" "}
        <Code>wraps email health</Code> and{" "}
        <Code>wraps email agent approvals</Code>, to work with your
        organization&apos;s data from a script or an agent
      </>,
      <>
        Pass <Code>--json</Code> to get one envelope per call with an error code
        and a suggestion, and page through lists with <Code>--limit</Code> and{" "}
        <Code>--cursor</Code>. Every error exits 1. Commands that send email,
        make a live change or delete data refuse to run without{" "}
        <Code>--yes</Code>, and deletes also take <Code>--dry-run</Code>
      </>,
      <>
        Call the new API routes directly: <Code>/v1/topics</Code>,{" "}
        <Code>/v1/suppressions</Code>, <Code>/v1/events</Code>, contact{" "}
        <Code>import</Code>, <Code>export</Code> and <Code>validate</Code> under{" "}
        <Code>/v1/contacts</Code>, workflow runs under{" "}
        <Code>/v1/workflows</Code>, and <Code>/v1/audit-logs</Code>. A route
        that changes data checks the same role permissions as the dashboard
      </>,
      <>
        Manage API keys with <Code>wraps api-keys</Code> from a session signed
        in with <Code>wraps auth login</Code>. An API key cannot list, create or
        revoke keys
      </>,
    ],
    docs: "/docs/cli-reference",
  },
  {
    slug: "scheduled-broadcast-editing",
    date: "2026-10-29",
    icon: Send,
    title: "Scheduled broadcast editing",
    tags: ["dashboard", "api"],
    summary:
      "Change a scheduled broadcast's content, sender, audience or send time up to a minute before it sends, instead of cancelling and rebuilding it.",
    items: [
      "Choose Edit on a scheduled email broadcast, on its page or in the broadcasts table menu, to change its content, from address, audience or send time. Owners and admins can edit until a minute before the send",
      <>
        Edit a scheduled email or SMS broadcast over the API with{" "}
        <Code>PATCH /v1/batch/:id</Code>, the same route that edits drafts.
        Within a minute of the send time, or once the broadcast is no longer
        scheduled, it returns 409
      </>,
      <>
        Each saved edit re-runs the checks a send runs and writes a{" "}
        <Code>broadcast.schedule_updated</Code> entry to the audit log
      </>,
    ],
    alsoFixed: [
      "Broadcast times on a broadcast's page now show in your own time zone, and Scheduled For names the zone. Before, they showed in UTC.",
      "Editing a broadcast in the dashboard no longer shifts its send time by your offset from UTC.",
    ],
  },
  {
    slug: "broadcasts-on-the-free-plan",
    date: "2026-10-27",
    icon: Gift,
    title: "Broadcasts on the Free plan",
    tags: ["dashboard", "api"],
    summary:
      "Send a broadcast to all of your contacts on Free. Topic and segment audiences and scheduled sends stay on Pro.",
    items: [
      <>
        Send a broadcast to every contact on Free, from the dashboard or with{" "}
        <Code>POST /v1/batch</Code>. Sending to a topic or a segment, and
        scheduling a broadcast, need Pro or higher, and a request that needs
        them returns 403 with the plan it needs
      </>,
      "Start a workflow when a contact enters or leaves a segment on Pro or higher. On Free, a workflow with one of these triggers cannot be saved, enabled, duplicated or pushed",
      "Every broadcast now carries a one-click unsubscribe header and unsubscribe links, even when its template is marked transactional",
    ],
    docs: "/#pricing",
  },
  {
    slug: "push-respects-dashboard-edits",
    versions: [
      "CLI v3.17.0",
      "CLI v3.17.1",
      "CLI v3.17.2",
      "CLI v3.17.3",
      "CLI v3.17.4",
    ],
    date: "2026-10-26",
    icon: Terminal,
    title: "Templates and workflows push that respects dashboard edits",
    tags: ["cli", "dashboard", "api"],
    summary:
      "Push templates and workflows from the CLI without overwriting what a teammate changed in the dashboard, and see a non-zero exit code when a push does not go through.",
    items: [
      <>
        Run <Code>wraps email templates push</Code> and it checks the dashboard
        first. A template edited there since your last push is skipped and
        listed, and the command exits 1. Add <Code>--force</Code> to overwrite
        it. A dashboard sync that failed is retried on the next push
      </>,
      <>
        <Code>wraps email workflows push</Code> keeps a paused workflow paused
        and leaves its AWS account alone. Both <Code>push</Code> and{" "}
        <Code>validate</Code> now exit non-zero on failure, so CI stops where it
        should
      </>,
      <>
        Pass an organization with <Code>--org</Code> or set it in{" "}
        <Code>wraps.config.ts</Code>, and push writes to that organization
        instead of the one active in the dashboard. Without either, the CLI asks
      </>,
      <>
        If a scheduled workflow you pushed showed as enabled but never ran,
        upgrade to v3.17.1: push now registers its schedule. When registration
        fails, the workflow is left as a draft and the CLI says why. Run{" "}
        <Code>wraps email workflows push onboarding</Code> to push only that
        workflow. New workflows past your plan&apos;s limit are refused, as they
        are in the dashboard
      </>,
    ],
    docs: "/docs/guides/template-handoff",
    alsoFixed: [
      "Inbound email too large for one EventBridge event now arrives as an email.received event with truncated, truncatedFields and parsedS3Key set, and the full parsed message in S3. Before, the Lambda failed and the message never reached your consumer.",
      "A retried inbound Lambda invocation no longer creates a duplicate parsed message or a second email.received event.",
      "Segment entry and exit workflow triggers now fire only when a contact joins or leaves a segment, not on every update of a contact already in it.",
      "wraps email inbound init and add reject --root combined with --subdomain, instead of writing MX records to the apex domain.",
      "Agent policy flags passed on the command line are no longer ignored.",
      "The dashboard no longer crashes when the browser translates the page.",
    ],
  },
  {
    slug: "tracking-for-domains-added-in-the-dashboard",
    versions: ["CLI v3.16.0"],
    date: "2026-09-30",
    icon: LayoutDashboard,
    title: "Tracking for domains added in the dashboard",
    tags: ["dashboard", "cli", "iac"],
    summary:
      "Add a sending domain from the dashboard and get the same per-domain configuration set and event tracking that the CLI sets up.",
    items: [
      <>
        Add a domain on the Sending Domains page to create its{" "}
        <Code>wraps-email-*</Code> configuration set, with an EventBridge
        destination, and attach it to the new identity. This matches{" "}
        <Code>wraps email domains add</Code>, so opens, clicks, bounces and
        deliveries are tracked from the first send
      </>,
      "Open a domain that was added without one and click Attach Wraps tracking to set it up. A domain already on a configuration set of your own is left as it is",
      <>
        Run <Code>wraps platform update-role</Code> on CLI v3.16.0, or update
        your CloudFormation stack, to grant the console role the new
        permissions. Until you do, adding a domain still works, without
        tracking, and the form says so
      </>,
      <>
        The role can only create configuration sets whose names start with{" "}
        <Code>wraps-email-</Code>
      </>,
    ],
    docs: "/docs/cli-reference/platform",
    alsoFixed: [
      "The domain field on the Sending Domains page no longer shows an Enter a domain error after a successful add.",
    ],
  },
  {
    slug: "suppression-history",
    versions: [
      "CLI v3.15.0",
      "CDK v0.5.0",
      "Pulumi v0.6.0",
      "@wraps.dev/email v0.15.0",
    ],
    date: "2026-09-29",
    icon: ShieldCheck,
    title: "Suppression history for every recipient",
    tags: ["cli", "iac", "sdk"],
    summary:
      "Look up why an address stopped receiving your email, and when, even after it has left the SES suppression list.",
    items: [
      <>
        Run <Code>wraps email sync</Code> on CLI v3.15.0, or redeploy with CDK
        v0.5.0 or Pulumi v0.6.0, to start recording. Each hard bounce, complaint
        and validation suppression writes one record per recipient to the{" "}
        <Code>wraps-email-history</Code> table in your AWS account. Transient
        bounces are skipped, and suppressions from before the redeploy are not
        backfilled
      </>,
      <>
        Call <Code>email.events.getSuppressionHistory(address)</Code> in{" "}
        <Code>@wraps.dev/email</Code> v0.15.0 to read the reason, the SES
        subtype, and when the address was first and last suppressed
      </>,
      "The record outlives the SES suppression list entry, and it exists for recipients who are not contacts",
      <>
        Use <Code>email.suppression.get()</Code> for current state. A history
        record says what happened, not whether it is safe to send, and a{" "}
        <Code>null</Code> result does not mean the address is clean
      </>,
    ],
    docs: "/docs/sdk-reference#suppression",
    alsoFixed: [
      "The cost estimate in wraps email init and wraps email upgrade prices SES sends on your SES plan, Essentials by default, instead of the $0.10 per 1,000 à la carte rate.",
    ],
  },
  {
    slug: "live-dns-checks-for-sending-domains",
    date: "2026-09-29",
    icon: Search,
    title: "Live DNS checks for sending domains",
    tags: ["dashboard"],
    summary:
      "Check a sending domain's DKIM, MAIL FROM and DMARC records against live DNS from the dashboard, and see when a record that passed has stopped passing.",
    items: [
      "Open a domain on the Sending Domains page to resolve its DKIM CNAMEs, MAIL FROM MX and SPF, and DMARC record live, instead of reading the verification status SES caches",
      "A record that passed on an earlier check and fails now raises a drift alert on the domain, so an edit in your DNS provider shows up in Wraps",
      "DMARC is checked as well. SES does not check it at all",
      "The check runs when you open the domain. A lookup that fails or times out reads as unknown, and it never raises or clears an alert on its own",
    ],
  },
  {
    slug: "ses-plan-bundled-features",
    versions: ["CLI v3.14.0", "CDK v0.4.0", "Pulumi v0.5.0"],
    date: "2026-09-28",
    icon: Gauge,
    title: "SES plan features you can see and turn on",
    tags: ["cli", "dashboard", "iac"],
    summary:
      "See which SES pricing plan each connected account is on, and turn on the deliverability features that plan already includes.",
    items: [
      "Open an AWS account in the dashboard to see its SES pricing plan, how it compares with à la carte at your sending volume, and the Virtual Deliverability Manager (VDM) recommendations from the hourly health check",
      <>
        Run <Code>wraps email vdm</Code> to see VDM status for the account and
        turn it on. VDM is included on the Essentials, Pro and Enterprise plans
      </>,
      <>
        Turn on SES Auto Validation with{" "}
        <Code>wraps email domains config --auto-validation</Code>, or{" "}
        <Code>autoValidation</Code> in CDK and Pulumi, to drop sends to
        addresses that fail validation before SES attempts them. It is included
        on Pro and Enterprise and billed as an add-on otherwise
      </>,
      "Tick Validate addresses with SES before importing in the contact import dialog to reject low-confidence addresses. The option appears only for accounts on Pro or Enterprise, and the dashboard shows the metered cost before anything runs",
    ],
    docs: "/docs/cli-reference/email",
    alsoFixed: [
      "Sends dropped by SES Auto Validation no longer count as bounces in the dashboard.",
    ],
  },
  {
    slug: "ses-managed-dedicated-ips",
    versions: ["CLI v3.14.0", "CDK v0.4.0", "Pulumi v0.5.0"],
    date: "2026-09-28",
    icon: Send,
    title: "SES managed dedicated IPs",
    tags: ["cli", "iac"],
    summary:
      "Route your sending through an SES managed dedicated IP pool from the CLI, CDK or Pulumi.",
    items: [
      <>
        Run <Code>wraps email upgrade --action managed-dedicated-ips</Code> to
        turn the pool on or off. The CLI shows the cost on your SES plan and
        asks for confirmation first
      </>,
      <>
        Set <Code>managedDedicatedIps: true</Code> in CDK or Pulumi to create a
        pool named <Code>wraps-email-managed</Code> and route the configuration
        set through it
      </>,
      "Managed dedicated IPs are included on the SES Pro and Enterprise plans and billed as an add-on on the others",
      <>
        The older <Code>dedicatedIp</Code> option is deprecated and has no
        effect. If your stack sets it, switch to{" "}
        <Code>managedDedicatedIps</Code>
      </>,
    ],
    docs: "/docs/cdk-reference",
  },
  {
    slug: "ses-production-access-from-the-cli",
    versions: ["CLI v3.13.0"],
    date: "2026-09-26",
    icon: Terminal,
    title: "SES production access from the CLI",
    tags: ["cli"],
    summary:
      "Check where your SES production-access request stands, and file it from your terminal, with wraps email production-access.",
    items: [
      <>
        Run <Code>wraps email production-access</Code> to see whether the
        account is still in the sandbox, AWS&rsquo;s review status and case ID,
        and your daily quota. It changes nothing
      </>,
      <>
        Add <Code>--request</Code> with <Code>--website</Code> and{" "}
        <Code>--mail-type</Code> to file the request with your own AWS
        credentials. The command asks for confirmation first, or takes{" "}
        <Code>--yes</Code> in scripts, and refuses if access is already enabled
        or a review is pending
      </>,
      <>
        The API sends less than the console form. It has no field for the
        acknowledgment that your recipients opted in and that you handle bounces
        and complaints, so make sure both are true before you submit, or use the
        console link the command prints
      </>,
      <>
        Your credentials need <Code>ses:GetAccount</Code> and{" "}
        <Code>ses:PutAccountDetails</Code>. AWS still reviews every request by
        hand, usually within 24 hours
      </>,
    ],
    docs: "/docs/guides/production-access",
  },
  {
    slug: "custom-headers-on-send",
    versions: ["Email SDK v0.14.0"],
    date: "2026-09-25",
    icon: Send,
    title: "Custom headers on send",
    tags: ["sdk"],
    summary:
      "Set message headers on send(), including the one-click unsubscribe Gmail and Yahoo require of bulk senders.",
    items: [
      <>
        Pass a <Code>headers</Code> map to <Code>send()</Code> in{" "}
        <Code>@wraps.dev/email</Code> or <Code>@wraps.dev/email/workers</Code>.
        Set <Code>List-Unsubscribe</Code> to your unsubscribe URL and{" "}
        <Code>List-Unsubscribe-Post</Code> to{" "}
        <Code>List-Unsubscribe=One-Click</Code> to get the unsubscribe button in
        Gmail and Yahoo
      </>,
      <>
        Your unsubscribe URL must accept an HTTPS POST and unsubscribe without a
        confirmation page. Mail clients POST to it and link scanners only GET
        it, so a GET should not unsubscribe anyone
      </>,
      <>
        Headers are checked before anything is sent. Reserved names such as{" "}
        <Code>From</Code>, <Code>To</Code>, <Code>Subject</Code> and{" "}
        <Code>Reply-To</Code> throw a <Code>ValidationError</Code>, and so do
        values with line breaks or over SES&rsquo;s length limits
      </>,
      <>
        On Node, a send with headers goes out through <Code>SendRawEmail</Code>.
        Roles deployed by Wraps already allow it. If you send with your own IAM
        policy, add <Code>ses:SendRawEmail</Code>
      </>,
    ],
    docs: "/docs/sdk-reference",
  },
  {
    slug: "editable-agent-send-policy",
    versions: ["CLI v3.12.0"],
    date: "2026-09-24",
    icon: Bot,
    title: "Editable agent send policy",
    tags: ["cli", "api", "agents"],
    summary:
      "Change an agent mailbox's send caps and recipient allowlist after it is created, without recreating the agent.",
    items: [
      <>
        Run <Code>wraps email agent policy &lt;name&gt;</Code> to change a live
        agent&rsquo;s policy. <Code>--max-per-hour</Code> and{" "}
        <Code>--max-per-day</Code> set the caps, <Code>--allow-recipient</Code>{" "}
        and <Code>--allow-domain</Code> add to the allowlist and can be
        repeated, and <Code>--clear-allowlist</Code> empties it. Fields you
        leave out keep their current values. The API equivalent is{" "}
        <Code>PATCH /v1/agents/:id/policy</Code>. A killed agent&rsquo;s policy
        cannot be changed
      </>,
      <>
        <Code>wraps email agent create</Code> checks the domain for an MX record
        and warns when replies to the new address will bounce. Set{" "}
        <Code>replyTo</Code> on every send to a mailbox that can receive, or run{" "}
        <Code>wraps email inbound</Code> so the domain accepts mail
      </>,
      <>
        Pass <Code>--org &lt;slug&gt;</Code> to{" "}
        <Code>wraps platform connect</Code> to pick the organization without a
        prompt, so the command runs in CI. With more than one organization and
        no <Code>--org</Code>, a <Code>--yes</Code> or <Code>--json</Code> run
        exits with an error rather than choosing one.{" "}
        <Code>wraps platform update-role</Code> now honors <Code>--yes</Code>
      </>,
      <>
        Fix: if a deploy failed with advice to check your AWS permissions after
        an earlier run was interrupted, the error now names the pending Pulumi
        operations and tells you to run <Code>pulumi refresh</Code>
      </>,
    ],
    alsoFixed: [
      "wraps platform update-role says when it left the trust policy untouched because no external ID is stored, and tells you to re-run wraps platform connect.",
      "wraps --version reports the new version after wraps update, and update no longer re-offers a release you already installed.",
    ],
  },
  {
    slug: "teardown-that-leaves-your-dns-alone",
    versions: ["CLI v3.11.1"],
    date: "2026-09-01",
    icon: Wrench,
    title: "Teardown That Leaves Your DNS Alone",
    tags: ["cli"],
    summary:
      "wraps email destroy now touches only the DNS records Wraps created, across Route53, Cloudflare and Vercel.",
    items: [
      <>
        <Code>wraps email destroy</Code> deletes only the records Wraps created.
        Every deletion matches name, type and exact value, and a Route53 record
        set holding values Wraps did not write is rewritten without Wraps&rsquo;
        value rather than deleted whole &mdash; deletion previously matched name
        and type alone, so accepting the DNS cleanup prompt on a domain that
        already had a <Code>_dmarc</Code> policy removed that policy along with
        the records Wraps wrote. Cloudflare and Vercel domains are cleaned up
        too, not just Route53, and the record lookup is paginated so zones
        larger than 500 record sets no longer skip records silently. If you ran{" "}
        <Code>destroy</Code> before this and the domain had a{" "}
        <Code>_dmarc</Code> policy predating Wraps, confirm it is still
        published
      </>,
      <>
        <Code>wraps email reply destroy</Code> deletes the MX and SPF records it
        created at <Code>r.mail.&lt;domain&gt;</Code> instead of printing a
        reminder to remove them by hand &mdash; left in place, the MX still
        pointed at SES with nothing configured to receive, so signed reply
        addresses bounced. <Code>wraps email inbound destroy</Code> now warns
        when reply threading is configured, and still never deletes those
        records itself: they follow the sending domain, not the inbound
        receiving domain
      </>,
      <>
        Fix: a DNS write that correctly did nothing is no longer reported as a
        failure. Re-running <Code>wraps email inbound init</Code>,{" "}
        <Code>inbound add</Code> or <Code>reply init</Code> against records that
        were already correct used to print the full manual SPF block, and
        following it against an existing SPF record produced a second{" "}
        <Code>v=spf1</Code> record &mdash; the RFC 7208 PermError the preflight
        exists to prevent
      </>,
      <>
        Fix: <Code>wraps email check</Code> recommends <Code>~all</Code> and no
        longer grades a domain down for it. A <Code>-all</Code> deduction now
        applies only where the domain authorizes senders and DMARC is absent,
        invalid, <Code>p=none</Code> or <Code>t=y</Code> &mdash; RFC 9989
        section 7.1 cautions against <Code>-all</Code> because it rejects mail
        pre-DATA, before DMARC can pass it on an aligned DKIM signature &mdash;
        and a parked <Code>v=spf1 -all</Code> is never flagged
      </>,
    ],
    alsoFixed: [
      "The apex SPF record is still left for you to edit by hand — stripping include:amazonses.com from a record that may carry other providers' includes is a rewrite rather than a deletion, and destroy does not attempt it.",
      "wraps support printed a GitHub issues link under the wraps-dev organization, which 404s; it now points at wraps-team, where the repository lives (CLI v3.11.2).",
    ],
  },
  {
    slug: "sending-domains-suppressions-and-stale-roles",
    versions: ["Platform v0.28.0"],
    date: "2026-09-01",
    icon: LayoutDashboard,
    title: "Sending Domains, Suppressions & Stale Roles",
    tags: ["dashboard"],
    summary:
      "Sending domains, suppressions and role health move from CLI-only into the dashboard.",
    media: {
      src: "/email/2026-09-dashboard-domains-clip.gif",
      alt: "Adding notify.acme.dev on the Sending Domains page: it lands as pending verification, and its detail sheet lists the three DKIM CNAME records to publish",
      width: 552,
      height: 310,
    },
    items: [
      <>
        A sending-domains page lists every SES identity with its verification
        state and the DKIM CNAMEs and MAIL FROM records still to publish, adds a
        domain with SES-managed Easy DKIM, and opens a per-identity sheet for
        the configuration set that governs it: tracking domain, TLS policy,
        suppression reasons and event destinations &mdash; the sheet flags an{" "}
        <Code>OPTIONAL</Code> tracking <Code>HttpsPolicy</Code> and an empty
        event-destination list, the usual reasons click links break and delivery
        events never arrive. Onboarding had told customers they could manage
        domains in the dashboard while the only working paths were installing
        the CLI or rebuilding the CloudFormation stack
      </>,
      <>
        The SES suppression list is browsable from the dashboard, and an address
        can be removed. A <Code>COMPLAINT</Code>-reason removal re-reads the
        reason from SES rather than trusting the browser, and refuses without an
        explicit acknowledgement. The underlying{" "}
        <Code>email.suppression.*</Code> grants now ship on every deployment
        path &mdash; CDK, Pulumi and CloudFormation &mdash; but an existing
        deployment needs <Code>wraps platform update-role</Code> (CLI v3.9.0+),
        a CDK 0.3.0+/Pulumi 0.4.0+ redeploy, or a CloudFormation stack update
        before those calls stop returning AccessDenied
      </>,
      <>
        The account page flags when the console role&rsquo;s policy is behind
        the version Wraps expects and links to the IAM-console repair route, and
        reports AWS&rsquo;s actual SES production-access verdict instead of
        discarding it. <Code>wraps email status --json</Code> reports sandbox
        state and quota and recognizes a CloudFormation deployment instead of
        exiting 1 with &ldquo;No email infrastructure found&rdquo;
      </>,
      <>
        Fix: a broadcast into an SES account AWS has paused is now blocked at
        the review step instead of running past the point-of-no-return dialog
        and failing every recipient &mdash; a <Code>PROBATION</Code> account
        only warns rather than blocking, and a check that cannot read account
        state never refuses a legitimate send. Fix: the sending-domains list
        pages through every SES identity instead of showing only the first 100
      </>,
    ],
    alsoFixed: [
      'The setup dashboard\'s "Send a test email" step now links to the sending-domains page instead of sending a test email itself.',
    ],
  },
  {
    slug: "the-api-catches-up-with-the-dashboard",
    versions: ["API v1.2"],
    date: "2026-09-01",
    icon: Blocks,
    title: "The API Catches Up With the Dashboard",
    tags: ["api"],
    summary:
      "API keys can now manage templates, segments and broadcast batches, and read the account-health data the dashboard shows.",
    media: {
      src: "/email/2026-09-api-v1-2.png",
      alt: "A Wraps card reading: API v1.2 — Templates and segments by API key. Domain verification, email metrics and SES account health ship alongside them.",
      width: 1104,
      height: 480,
    },
    items: [
      <>
        The template editor is reachable by API key. <Code>/v1/templates</Code>{" "}
        adds a cursor-paginated list, full detail, create, partial update,{" "}
        <Code>/:id/publish</Code> and <Code>/:id/duplicate</Code> &mdash;
        publish running the same sequence the dashboard uses. A{" "}
        <Code>limit</Code> bound on <Code>GET /v1/templates/pull</Code> is
        opt-in &mdash; it used to return every code-pushed template with full
        TSX source and no pagination, its only ceiling Lambda&rsquo;s response
        limit &mdash; so the CLI&rsquo;s push/pull protocol is byte-for-byte
        unchanged when the bound is omitted. The API does not compile TSX, so{" "}
        <Code>compiledHtml</Code> must come from the caller. There is no DELETE:
        templates are referenced by send history, and removing one would
        silently detach it
      </>,
      <>
        <Code>/v1/segments</Code> adds list, read, create, update, delete and{" "}
        <Code>/preview</Code> for an unsaved condition. The whole group sits
        behind a Pro plan gate on every verb including reads;{" "}
        <Code>memberCount</Code> is always computed live rather than read from
        the cached column, and a delete refuses with 409 while a scheduled or
        processing broadcast still targets the segment
      </>,
      <>
        <Code>/v1/batch</Code> adds a list, per-recipient outcomes and a click
        breakdown, so a caller can see who a broadcast reached instead of only
        creating, promoting, getting, cancelling and resuming it
      </>,
      <>
        <Code>GET /v1/domains</Code>, <Code>GET /v1/email/metrics</Code> and{" "}
        <Code>GET /v1/account/health</Code> round out what a caller can read
        about its own connected account: domain verification and DKIM status (an
        unreachable connected account is marked rather than failing the whole
        request), aggregate email numbers by dimension and granularity with no
        plan gate, and the SES verdict &mdash; sandbox status, production
        access, enforcement pauses, 24-hour quota &mdash; a hosted provider has
        no equivalent for, since there is no per-customer SES account to
        describe. Health thresholds come from the classifier&rsquo;s exported
        constants, so a caller computes its own headroom without hardcoding
        AWS&rsquo;s numbers; <Code>unknown</Code> never collapses to healthy,
        and the read costs zero AWS calls
      </>,
    ],
  },
  {
    slug: "audit-export-sms-consent-and-account-health",
    versions: ["Platform v0.27.0"],
    date: "2026-09-01",
    icon: ShieldCheck,
    title: "Audit Export, SMS Consent & Account Health",
    tags: ["dashboard"],
    summary:
      "Account health, audit export and SMS consent are now visible and self-service in the dashboard, without waiting on an alert to fire.",
    items: [
      <>
        Audit logs export to CSV on Business. The plan was sold on audit export
        with no export path behind it. The export is scoped to the
        caller&rsquo;s organization, bounded by the plan&rsquo;s retention
        window, and self-auditing: exporting the audit trail leaves a row in the
        audit trail
      </>,
      <>
        The preference center lets a contact grant and withdraw SMS consent. It
        already offered SMS as a preferred channel whenever a contact had a
        phone, but nothing let the contact actually consent, so every write to
        that status was an operator assertion. Both transitions record the exact
        consent sentence shown, the IP and the user agent. Granting requires the
        organization to still be able to send; withdrawal never does
      </>,
      <>
        A header pill reports SES account health whenever it is not healthy,
        from a Postgres-only read. The hourly sweep compared{" "}
        <Code>GetAccount</Code> and CloudWatch reputation against AWS&rsquo;s
        enforcement lines and threw every number away, so &ldquo;is my account
        okay right now?&rdquo; had no answer anywhere unless an alert happened
        to fire in the last 24 hours
      </>,
      <>
        Fix: the stale-feed alert stops firing on foreign SES traffic. The
        fallback probe reads the account-wide SES send count, which includes
        mail from applications that have nothing to do with Wraps. One customer
        sharing SES with their own app was flagged with zero Wraps sends against
        15,804 account-wide; the probe now measures that count against a
        seven-day baseline of recorded sends and stays quiet when the surplus is
        someone else&rsquo;s mail
      </>,
    ],
    alsoFixed: [
      "An unauthenticated waitlist endpoint on the dashboard and wraps.dev could subscribe the wrong contact to a topic by resolving an existing address with a substring match; both routes had no caller and are removed.",
      "A documentation code block that omitted its default tab rendered as an empty box, across 95 call sites in 16 files including the base URL on the API reference; the default now falls back to the first item's language.",
    ],
  },
  {
    slug: "custom-tracking-domains-and-proven-orphan-cleanup",
    versions: ["CLI v3.6.0", "CLI v3.7.0"],
    date: "2026-09-01",
    icon: Lock,
    title: "Custom Tracking Domains & Proven-Orphan Cleanup",
    tags: ["cli"],
    summary:
      "Custom tracking domains resolve over HTTPS by default, and doctor --cleanup no longer guesses at orphaned resources.",
    docs: "/docs/guides/domain-verification",
    media: {
      src: "/email/2026-09-tracking-domains.png",
      alt: "A Wraps card reading: CLI v3.6.0 — Custom tracking domains. Open and click links resolve through a host you own.",
      width: 1104,
      height: 480,
    },
    items: [
      <>
        <Code>wraps email domains add</Code> and{" "}
        <Code>wraps email domains config</Code> accept{" "}
        <Code>--tracking-domain</Code>, so open and click links resolve through
        a host under your own domain instead of{" "}
        <Code>r.&lt;region&gt;.awstrack.me</Code>. <Code>--tracking-https</Code>{" "}
        requests an ACM certificate and puts a CloudFront distribution in front
        of that host &mdash; two runs, since ACM validation takes 5 to 30
        minutes: the first prints the validation record, the second finishes
        once the certificate is ISSUED
      </>,
      <>
        <Code>wraps email domains list</Code> and the dashboard report whether
        tracking links are HTTPS, per configuration set &mdash; a multi-domain
        account no longer reports one set&rsquo;s state as the whole
        account&rsquo;s. The failure hides well, since opens keep working over
        plain HTTP and only clicks break. Every tracking-domain write now
        carries an explicit <Code>HttpsPolicy</Code> instead of leaving it{" "}
        <Code>OPTIONAL</Code>, which wrapped click links in the original
        link&rsquo;s protocol and produced a certificate warning instead of the
        destination &mdash; three paths could reach that <Code>OPTIONAL</Code>{" "}
        default, including <Code>domains verify</Code> re-issuing a policy-less
        write that downgraded an already-
        <Code>REQUIRE</Code> configuration set
      </>,
      <>
        Fix: <Code>wraps email doctor --cleanup</Code> no longer treats an
        unreachable Pulumi stack probe or an unchecked CloudFormation stack as a
        proven orphan &mdash; a failed probe used to sweep in the console access
        role and the configuration sets <Code>domains add</Code> creates, and a
        CloudFormation quick-create deployment was mistaken for loose resources.
        A check that cannot confirm an orphan now refuses <Code>--cleanup</Code>{" "}
        instead of assuming, and names the owning stack when it finds one
      </>,
      <>
        Fix: disabling and re-enabling HTTPS no longer hands back a CloudFront
        distribution the CLI had already switched off, breaking every click link
        until it is restored. A failed HTTPS provision during{" "}
        <Code>domains add</Code> now warns and falls back to plain HTTP instead
        of aborting and orphaning the identity it already created
      </>,
    ],
    alsoFixed: [
      "The five tracking-domain error codes are documented at /docs/reference/errors; a subdomain that was never added separately inherits the primary domain's tracking host.",
      "If you saw \"Cannot find module '@wraps/core'\" in index.d.ts when installing @wraps.dev/cdk or @wraps.dev/pulumi, upgrade to CDK v0.3.1 or Pulumi v0.4.1 — the published type declarations no longer reference the unpublished @wraps/core package.",
      "domains config --tracking-domain now offers HTTPS at the point it sets the domain, instead of requiring a second trip through the menu.",
      "A zone-scoped Cloudflare token (Zone → DNS → Edit) now validates correctly for DNS automation; validation previously required the broader User → API Tokens → Read scope it didn't need.",
      "Two DNS paths that used to fail silently now report whether the record was written: the tracking CNAME print, and the ACM validation push that gates certificate issuance.",
      "ACM and CloudFront listings are paginated too, so a second page no longer causes a fresh certificate request on every run.",
      "wraps --help was hiding thirteen shipped subcommands across five groups, including email reply, email logs and workflow entirely; a parity test now checks the dispatcher against the help output.",
      "@wraps.dev/pulumi and @wraps.dev/cdk both accepted tracking.customRedirectDomain and failed differently — Pulumi deployed it with SES's OPTIONAL policy and no CloudFront, CDK ignored it entirely; both now warn at deploy time.",
    ],
  },
  {
    slug: "adopting-a-deployment-the-cli-did-not-create",
    versions: ["CLI v3.5.3"],
    date: "2026-08-01",
    icon: Terminal,
    title: "Adopting a Deployment the CLI Did Not Create",
    tags: ["cli"],
    items: [
      <>
        <Code>wraps platform connect</Code> and{" "}
        <Code>wraps platform update-role</Code> adopt an existing deployment. A
        CloudFormation quick-create customer has no local state file and no S3
        state bucket to sync from, so both commands dead-ended &mdash; including
        on the documented repair path for a broken IAM trust policy.
        Registration is idempotent on the External ID, so adoption registers the
        account and repairs the trust policy without deploying anything
      </>,
      <>
        <Code>wraps doctor</Code> reports <Code>wraps-*</Code> resources it
        finds in AWS with no local connection record, instead of announcing no
        email deployment. That is what a CloudFormation-first connection looks
        like, and what a second machine looks like
      </>,
      <>
        Fix: <Code>wraps update</Code> never resolved a release. It matched tags
        beginning <Code>cli@</Code>; every release is tagged <Code>cli-v</Code>.
        Standalone installs only ever saw &ldquo;Could not determine latest
        version from GitHub releases&rdquo;
      </>,
      <>
        Fix: one telemetry event per invocation. <Code>wraps permissions</Code>{" "}
        emitted three and <Code>wraps email domains add</Code> emitted two names
        a millisecond apart, which inflated the reported failure rate and split
        one command across two names
      </>,
      <>
        Fix: a failure thrown before the handler runs is named by its third
        positional, so a failing <Code>email domains verify</Code> is
        distinguishable from a failing <Code>email domains remove</Code> rather
        than collapsing into <Code>email:domains</Code>
      </>,
    ],
  },
  {
    slug: "free-pro-and-business",
    versions: ["Platform v0.26.0"],
    date: "2026-08-01",
    icon: Tags,
    title: "Free, Pro & Business",
    tags: ["dashboard"],
    items: [
      <>
        The starter, growth and scale ladder is replaced by three purchasable
        plans: Free at $0, Pro at $29 a month, Business at $199 a month. Each is
        a flat fee with no Wraps-side overage. Live subscriptions on the old
        names keep their limits, mapped to the successor plan and never
        displayed again
      </>,
      <>
        Free includes 5,000 custom events a month, warns as the allowance runs
        down, and blocks at 110% of it. Sends are unmetered on every plan: SES
        bills you directly, so metering them would tax the pass-through the
        product is built on
      </>,
      <>
        The daily request meter is retired on every plan and removed from the
        rate-limit reference. The per-minute limiter stays, because that one
        protects the API from bursts rather than metering the customer
      </>,
      <>
        Dashboard history is enforced where it is sold: 30 days on Free, 90 on
        Pro, 365 on Business. The emails list clamps to the plan window on the
        fresh request and on the cursor, which carries its own bounds and could
        otherwise widen page 2 after page 1 was cut back
      </>,
      <>
        Both surfaces now name the window instead of stopping silently, and the
        upgrade path is resolved server-side: Pro gets a self-serve link,
        Business is pointed at Enterprise
      </>,
      <>
        Audit logs move to Business, including the required-plan copy on the
        gated page and the feature list on the Business card. SES event
        ingestion now requires a live subscription, keyed on subscription status
        rather than plan name so free-tier organizations are unaffected, and it
        fails open &mdash; a database blip must not drop a paying
        customer&rsquo;s events
      </>,
      <>
        Fix: the dashboard&rsquo;s IAM role repair is reachable and works.
        Assume-role failures are classified by error code rather than by
        matching message text, and the SMS phone-number query can tell the
        client the role needs repairing
      </>,
      <>
        Fix: workflow sends skip contacts SES has already suppressed. The gate
        asked whether a contact was unsubscribed, bounced or complained and had
        no opinion about <Code>suppressed</Code>, so those addresses reached
        SES, were rejected, and returned as bounces charged to the
        workflow&rsquo;s own stats
      </>,
    ],
  },
  {
    slug: "ask-mode-and-guided-setup",
    versions: ["Platform v0.25.0"],
    date: "2026-08-01",
    icon: Bot,
    title: "Ask Mode & Guided Setup",
    tags: ["dashboard"],
    items: [
      <>
        <Code>&#8984;K</Code> now answers questions. Type two or more characters
        and pick &ldquo;Ask Wraps&rdquo; to get a setup-status card, an
        email-metrics card, or a recent-sends list &mdash; streamed, and
        validated against the tool&rsquo;s output schema before anything renders
      </>,
      <>
        The assistant reads through a read-only tool layer. Every tool closes
        over the <Code>organizationId</Code> of the authenticated request (never
        a model input), projects an explicit field allowlist &mdash; no secrets,
        no PII, no raw metadata &mdash; and is filtered by the caller&rsquo;s
        role before the model is offered it
      </>,
      <>
        Setup gained a next-best-action card that names the single blocking
        step. The choice is deterministic, not generated: a first send comes
        before requesting SES production access, because a sandboxed account can
        already send to verified recipients and the mailbox simulator
      </>,
      <>
        Copy on the top insight and the next step is now phrased from facts the
        dashboard already established. Detection thresholds are unchanged and a
        model decides nothing; only numbers and closed enums cross into the
        prompt, the result is schema-validated, and static copy stands in on any
        failure
      </>,
      <>
        The events feed refreshes itself on the unfiltered first page, and
        pauses when the tab is hidden or you switch it off. Waiting on an event
        you just fired no longer looks the same as a broken integration
      </>,
      "Fix: navigating between dashboard routes keeps the shell mounted instead of tearing it down and rebuilding it",
      "Fix: the events live-refresh toggle no longer crashes during server render",
    ],
  },
  {
    slug: "machine-readable-errors-and-data-retention",
    versions: ["API v1.1"],
    date: "2026-08-01",
    icon: Blocks,
    title: "Machine-Readable Errors & Data Retention",
    tags: ["api"],
    items: [
      <>
        Every 4xx and 5xx body now carries a stable, enumerated{" "}
        <Code>code</Code> and a <Code>requestId</Code> alongside{" "}
        <Code>error</Code>. It comes from one response plugin, so all ~40 routes
        that return their own error object are covered rather than nearly all of
        them
      </>,
      <>
        The OpenAPI spec declares that shape as <Code>ApiError</Code> and
        attaches it to every operation. The <Code>code</Code> enum is derived
        from the handler&rsquo;s own table, so the spec cannot drift from what
        the API emits
      </>,
      <>
        Rate-limited responses gain <Code>RateLimit-Limit</Code>,{" "}
        <Code>RateLimit-Remaining</Code>, <Code>RateLimit-Reset</Code> and{" "}
        <Code>RateLimit-Policy</Code> next to the <Code>X-</Code> originals,
        which are kept. <Code>Reset</Code> is seconds remaining, and the quota
        headers describe whichever window is closest to exhaustion &mdash; the
        one actually pacing you
      </>,
      <>
        New <Code>/docs/reference/versioning</Code> states what counts as a
        breaking change and how a deprecation is announced
      </>,
      <>
        A nightly retention worker ages out <Code>message_send</Code> and{" "}
        <Code>contact_event</Code> rows against your plan&rsquo;s visible
        window, with a 30-day grace period and a one-time owner and admin
        notification before anything is removed. It ships in dry-run: it reports
        what it would delete and deletes nothing
      </>,
      <>
        The unreachable per-org event volume block is retired, and the
        tracked-events definition is corrected everywhere agents read it: the
        docs, <Code>llms.txt</Code> and the generated <Code>pricing.md</Code>
      </>,
      <>
        wraps.dev serves a markdown representation of every page the three ways
        an agent actually asks for one, and sitemap entries carry a real{" "}
        <Code>lastmod</Code> instead of the current timestamp on every request
      </>,
    ],
  },
  {
    slug: "three-deploy-paths-and-feed-health",
    versions: ["Platform v0.24.0"],
    date: "2026-08-01",
    icon: Compass,
    title: "Three Deploy Paths & Feed Health",
    tags: ["dashboard"],
    items: [
      <>
        Onboarding offers the CLI, a coding agent, and the AWS console as peer
        cards. The step used to lead with CloudFormation and bury the other two
        in collapsibles, so a shift toward the CLI would have read as a funnel
        drop rather than a preference
      </>,
      <>
        Self-hosted orgs no longer see the platform CloudFormation path at all:
        the quick-create URL is not built, the card is not rendered, and the CLI
        steps and agent prompt name <Code>wraps selfhost login</Code> and{" "}
        <Code>wraps selfhost connect</Code>
      </>,
      <>
        Launching a stack closes the other two paths, so nobody runs{" "}
        <Code>wraps email init</Code> over resources CloudFormation is still
        creating. The connection gate has a visible terminal state and no longer
        unmounts an in-flight Deploy &amp; Connect
      </>,
      "Retired four onboarding steps that nothing could reach: deploy-infrastructure, deploy, cli-install, and the orphaned AWS connect path",
      <>
        Event-feed stall alerts judge staleness per message rather than against
        a cursor the webhook throttles to one write a minute. That cursor
        flagged every later message in a burst as unacknowledged: 13 of the 14
        alerts this feature had ever sent were false, all against feeds that
        never missed an event
      </>,
      <>
        SDK senders get a stall alert at all. Sends through{" "}
        <Code>@wraps.dev/email</Code> go straight from your infrastructure to
        your SES and never touch the Wraps API, so a broken feed produced no
        rows and looked healthy. The hourly console-access role now reads the{" "}
        <Code>AWS/SES</Code> Send metric as an independent fallback, and a null
        probe means no evidence &mdash; never zero sends
      </>,
      "Fix: the org webhook secret is no longer exposed through the Open AWS Console link",
      <>
        Fix: AWS connection routes require <Code>awsAccounts:write</Code>, not{" "}
        <Code>awsAccounts:read</Code>
      </>,
    ],
  },
  {
    slug: "one-doctor-command-and-structured-remediations",
    versions: ["CLI v3.4.0"],
    date: "2026-08-01",
    icon: Wrench,
    title: "One Doctor Command & Structured Remediations",
    tags: ["cli"],
    items: [
      <>
        New <Code>wraps doctor</Code> merges the AWS and email doctors into one
        report and one exit code, with <Code>--json</Code> carrying remediations
        for MCP and agent callers. <Code>wraps email doctor</Code> is unchanged
      </>,
      <>
        Every finding now carries a structured remediation from one registry
        &mdash; the command that repairs it, rather than a hand-written sentence
        beside it. A single missing SES configuration set previously took a user
        five commands and a CLI reinstall, three of them because the CLI
        misdirected them. Checks with no automatic repair say so instead of
        guessing
      </>,
      <>
        Remediation commands carry the region the doctor actually scanned, so a
        pasted fix cannot fall back to <Code>us-east-1</Code> and report that
        the connection does not exist. <Code>wraps aws doctor -r/--region</Code>{" "}
        answers for a named region on both the human and <Code>--json</Code>{" "}
        paths
      </>,
      <>
        An unrecognized command is reported as bad input with the nearest routed
        command suggested, not as a crash
      </>,
      <>
        Fix: error telemetry is flushed before the process exits &mdash; it was
        being dropped. Event names no longer carry whatever you typed, error
        telemetry no longer ships raw error messages, and{" "}
        <Code>wraps push</Code> no longer puts the template slug in the payload
      </>,
      <>
        Fix: <Code>wraps platform connect</Code> and{" "}
        <Code>wraps email upgrade</Code> no longer print raw API error text
      </>,
      "Fix: a failed Pulumi deploy exits non-zero instead of reporting success",
      "Fix: the standalone binary ships on the Node version it claims to require",
    ],
  },
  {
    slug: "audience-counts-that-match-what-sends",
    versions: ["Platform v0.23.0"],
    date: "2026-08-01",
    icon: Tags,
    title: "Audience Counts That Match What Sends",
    tags: ["dashboard"],
    items: [
      <>
        Segment and topic counts are computed by the send path&rsquo;s own
        counting instead of a <Code>memberCount</Code> column written at create
        and never recomputed. The only segment in production was rendering a
        six-month-old number, and the details sheet showed a different figure
        for that same segment on the same page
      </>,
      <>
        Those counts respect channel eligibility and join contact, so bounced,
        complained, and globally unsubscribed people stop counting as
        subscribers &mdash; one topic read 5 subscribers and would have sent to
        2. Double opt-in pending subscribers get their own count, so turning on
        a compliance feature no longer shrinks your audience with no number
        explaining where the people went
      </>,
      <>
        The segment Status filter resolves to <Code>email_status</Code>, the
        column every send path already reads, instead of the deprecated{" "}
        <Code>contact.status</Code> that defaults to active. Status equals
        Active matched every contact in the org, and Unsubscribed, Bounced, and
        Complained could never match at all
      </>,
      <>
        The list operators on that field emit arrays. Two of the four failed
        every time behind a generic &ldquo;Failed to preview segment&rdquo; with
        the previous count left on screen; a failed preview now says why. Event
        filters were fully implemented and unreachable from any UI
      </>,
      <>
        Fix: CSV import merges custom properties instead of overwriting them.
        Every update-strategy import silently deleted whatever properties the
        file did not mention, including the ones segments filter on, with no
        undo
      </>,
      <>
        Fix: the contact timeline distinguishes events aged out past retention
        from nothing ever having happened, stops swallowing load-more failures,
        and no longer caps out around 120 events regardless of real volume
      </>,
      "Fix: a failed audience fetch renders an error with a retry instead of an empty list that reads as an empty org",
      "Fix: contacts health buckets are a filter you can see and undo, and CSV export ships the search the list actually applied",
    ],
  },
  {
    slug: "test-sends-recipient-results-and-resume",
    versions: ["Platform v0.22.0"],
    date: "2026-08-01",
    icon: Send,
    title: "Test Sends, Recipient Results & Resume",
    tags: ["dashboard"],
    media: {
      src: "/email/2026-08-broadcast-send.gif",
      alt: "A broadcast finishing, with the delivery funnel filling in from sent through delivered, opened, and clicked",
      width: 535,
      height: 404,
    },
    items: [
      <>
        Send a test before committing to the whole list: one rendered copy to
        one address, using a real contact from the selected audience and the
        same variable mappings the batch sender resolves, so what arrives is
        what the broadcast would send. It records nothing &mdash; no batch row,
        no message row, no counters
      </>,
      <>
        A broadcast that reports 50 failed now shows which 50 and why. Address,
        status, error, and SES bounce type per recipient, defaulting to the
        failures, paginated, and exportable to CSV with an explicit notice when
        the export is capped
      </>,
      <>
        Broadcast history paginates against the real total. Rows 21 and beyond
        were unreachable, the footer showed the loaded-row count instead of your
        broadcast count, and CSV export serialised whatever happened to be
        loaded and reported it as the total. Server-side search over name and
        subject, plus a status filter, both live in the URL
      </>,
      <>
        A stuck or failed send can be resumed from the detail page, gated the
        same way the API gates itself. The resume endpoint existed and nothing
        in the dashboard called it, so recovery meant curl and a runbook
      </>,
      <>
        Rates name their denominator and use a consistent one &mdash;
        unsubscribes were rated against sent while opens and clicks used
        delivered. 0% opened now distinguishes nobody opening from no SES event
        ever arriving
      </>,
      "Fix: any fetch failure on the detail page rendered a 404, telling an operator watching a live send that their broadcast did not exist",
      "Fix: auto-refresh latched at mount, so a scheduled broadcast that began sending never started polling",
      "Fix: the clicked-URL breakdown had no limit, so per-recipient unsubscribe links returned one row per recipient",
    ],
  },
  {
    slug: "message-level-search-and-full-send-history",
    versions: ["Platform v0.21.0"],
    date: "2026-08-01",
    icon: Inbox,
    title: "Message-Level Search & Full Send History",
    tags: ["dashboard"],
    items: [
      <>
        The emails page now pages through your entire send history with cursor
        pagination - the previous build capped the list at the 100 most recent
        rows. Search runs server-side across recipient, subject, and sender, and
        uses the same query as browsing, so a message visible in the list can no
        longer vanish the moment you search for it
      </>,
      <>
        Dashboard numbers now come from Wraps&rsquo; own record of what it sent
        rather than from account-wide SES metrics. Two things change as a
        result, and both are the count becoming correct rather than data loss.
        Totals no longer include mail your AWS account sent outside Wraps. And
        open and click counts are now unique per message - a recipient who opens
        the same email three times counts once, where SES counted three times -
        so those two numbers in particular will read lower than they did before.
        Account-level SES reputation is still shown, now labelled as
        account-wide
      </>,
      <>
        Every state says what it is: a failed load says so and offers retry
        instead of rendering "No emails found", sandboxed AWS accounts are told
        they are in the SES sandbox instead of being asked to send their first
        email, and orgs whose event pipeline has never delivered an event see a
        banner explaining why everything reads as Sent
      </>,
      <>
        The message detail page distinguishes an unreadable event timeline from
        an empty one, names the AWS account involved, and points at{" "}
        <Code>wraps email doctor</Code> - it previously bounced you back to the
        list on any failure
      </>,
      <>
        Filters, search, sort, and time range live in the URL, so a filtered
        view survives reload and can be handed to a colleague mid-incident. Rows
        are real links: keyboard, middle-click, and screen readers all reach
        message detail now
      </>,
      <>
        CSV export pages through up to 10,000 matching rows and states the cap
        before writing the file - it previously exported whatever was on screen
        and reported it as the total
      </>,
      <>
        Fix: the analytics refresh button now expires the server-side cache
        instead of refetching the same cached payload for up to five minutes
      </>,
    ],
  },
  {
    slug: "non-interactive-sms-setup-and-corrected-error-codes",
    versions: ["CLI v3.2"],
    date: "2026-08-01",
    icon: Terminal,
    title: "Non-Interactive SMS Setup & Corrected Error Codes",
    tags: ["cli"],
    items: [
      <>
        <Code>wraps sms init --countries</Code> makes SMS setup fully
        automatable without a TTY
      </>,
      <>
        Non-interactive and <Code>--json</Code> runs fail fast naming the flag
        they need instead of hanging on a prompt, and an already-deployed{" "}
        <Code>init</Code> exits with a proper JSON envelope
      </>,
      <>
        Fix: the documented CLI error codes were rewritten from CLI source
        &mdash; all 22 of them were fictional &mdash; and the reference&rsquo;s
        camelCase flags, which the CLI silently ignored, are corrected
      </>,
      <>
        Fix: SSO login links to unverified local users, and callback errors are
        mapped instead of surfacing raw
      </>,
      "Fix: 52 dependency advisories cleared by raising stale CVE-floor overrides that were holding packages below their patched versions",
    ],
  },
  {
    slug: "bimi-checks-and-configurable-event-types",
    versions: ["CLI v3.1.0"],
    date: "2026-08-01",
    icon: ShieldCheck,
    title: "BIMI Checks & Configurable Event Types",
    tags: ["cli"],
    items: [
      <>
        <Code>wraps email check</Code> now reports BIMI: record status, logo and
        VMC validation, a generated <Code>default._bimi.&lt;domain&gt;</Code>{" "}
        TXT template, and which inboxes require a VMC or CMC versus which show a
        self-asserted logo. When DMARC is not yet at enforcement it says so
        instead of printing setup steps that cannot work yet
      </>,
      <>
        Fix: <Code>eventTracking.events</Code> was declared, threaded through
        the stack, and never read. Every deployment sent the same hardcoded ten
        event types to SES, so dropping <Code>OPEN</Code> and <Code>CLICK</Code>{" "}
        to stop engagement tracking reported success and did nothing. The
        configured list is now what SES gets
      </>,
      <>
        <Code>BOUNCE</Code> and <Code>COMPLAINT</Code> can no longer be dropped
        from an event destination. A suppression-list event arrives as a bounce,
        so losing either leaves your pipeline blind to both
      </>,
      <>
        The custom config prompt gained a real event-type multiselect, and the
        Production preset no longer carries its own stale eight-type list
      </>,
      <>
        Fix: the deployed IAM policy grants{" "}
        <Code>ses:ListConfigurationSets</Code>, so configuration-set discovery
        works
      </>,
      <>
        BIMI asset fetching is opt-in, keeping the public tools API off
        attacker-supplied URLs
      </>,
    ],
  },
  {
    slug: "email-stack-parity-guard",
    versions: ["Pulumi v0.3.0"],
    date: "2026-08-01",
    icon: Blocks,
    title: "Email Stack Parity Guard",
    tags: ["iac"],
    items: [
      <>
        The CLI and <Code>@wraps.dev/pulumi</Code> ship two implementations of
        the same email stack. A parity test now compares them resource by
        resource, so a fix landing in one and not the other fails CI instead of
        drifting quietly
      </>,
      "Resource names come from shared constants rather than duplicated string literals in each implementation",
      <>
        Docs spell out what the library does not provide versus the CLI, and
        record that Mail Manager ships as a dynamic provider
      </>,
    ],
  },
  {
    slug: "preference-center-theming-and-multi-day-broadcasts",
    versions: ["Platform v0.20.0"],
    date: "2026-08-01",
    icon: Sparkles,
    title: "Preference Center Theming & Multi-Day Broadcasts",
    tags: ["dashboard"],
    media: {
      src: "/email/2026-08-schedule.png",
      alt: "The When to Send step of a broadcast, offering send immediately or schedule for later with a date and time",
      width: 1104,
      height: 620,
    },
    items: [
      "Theme your preference center: an accent-derived color ramp, live inline preview, CSS import, and contrast checking so a brand color cannot quietly ship unreadable text. Subscribers can switch light, dark, or system themselves",
      "Organization logo uploads are backed by S3, with a dedicated preference-center logo that falls back to the org logo",
      "Broadcasts larger than a single day's SES quota now send across multiple days instead of being blocked. The confirm dialog shows the estimated number of days and folds in other in-flight broadcasts competing for the same quota",
      "New per-AWS-account daily quota reserve keeps headroom for transactional sends. Broadcast chunks pause against the reserve and resume as the rolling 24-hour window frees up",
      <>
        Fix: broadcasts stalled silently at exactly 800 recipients.
        Lambda&rsquo;s recursive-loop detection was terminating the chunk chain
        at its 16-hop default, with no error, no throttle, and no log line. A
        reaper cron now revives any batch stuck without progress for 30 minutes
      </>,
      "A broadcast's audience is frozen at send start, one failing chunk no longer fails the whole audience, and a paused broadcast reads as paused instead of processing",
      "Recipient IP addresses from open and click events are no longer stored. The columns are dropped and the field is discarded at the webhook",
      <>
        Onboarding leads with Connect AWS, and you can send a real test email
        from the dashboard while still in the SES sandbox. The deploy step
        offers a copy-paste prompt for your coding agent
      </>,
      "The template editor is React Email TSX plus an AI chat panel. The TipTap editor and its serializer are gone",
      "Fix: SCIM sync verbs, deactivation, and token hashing, plus SSO IdP trusted origins are now configurable instead of hardcoded",
    ],
  },
  {
    slug: "one-self-hosted-path",
    versions: ["CLI v3.0.0"],
    date: "2026-07-01",
    icon: Wrench,
    title: "One Self-Hosted Path",
    tags: ["cli", "self-hosted"],
    items: [
      <>
        Breaking: the Pulumi self-host variant is removed. Self-hosting is the
        SST full platform via <Code>pnpm selfhost:deploy</Code>. The Pulumi
        control plane multiplexed HTTP and SQS in one Lambda, threw after every
        chunk it processed, and left broadcasts stalled at{" "}
        <Code>processing</Code> forever
      </>,
      <>
        <Code>wraps selfhost</Code> keeps the commands that act on an existing
        deployment: <Code>login</Code>, <Code>logout</Code>, <Code>status</Code>
        , <Code>logs</Code>, <Code>env</Code>, <Code>connect</Code>, and{" "}
        <Code>update-role</Code>
      </>,
      "A pre-deploy check still catches leftovers from a crashed earlier deploy. The account-global scheduler role surviving would otherwise kill the next deploy partway through and lock you out of the deploy path",
      "Self-hosted installs gained batch queue alarms, a workflow DLQ alarm, an SES account-health cron, an event-feed staleness cron, and a workflow reaper",
      "Fix: migrations run before the code that needs them in both the API deploy and the CI upgrade, and CI upgrades reconstruct env-file-only keys instead of dropping them",
    ],
  },
  {
    slug: "self-hosted-logs-and-control-plane-routing",
    versions: ["CLI v2.30"],
    date: "2026-07-01",
    icon: Terminal,
    title: "Self-Hosted Logs & Control-Plane Routing",
    tags: ["cli", "self-hosted"],
    items: [
      <>
        New <Code>wraps selfhost logs</Code> streams CloudWatch logs from a
        self-hosted install without opening the AWS console. Scope to a single
        source with <Code>api</Code>, <Code>web</Code>, or <Code>workers</Code>,
        tail with <Code>--follow</Code>, rewind with <Code>--since</Code>, and
        narrow with <Code>--filter</Code> or <Code>--errors</Code>
      </>,
      <>
        Fix: API commands now route to the control plane you signed in to. A
        self-hosted login no longer sends requests at the Wraps cloud API
      </>,
      <>
        Fix: <Code>wraps status</Code> prints your own dashboard URL on a
        self-hosted install instead of always printing the Wraps one
      </>,
      <>
        Fix: a self-hosted web domain can live outside Route 53, and adding a
        domain after the fact repoints the app URLs that unsubscribe,
        preference, and verification links are built from
      </>,
      <>
        Fix: the SST deployment variant normalizes its API URL, so the two
        deploy paths agree on what the API is called
      </>,
      <>
        Fix: the database connection pool is capped explicitly rather than
        inheriting node-postgres&rsquo; default of 10
      </>,
      <>
        Fix: SDK snippets printed by the CLI — deploy output,{" "}
        <Code>sms init</Code>, and the TUI deploy step — referenced a class and
        an <Code>emails.send</Code> method that never existed. They now show the
        real <Code>email.send</Code> API with an explicit region
      </>,
      "Workers report failures to Sentry, and the self-hosted deploy workflow configures the Sentry DSN",
    ],
  },
  {
    slug: "self-hosted-url-fixes",
    versions: ["CLI v2.29.1"],
    date: "2026-07-01",
    icon: Wrench,
    title: "Self-Hosted URL Fixes",
    tags: ["cli", "self-hosted"],
    items: [
      <>
        Fix: <Code>wraps selfhost deploy</Code> no longer defaults the app URL
        to the Wraps dashboard. Accepting that default deployed a control plane
        that believed our dashboard was its own, and that URL builds every
        unsubscribe, preference and verification link the deployment emails to
        its recipients
      </>,
      <>
        Fix: <Code>wraps email init</Code>, <Code>connect</Code>,{" "}
        <Code>config</Code>, <Code>upgrade</Code> and <Code>status</Code> now
        report your own dashboard on a self-hosted install instead of always
        printing the Wraps one
      </>,
      "Fix: the support address shown by the CLI and its telemetry footer pointed at a domain we do not own",
    ],
  },
  {
    slug: "self-hosted-control-plane-hardening",
    versions: ["CLI v2.29.0"],
    date: "2026-07-01",
    icon: Terminal,
    title: "Self-Hosted Control Plane Hardening",
    tags: ["cli", "self-hosted"],
    items: [
      <>
        Deploy and upgrade now publish the SES templates the dashboard sends by
        name, so signup verification, invitations and password reset work on a
        fresh install instead of failing on a missing template
      </>,
      <>
        <Code>wraps selfhost env</Code> emits <Code>AUTH_EMAIL_FROM</Code>,{" "}
        <Code>AUTH_EMAIL_CONFIGURATION_SET</Code> and{" "}
        <Code>WRAPS_EMAIL_ROLE_ARN</Code> — the API-only variant hosts its own
        dashboard, and this is where it gets that configuration
      </>,
      <>
        The auth sender address is derived from the verified SES identity rather
        than the dashboard domain, which is only sendable when the two happen to
        match
      </>,
      <>
        A self-hosted deployment gets its own{" "}
        <Code>wraps-selfhost-console-access-role</Code>, trusting your account
        rather than Wraps
      </>,
      <>
        <Code>wraps selfhost connect</Code> adds a dedicated SES event target
        instead of repointing the platform&apos;s, so both control planes
        receive events
      </>,
      <>
        Self-hosters can route errors to their own Sentry DSN instead of
        Wraps&apos;
      </>,
      <>
        <Code>--selfhosted</Code> is replaced by the <Code>wraps selfhost</Code>{" "}
        subcommand
      </>,
      "Fix: recover the API URL on SST deployments, whose resource names carry a generated suffix",
    ],
  },
  {
    slug: "ses-pricing-plan-detection",
    versions: ["CLI v2.28.0"],
    date: "2026-07-01",
    icon: SlidersHorizontal,
    title: "SES Pricing Plan Detection",
    tags: ["cli"],
    items: [
      <>
        <Code>wraps email plan</Code> — reports the SES pricing plan for every
        tracked Region, the cheaper alternative if there is one, and the annual
        savings against your real send volume
      </>,
      "AWS added pricing plans to SES on 2026-07-21 and defaults new accounts to Essentials at $0.16/1K instead of a la carte at $0.10/1K. The plan is set per account, per Region, and no line item on your bill names the difference",
      <>
        Read-only by default. <Code>--set</Code> switches plans and always
        requires a confirmation naming the Region and account, or{" "}
        <Code>--yes</Code> — and never guesses a Region for a multi-Region
        account
      </>,
      <>
        Every comparison row carries a per-1K rate, so the gap between plans
        stays legible even when your monthly cost rounds to $0.00
      </>,
      <>
        <Code>--volume</Code> models the comparison against a volume you supply;{" "}
        <Code>--json</Code> for scripting
      </>,
      "Fix: wraps platform connect chose the console role's trust principal from whether self-hosted metadata existed on the local machine rather than from the invoked subcommand. A normal connect run on a machine that had ever run wraps selfhost deploy would silently point the trust policy at the customer's own AWS account and break dashboard access with no error",
      <>
        Fix: <Code>selfhost deploy</Code> and <Code>upgrade</Code> now store the
        API URL normalized, matching <Code>selfhost status</Code>. The raw
        Lambda Function URL's trailing slash produced a double slash in webhook
        paths that the API would not route
      </>,
    ],
  },
  {
    slug: "in-app-notifications",
    versions: ["Platform v0.19.0"],
    date: "2026-07-01",
    icon: Inbox,
    title: "In-App Notifications",
    tags: ["dashboard"],
    items: [
      "Notification bell in the dashboard — account health, billing, team, and send events surface where you already work",
      "Hourly SES health checks: sending pauses, bounce/complaint rates entering the AWS review range, and daily quota above 80% all raise an alert",
      "Milestone notifications for domain verification, SES production access, broadcast completion (with real failure counts), and contact imports",
      "Security notifications: new-device sign-ins, invite acceptances, role changes, and API key creation or revocation",
      "Payment failures notify org owners and admins in-app, alongside the existing email",
      <>
        Alerts for SES <Code>Reject</Code> and <Code>Rendering Failure</Code>{" "}
        events — sends that previously died silently now ring the bell, deduped
        to once per day
      </>,
      <>
        Built on <Code>better-inbox</Code>, an open-source better-auth plugin —
        notifications are rows in the database, not a third-party service
      </>,
    ],
  },
  {
    slug: "reliability-and-security-hardening",
    versions: ["Workflow Engine v2"],
    date: "2026-06-01",
    icon: ShieldCheck,
    title: "Reliability & Security Hardening",
    tags: ["dashboard"],
    items: [
      "Fix: editing a scheduled workflow's schedule no longer fails with AccessDenied in production",
      "Cross-org IDOR prevention on engagement resume — every workflow path scoped by organization",
      "Role-based access control enforced on all workflow mutations",
      "Stuck-execution recovery — a reaper automatically detects and recovers executions that stall mid-run",
      "Atomic execution claims and schedule updates eliminate duplicate runs and lost edits under concurrency",
      "Idempotent counters and hardened dead-letter queue transactions prevent double-counting and data loss",
      "Cycle detection rejects workflow definitions that would loop indefinitely",
    ],
  },
  {
    slug: "email-logs-inspection",
    versions: ["CLI v2.22.0"],
    date: "2026-05-01",
    icon: Search,
    title: "Email Logs Inspection",
    tags: ["cli"],
    items: [
      <>
        <Code>wraps email logs list</Code> — paginated table of sent emails with
        status, recipient, subject, and message ID
      </>,
      <>
        <Code>wraps email logs get {"<messageId>"}</Code> — full delivery detail
        for a single message including bounce type and timestamps
      </>,
      <>
        Filter by status: <Code>--status delivered</Code>,{" "}
        <Code>--status bounced</Code>, <Code>--status complained</Code>, and
        more
      </>,
      <>
        Cursor-based pagination with <Code>--limit</Code> and{" "}
        <Code>--cursor</Code> flags for large result sets
      </>,
      <>
        <Code>--json</Code> output for CI/CD pipelines and scripting
      </>,
      "Logs cover both SDK sends and batch broadcasts — unified view across all sending paths",
    ],
  },
  {
    slug: "agent-discovery-and-webmcp-tools",
    versions: ["Platform v0.18.0"],
    date: "2026-05-01",
    icon: Bot,
    title: "Agent Discovery & WebMCP Tools",
    tags: ["dashboard", "agents"],
    items: [
      <>
        WebMCP tools — <Code>get_pricing</Code>, <Code>get_quickstart</Code>,{" "}
        <Code>search_docs</Code> registered via{" "}
        <Code>navigator.modelContext.provideContext()</Code> for in-browser
        agent interaction
      </>,
      <>
        Per-page markdown at <Code>/api/md/{"<path>"}</Code> — agents requesting
        any docs URL get page-specific content rather than the generic{" "}
        <Code>llms.txt</Code> summary (11 pages: quickstarts, SDK reference, CLI
        reference, webhooks, domain verification)
      </>,
      <>
        OAuth 2.0 discovery at{" "}
        <Code>/.well-known/oauth-authorization-server</Code> (RFC 8414) on both
        wraps.dev and api.wraps.dev — describes Device Authorization Grant for
        agent and CLI authentication
      </>,
      <>
        RFC 9727 API catalog at <Code>/.well-known/api-catalog</Code> —
        linkset+json pointing to OpenAPI spec, docs, and health endpoint
      </>,
      "RFC 8288 Link header on the homepage advertises /docs as the service documentation endpoint for agent discovery",
      <>
        <Code>robots.txt</Code> AI signals via a single{" "}
        <Code>Content-Signal: ai-train=no, search=yes, ai-input=yes</Code>{" "}
        response header
      </>,
    ],
  },
  {
    slug: "per-domain-ses-configuration-sets",
    versions: ["CLI v2.21.0"],
    date: "2026-05-01",
    icon: SlidersHorizontal,
    title: "Per-Domain SES Configuration Sets",
    tags: ["cli"],
    items: [
      <>
        <Code>wraps email domains config</Code> — configure SES options per
        domain interactively or via flags
      </>,
      <>
        Migrate via <Code>wraps email upgrade</Code> → "Per-domain configuration
        sets": creates a dedicated config set for each sending identity, no DNS
        changes needed
      </>,
      "7 configuration groups: open/click tracking, TLS delivery, sending toggle, reputation metrics, bounce/complaint suppression, email archiving, and VDM",
      <>
        10 boolean flags for scripting: <Code>--opens</Code>,{" "}
        <Code>--clicks</Code>, <Code>--tls-required</Code>,{" "}
        <Code>--suppress-bounce</Code>, <Code>--archive</Code>,{" "}
        <Code>--vdm-engagement</Code>, and more
      </>,
      <>
        Shared <Code>wraps-email-archive</Code> Mail Manager archive —
        auto-created on first use, linked to each domain that enables archiving
      </>,
      "VDM options (engagement metrics, inbox placement) only shown when account has Virtual Deliverability Manager enabled",
      "Fix: EventBridge now forwards all SES event types — previously some event subtypes were silently dropped",
    ],
  },
  {
    slug: "okta-sso-scim-2-0-and-role-based-access-control",
    versions: ["Enterprise v1.0"],
    date: "2026-04-01",
    icon: Building2,
    title: "Okta SSO, SCIM 2.0 & Role-Based Access Control",
    tags: ["dashboard"],
    items: [
      "Okta SSO with OIDC-based authentication and IdP-initiated sign-in",
      "SCIM 2.0 provisioning — automatic user and group sync from your identity provider",
      "Domain verification for SSO with DNS TXT record guidance and in-dashboard status",
      <>
        Sign-in redirect URI surfaced in setup form for seamless Okta app
        configuration
      </>,
      "6-role permission model: Owner, Admin, Member, Developer, Viewer, and Billing",
      "RBAC enforced across all dashboard actions and server-side mutations",
      "Billing role isolates billing management from content operations",
    ],
  },
  {
    slug: "broadcast-drafts-contact-externalid-and-segment-improvements",
    versions: ["Platform v0.17.0"],
    date: "2026-04-01",
    icon: Sparkles,
    title: "Broadcast Drafts, Contact externalId & Segment Improvements",
    tags: ["dashboard"],
    items: [
      "Broadcast drafts — save work-in-progress broadcasts without sending",
      "Duplicate any existing broadcast to create a new one from it",
      <>
        Contact <Code>externalId</Code> field for multi-identifier resolution —
        link contacts by your own system IDs via SDK or API
      </>,
      "Numeric comparators (>, <, ≥, ≤) in segment builder for custom number properties",
      "Refresh buttons on all list and analytics pages for on-demand data updates",
      <>
        <Code>@wraps.dev/email-check</Code> published to npm — run{" "}
        <Code>npx @wraps.dev/email-check yourdomain.com</Code> under the Wraps
        scope
      </>,
      "Email sends are analytics-only and not plan-gated",
    ],
  },
  {
    slug: "signed-reply-to-threading",
    versions: ["CLI v2.19.0"],
    date: "2026-04-01",
    icon: MessageSquare,
    title: "Signed Reply-To Threading",
    tags: ["cli"],
    items: [
      <>
        <Code>wraps email reply init --domain yourdomain.com</Code> to enable
        cryptographic reply threading for agent workflows
      </>,
      <>
        Outbound: SDK accepts a <Code>conversationId</Code> option on{" "}
        <Code>email.send</Code> and returns{" "}
        <Code>{"{ conversationId, sendId }"}</Code>
      </>,
      <>
        Inbound: <Code>email.received</Code> now includes{" "}
        <Code>{"replyToken: { status, conversationId?, sendId? }"}</Code> and{" "}
        <Code>autoReply: boolean</Code>
      </>,
      "HMAC secret stays in your AWS SSM Parameter Store — Wraps platform never sees it",
      <>
        Fix: <Code>wraps email inbound init</Code> now respects{" "}
        <Code>--yes</Code> and <Code>--json</Code> on the DNS confirmation
        prompt for CI scripting
      </>,
      <>
        See the{" "}
        <a
          className="underline underline-offset-2 hover:text-foreground"
          href="/docs/guides/reply-threading"
        >
          reply threading guide
        </a>
      </>,
    ],
  },
  {
    slug: "onboarding-activation",
    versions: ["Platform v0.16.0"],
    date: "2026-03-01",
    icon: Compass,
    title: "Onboarding Activation",
    tags: ["dashboard"],
    items: [
      "Choose Path step replaces Welcome — start building or connect AWS first",
      "Mobile signup rescue gate with device-based continuation flow",
      "Go-live banner with AWS action gates across dashboard pages",
      "Activation score tracking with API endpoint and contact property sync",
      "Invite members onboarding step plus sidebar invite activation loop",
      "Template gallery with 6 starters and AI path on empty state",
      "Two-path activation drip: start-building vs connect-aws users",
      "Power-user activation template for velocity signups",
    ],
  },
  {
    slug: "ai-conversation-persistence-and-brand-kits",
    versions: ["Template Editor v2"],
    date: "2026-03-01",
    icon: Sparkles,
    title: "AI Conversation Persistence & Brand Kits",
    tags: ["dashboard"],
    items: [
      "AI chat history persists across sessions — pick up where you left off",
      "Brand kit auto-applied in AI code assistant for on-brand output",
      "Version history with restore — every AI apply is recoverable",
      "New templates default to react-email with JIT TipTap migration",
      <>
        <Code>previewText</Code> column on templates for inbox preheaders
      </>,
      "Real unsubscribe and preference URLs in test email sends",
      "Shared preview panel across code template editor tabs",
      "Broadcast stats with Sankey diagram, click URL tracking, engagement funnel",
    ],
  },
  {
    slug: "built-for-ai-coding-agents",
    versions: ["Agent-Ready Platform"],
    date: "2026-03-01",
    icon: Bot,
    title: "Built for AI Coding Agents",
    tags: ["agents"],
    items: [
      <>
        <Code>agent.json</Code> at the root for AI agent discovery
      </>,
      <>
        <Code>llms.txt</Code> expanded with agent guidance, comparisons, and
        skills
      </>,
      <>
        <Code>context7.json</Code> for Context7 documentation indexing
      </>,
      "Full API reference docs with linked OpenAPI spec",
      "Rate limits documentation for agent integration",
      "Agent-discoverable npm descriptions and keywords across all packages",
      "Context7 guide for AI-assisted development with Wraps",
    ],
  },
  {
    slug: "standalone-deliverability-cli",
    versions: ["mail-audit v1.1.1"],
    date: "2026-03-01",
    icon: ShieldCheck,
    title: "Standalone Deliverability CLI",
    tags: ["cli"],
    items: [
      <>
        <Code>npx mail-audit yourdomain.com</Code> to grade any sending domain
        without a Wraps account
      </>,
      "Auth triad grading across SPF, DKIM, and DMARC with weighted scoring",
      "Reliable bar chars and auto-padded borders in terminal score box",
      "YC W26 batch audit blog post covering deliverability findings",
      "Free tool to capture SES-curious developers before the full Wraps flow",
    ],
  },
  {
    slug: "cli-polish-and-multi-domain-management",
    versions: ["CLI v2.14–2.17"],
    date: "2026-02-01",
    icon: Terminal,
    title: "CLI Polish & Multi-Domain Management",
    tags: ["cli"],
    items: [
      <>
        <Code>--json</Code> output on all commands for CI/CD integration
      </>,
      "Guided multi-domain management with subdomain suggestions for reputation isolation",
      "Root domain support for inbound email receiving",
      "Auto-clear Pulumi stack locks on deploy retry",
      "Hosting provider change in the upgrade menu",
      "Pulumi detection fix for SDK-installed binaries",
      <>
        <Code>wraps email templates preview</Code> with live reload via SSE
      </>,
      "Terminal dashboard UI (TUI) with email init wizard",
    ],
  },
  {
    slug: "dashboard-overhaul",
    versions: ["Platform v0.15.0"],
    date: "2026-02-01",
    icon: LayoutDashboard,
    title: "Dashboard Overhaul",
    tags: ["dashboard"],
    items: [
      "Unified overview page with channel-granular health monitoring",
      <>
        Universal <Code>Cmd-K</Code> command palette with server-side search
      </>,
      "Analytics charts on contacts, events, emails, and inbound pages",
      "CSV import with column mapping and custom properties",
      "CSV export on all dashboard tables",
      "Bulk template actions — select multiple to delete, publish, or change type",
      <>
        Natural language date input for broadcast scheduling (e.g.{" "}
        <Code>next Tuesday at 9am</Code>)
      </>,
      "Send volume sparklines on API key cards",
      "Undo/redo in the visual workflow builder",
      "Pre-enable readiness checks that validate workflows before going live",
      "Searchable condition combobox replacing free-text input",
      "Unsaved changes guard in the workflow builder",
      <>SDK quick start snippets in topic subscribers sheet</>,
    ],
  },
  {
    slug: "zero-config-vercel-oidc-and-config-helpers",
    versions: ["SDK v0.10.0"],
    date: "2026-02-01",
    icon: Package,
    title: "Zero-Config Vercel OIDC & Config Helpers",
    tags: ["sdk"],
    items: [
      <>
        Zero-config Vercel OIDC — SDK auto-detects <Code>AWS_ROLE_ARN</Code>{" "}
        from env, no secrets or env vars needed
      </>,
      <>
        <Code>defineConfig</Code> and <Code>defineBrand</Code> helpers for
        templates-as-code
      </>,
      "Workflow definition helpers for workflows-as-code",
      <>
        <Code>inbox.forward()</Code> and <Code>inbox.reply()</Code> for inbound
        email
      </>,
      "Security patch for fast-xml-parser (CVE override)",
    ],
  },
  {
    slug: "multi-channel-sms-launch",
    versions: ["SMS v0.1.2"],
    date: "2026-02-01",
    icon: Smartphone,
    title: "Multi-Channel SMS Launch",
    tags: ["cli"],
    items: [
      "SMS moved from waitlist to generally available",
      "Multi-channel database schema — templates, contacts, and workflows support both email and SMS",
      "Cascade nodes in the workflow builder for multi-step, multi-channel sequences",
      "SMS dashboard cleanup with correct event status mapping",
      "SMS SDK v0.1.2 with proper error type mapping",
    ],
  },
  {
    slug: "workflow-reliability-hardening",
    versions: ["Workflow Engine"],
    date: "2026-02-01",
    icon: Wrench,
    title: "Workflow Reliability Hardening",
    tags: ["dashboard"],
    items: [
      "DLQ consumer with CloudWatch alarms for failed workflow and batch messages",
      "Fixed dual-resume race condition in the workflow processor",
      "Definition snapshots — in-flight executions are immune to live dashboard edits",
      "Repaired broken EventBridge schedule chains with reconciliation watchdog",
      "Hardened webhook SSRF validation — blocks loopback, link-local, and private networks",
      "8 critical and high severity workflow bugs resolved in one pass",
      "Atomic idempotency keys on step execution inserts to prevent duplicate sends",
    ],
  },
  {
    slug: "security-patches-and-structured-logging",
    versions: ["Security & Observability"],
    date: "2026-02-01",
    icon: Lock,
    title: "Security Patches & Structured Logging",
    tags: ["dashboard"],
    items: [
      "Patched XSS, cross-org IDOR, and RCE vulnerabilities",
      "Timing-safe secret comparison across all auth paths",
      "Resolved 22 Dependabot alerts via dependency upgrades and pnpm overrides",
      "Migrated entire API from console logging to structured JSON logging",
      "Canonical log lines per authenticated request for debugging and analytics",
      "PostHog error tracking on API and Stripe webhooks",
      <>
        Cross-org IDOR prevention: all queries scoped by{" "}
        <Code>organizationId</Code> from auth context
      </>,
      "Guardrail system with Biome GritQL plugins and architecture tests",
    ],
  },
  {
    slug: "14-new-doc-pages-and-performance",
    versions: ["Website"],
    date: "2026-02-01",
    icon: Gauge,
    title: "14 New Doc Pages & Performance",
    tags: ["dashboard"],
    items: [
      "14 new documentation pages: inbound email, EventBridge events, Vercel setup, webhooks, and migration guide",
      "Redesigned pricing comparison with scroll-driven tabs",
      "New about and contact pages with author bylines",
      "Inbound email marketing page",
      "SEO-optimized SES cost calculator",
      "Converted 13 large PNGs to WebP — 95% size reduction (30MB → 1.3MB)",
      "Auto-discovering sitemap replacing hardcoded page list",
      "Vercel Speed Insights integration",
      <>SSR static content on tools pages for SEO</>,
    ],
  },
  {
    slug: "webhook-events",
    versions: ["CLI v2.13.0"],
    date: "2026-02-01",
    icon: Zap,
    title: "Webhook Events",
    tags: ["cli"],
    items: [
      "Configure an HTTPS webhook endpoint to receive real-time SES email events",
      <>
        CLI: <Code>wraps email upgrade</Code> → "Configure webhook endpoint"
      </>,
      "Events delivered via EventBridge API Destination with secret-based authentication",
      <>
        Supports all SES event types: delivery, bounce, complaint, open, click,
        and more
      </>,
      <>
        <Code>X-Wraps-Signature</Code> header for request verification
      </>,
      "Manage, regenerate secrets, or disable from the same upgrade menu",
    ],
  },
  {
    slug: "ai-template-editor-and-workflows-as-code",
    versions: ["Platform v0.14.0"],
    date: "2026-02-01",
    icon: Sparkles,
    title: "AI Template Editor & Workflows-as-Code",
    tags: ["dashboard"],
    items: [
      "AI code assistant with live preview pane and resizable split view",
      "Brand kit picker and local image uploads in AI assistant",
      "Bulk template actions with SES sync on delete",
      <>
        Natural language date input for broadcast scheduling (e.g.{" "}
        <Code>next Tuesday at 9am</Code>)
      </>,
      "Workflows-as-code: define and push automations from the CLI",
      "CloudFormation template brought to full CLI parity",
      "Activation email series and product update templates",
      <>
        Auto-create contacts for <Code>SUBSCRIPTION</Code> events
      </>,
    ],
  },
  {
    slug: "reliability-and-security",
    versions: ["CLI v2.12"],
    date: "2026-02-01",
    icon: ShieldCheck,
    title: "Reliability & Security",
    tags: ["cli"],
    items: [
      "Batch send security, correctness, and maintainability fixes",
      "Device auth flow fixes for telemetry, errors, and config",
      "Delete S3 metadata on destroy to prevent stuck state after partial failure",
      "Graceful Pulumi destroy failure handling instead of leaving stale metadata",
      "Domain verification check before test email send",
      "Prevent Pulumi import collision when stack already has resources",
      <>
        Fix CI detection silently disabling telemetry for Vercel and Netlify
        users
      </>,
      <>
        <Code>wraps email templates preview</Code> command
      </>,
    ],
  },
  {
    slug: "inbound-email",
    versions: ["CLI v2.7.0 + SDK v0.6.0"],
    date: "2026-02-01",
    icon: Inbox,
    title: "Inbound Email",
    tags: ["cli"],
    items: [
      "Receive emails in your AWS account with SES receipt rules",
      "Parse incoming emails with headers, body, and attachments",
      "Spam and virus scanning via SES verdicts",
      <>
        CLI: <Code>wraps email inbound init</Code>, <Code>status</Code>,{" "}
        <Code>test</Code>, and <Code>destroy</Code> commands
      </>,
      <>
        SDK: <Code>inbox.list()</Code>, <Code>get()</Code>, <Code>reply()</Code>
        , <Code>forward()</Code> methods
      </>,
      <>
        EventBridge <Code>email.received</Code> events for real-time webhooks
      </>,
      "Dashboard: Receiving tab with inbound email viewer",
    ],
  },
  {
    slug: "s3-remote-state",
    versions: ["CLI v2.6.1"],
    date: "2026-02-01",
    icon: Cloud,
    title: "S3 Remote State",
    tags: ["cli"],
    items: [
      "Pulumi state automatically stored in S3 for multi-machine deploys",
      "Auto-creates encrypted, versioned state bucket on first deploy",
      "Seamless migration of existing local state to S3",
      "Connection metadata synced across machines with timestamp-based merging",
      <>
        Set <Code>WRAPS_LOCAL_ONLY=1</Code> to opt out and keep local-only state
      </>,
      "Graceful fallback to local state if S3 is unreachable",
    ],
  },
  {
    slug: "free-plan",
    versions: ["Platform v0.13.0"],
    date: "2026-01-01",
    icon: Gift,
    title: "Free Plan",
    tags: ["dashboard"],
    items: [
      "Free tier with contacts, topics, broadcasts, and workflows",
      "Getting Started dashboard with guided activation checklist",
      "Google and GitHub OAuth sign-in",
      "Events log with search, filtering, and usage tracking",
      "Monthly and annual billing toggle with promo code support",
      <>
        CLI: <Code>wraps permissions</Code> command for IAM troubleshooting
      </>,
    ],
  },
  {
    slug: "infrastructure-as-code",
    versions: ["CLI v2.4.0"],
    date: "2026-01-01",
    icon: Layers,
    title: "Infrastructure as Code",
    tags: ["cli"],
    items: [
      <>
        Published <Code>@wraps.dev/cdk</Code> and <Code>@wraps.dev/pulumi</Code>{" "}
        npm packages
      </>,
      "One-click CloudFormation deployment from the dashboard",
      "Multi-provider DNS support (Route53, Cloudflare, Vercel)",
      <>
        CLI: <Code>wraps platform connect</Code> to link CLI deployments to the
        dashboard
      </>,
      "CloudWatch reputation alerting for SES metrics",
      "DKIM, SPF, and DMARC DNS record outputs for all IaC providers",
    ],
  },
  {
    slug: "cdn-infrastructure",
    versions: ["CLI v2.1.0"],
    date: "2026-01-01",
    icon: HardDrive,
    title: "CDN Infrastructure",
    tags: ["cli"],
    items: [
      "S3 bucket + CloudFront CDN deployment",
      "Custom domain support with ACM SSL certificates",
      "Browser-based image optimization",
      "Origin Access Control for secure S3 access",
      <>
        CLI: <Code>wraps cdn init</Code>, <Code>verify</Code>,{" "}
        <Code>upgrade</Code>, and <Code>destroy</Code> commands
      </>,
      "Pay AWS directly (~$5-7/mo for typical usage)",
    ],
  },
  {
    slug: "workflow-automations",
    versions: ["Platform v0.10.0"],
    date: "2026-01-01",
    icon: Workflow,
    title: "Workflow Automations",
    tags: ["dashboard"],
    items: [
      "Visual workflow builder with React Flow canvas",
      "AI-powered Flow Designer for natural language automation",
      "Conditional branching and wait-for-event patterns",
      <>
        CLI: <Code>wraps doctor</Code> and <Code>wraps setup</Code> with SSO
        support
      </>,
      <>
        SDK: <Code>@wraps.dev/client</Code> events and workflow trigger
        endpoints
      </>,
    ],
  },
  {
    slug: "broadcasts",
    versions: ["Platform v0.9.0"],
    date: "2026-01-01",
    icon: Send,
    title: "Broadcasts",
    tags: ["dashboard"],
    items: [
      "Scheduled broadcasts with bulk SES sending",
      "Brand kits for consistent email styling",
      "Broadcast analytics and delivery tracking",
    ],
  },
  {
    slug: "topics-and-double-opt-in",
    versions: ["Platform v0.8.0"],
    date: "2026-01-01",
    icon: Tags,
    title: "Topics & Double Opt-In",
    tags: ["dashboard"],
    items: [
      "Topics for subscription management",
      "Double opt-in confirmation emails",
      "Preference center for subscription management",
      <>
        SDK: <Code>@wraps.dev/client</Code> topicSlugs support
      </>,
    ],
  },
  {
    slug: "sms-infrastructure",
    versions: ["CLI v1.5.0"],
    date: "2025-12-01",
    icon: MessageSquare,
    title: "SMS Infrastructure",
    tags: ["cli"],
    items: [
      "SMS support via AWS End User Messaging",
      "Toll-free number provisioning",
      "SMS analytics and delivery tracking",
      <>
        CLI: <Code>wraps sms init</Code>, <Code>status</Code>, and{" "}
        <Code>destroy</Code> commands
      </>,
      <>
        SDK: <Code>@wraps.dev/sms</Code> v0.1.0 for sending SMS via AWS
      </>,
    ],
  },
  {
    slug: "deliverability-check",
    versions: ["CLI v1.4.0"],
    date: "2025-12-01",
    icon: Blocks,
    title: "Deliverability Check",
    tags: ["cli"],
    items: [
      <>
        CLI: <Code>wraps email check</Code> command
      </>,
      "DNS record validation (SPF, DKIM, DMARC)",
      "Email authentication analysis",
      "Blocklist monitoring across major providers",
      "Actionable remediation suggestions",
    ],
  },
  {
    slug: "platform-sdk",
    versions: ["SDK v0.1.0"],
    date: "2025-12-01",
    icon: Blocks,
    title: "Platform SDK",
    tags: ["sdk"],
    items: [
      <>
        New <Code>@wraps.dev/client</Code> SDK for Platform API
      </>,
      "Type-safe contacts, topics, and segments management",
      "Batch email sending via Platform",
      "API key authentication",
    ],
  },
  {
    slug: "contacts-management",
    versions: ["Platform v0.4.0"],
    date: "2025-12-01",
    icon: Users,
    title: "Contacts Management",
    tags: ["dashboard"],
    items: [
      "Contact creation, editing, and deletion",
      "Activity timeline showing email events per contact",
      "Custom properties with flexible schema",
      "Contact import/export (CSV)",
      "Search and filtering by properties",
      <>
        SDK: <Code>@wraps.dev/client</Code> contacts API
      </>,
    ],
  },
  {
    slug: "template-editor",
    versions: ["Platform v0.3.0"],
    date: "2025-12-01",
    icon: LayoutTemplate,
    title: "Template Editor",
    tags: ["dashboard"],
    items: [
      "Visual drag-and-drop template editor",
      "Keyboard shortcuts and command menu",
      "Template showcase section",
    ],
  },
  {
    slug: "dashboard-and-multi-service-cli",
    versions: ["CLI v1.0.0"],
    date: "2025-11-01",
    icon: Terminal,
    title: "Dashboard & Multi-Service CLI",
    tags: ["cli"],
    items: [
      "Wraps Platform at app.wraps.dev",
      "Email analytics and event tracking",
      "Contact management with activity timeline",
      <>
        CLI: Multi-service architecture (<Code>wraps email</Code>,{" "}
        <Code>wraps sms</Code>)
      </>,
      <>
        CLI: <Code>wraps email domains</Code> and custom tracking domains
      </>,
      <>
        SDK: <Code>@wraps.dev/email</Code> v0.3-0.4 with OIDC federation and
        attachments
      </>,
      "Documentation site with SDK reference",
    ],
  },
  {
    slug: "initial-release",
    versions: ["CLI v0.1.0"],
    date: "2025-11-01",
    icon: Rocket,
    title: "Initial Release",
    tags: ["cli"],
    items: [
      "One-command AWS SES deployment",
      "Preset configurations (Starter, Production, Enterprise)",
      "Domain verification, DKIM, and MAIL FROM setup",
      "Local console for development",
      "Vercel OIDC authentication",
      <>
        <Code>@wraps.dev/cli</Code> for infrastructure deployment
      </>,
      <>
        <Code>@wraps.dev/email</Code> v0.1-0.2 TypeScript SDK for sending emails
      </>,
    ],
  },
];
