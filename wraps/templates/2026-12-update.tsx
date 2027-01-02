import {
  A,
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

export const subject = "December and the year at Wraps: four checks, then 2026";
export const emailType = "marketing" as const;
export const previewText =
  "API keys need a scope for every route now, and reply threading needs CLI v3.26.0. Then what shipped in December, and 2026 by quarter.";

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

export default function DecemberUpdateEmail({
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
        alt="A dark Wraps card for 2026 in review reading: Wraps, wrapped. CLI v1.6.3 to v3.26.1, in 202 releases."
        height={240}
        src="https://wraps.dev/email/2026-12-year-in-review.png"
      />

      <H1>Four checks, December, and the year.</H1>

      <P>
        This one covers December and all of 2026. Four of December&rsquo;s
        changes may need something from you, so those come first. Then
        what&rsquo;s new, then the year by quarter.
      </P>

      <StatGrid
        stats={[
          { value: "202", label: "CLI releases in 2026" },
          { value: "29", label: "MCP server releases since May" },
          { value: "69", label: "docs pages, up from 12" },
        ]}
      />

      <Rule />

      <Kicker>Check these first</Kicker>

      <H2>Keys, reply threading, templates, unsubscribes.</H2>

      <Panel label="If your app or agent uses an API key">
        <P>
          Every API route now needs a scope. That includes event tracking, which
          took any key when I wrote to you in November and needs{" "}
          <Code>events:write</Code> now. Full-access keys are fine. A read-only
          key that tracks events gets a 403 until you add the scope in your
          organization settings.{" "}
          <A href="https://wraps.dev/changelog/api-keys-need-a-scope-for-every-route">
            The new scopes
          </A>
        </P>
      </Panel>

      <Panel label="If you use reply threading">
        <P>
          CLI versions before v3.26.0 delete the reply signing secrets when they
          redeploy the email stack. Update the CLI everywhere it deploys, CI
          included, before your next deploy.{" "}
          <A href="https://wraps.dev/changelog/reply-threading-secrets-survive-redeploys">
            Steps to upgrade
          </A>
        </P>
      </Panel>

      <Panel label="If your templates use classes such as sm: or dark:">
        <P>
          With <Code>tailwindcss</Code> 4.3.3 or later, those classes could
          apply at every screen size and in both color modes. That is fixed, but
          templates you already published keep the old HTML until they are
          compiled again.{" "}
          <A href="https://wraps.dev/changelog/responsive-and-dark-mode-classes-apply-conditionally">
            How to fix a template
          </A>
        </P>
      </Panel>

      <Panel label="If you import contacts or set their topics">
        <P>
          Imports and bulk subscribes now skip anyone who unsubscribed from the
          topic. Two older cases need a check. Through December 30, an import
          that updated existing contacts, or a bulk subscribe, could put people
          back on a topic they had left. Through December 31, replacing a
          contact&rsquo;s topics over the API or MCP deleted the record for each
          topic you left out, so a later import could add those people back.
        </P>
        <P>
          If you did either, compare those topics with your own opt-out records
          before you send to them or import again.{" "}
          <A href="https://wraps.dev/changelog/imports-keep-topic-unsubscribes">
            What changed
          </A>
        </P>
      </Panel>

      <Rule />

      <Kicker>Agents</Kicker>

      <H2>Connect an agent with a URL and a key.</H2>

      <P>
        The Wraps MCP server is hosted now, at{" "}
        <Code>https://api.wraps.dev/mcp</Code>. Your agent gets contacts,
        segments, topics, templates, broadcasts, events, workflows, brand kits
        and inbound email. In Claude Code it is one command.
      </P>

      <Terminal
        lines={[
          {
            kind: "command",
            text: 'claude mcp add --transport http wraps-hosted https://api.wraps.dev/mcp --header "Authorization: Bearer $WRAPS_API_KEY"',
          },
        ]}
      />

      <P>
        The key&rsquo;s scopes decide what the agent can do, so give a read-only
        agent a read-only key. Tools that send or delete also need{" "}
        <Code>confirm: true</Code>. Later in the month it learned to read a
        broadcast&rsquo;s full content before sending it, search the send log,
        and list your domains and AWS accounts.
      </P>

      <P>
        It can&rsquo;t call <Code>send_email</Code>. That tool runs with your
        AWS credentials, so it stays in the local <Code>@wraps.dev/mcp</Code>{" "}
        server, which needs Node 22 now.
      </P>

      <SecondaryButton href="https://wraps.dev/docs/mcp-reference#hosted-mcp">
        Hosted MCP setup
      </SecondaryButton>

      <Rule />

      <Kicker>Broadcasts</Kicker>

      <H2>Skip a contact who is missing a required variable.</H2>

      <P>
        If a published React Email template requires a variable and a contact
        has no value for it, the broadcast or workflow now skips that contact.
        The broadcast page has a Skipped count and a tab that names who was
        skipped and which variable was missing.
      </P>

      <P>
        A variable is required when your template&rsquo;s <Code>Props</Code>{" "}
        type says so. Subject lines and the contact fields Wraps fills in
        itself, such as <Code>contactFirstName</Code>, aren&rsquo;t checked, so
        give those a fallback.{" "}
        <A href="https://wraps.dev/changelog/sends-skip-contacts-missing-a-required-variable">
          Which templates are checked
        </A>
      </P>

      <Rule />

      <Kicker>Also shipped</Kicker>

      <P>
        Creating an API key, inviting a teammate, and changing SSO, SCIM or your
        email address now ask you to verify it&rsquo;s you if you signed in more
        than 10 minutes ago. On the CLI, run <Code>wraps auth login</Code> and
        retry. Changing your password signs out your other sessions, the CLI
        included.
      </P>

      <Rule />

      <Kicker>2026</Kicker>

      <H2>The year by quarter.</H2>

      <P>
        <strong>January to March.</strong> Broadcasts, topics with double
        opt-in, the workflow builder, the CDK and Pulumi packages, and the Free
        plan. Then inbound email, event webhooks, workflows defined in code, and
        SMS for everyone.
      </P>

      <P>
        <strong>April to June.</strong> Okta SSO, SCIM, role-based permissions
        and signed reply threading. In May each sending domain could have its
        own configuration set, and the first <Code>@wraps.dev/mcp</Code> went to
        npm.
      </P>

      <P>
        <strong>July to September.</strong> Test sends, a list of which
        recipients failed and why, and a way to resume a stuck broadcast. In
        September you could request SES production access from the terminal.
      </P>

      <P>
        <strong>October to December.</strong> The Deliverability tab shows what
        is behind your bounces and complaints. Broadcasts came to the Free plan.
        Most of the rest went to agents: contacts, broadcasts, workflows and
        inbound email from the CLI and the API.
      </P>

      <Rule />

      <Kicker>Your AWS bill</Kicker>

      <H2>AWS changed the price of SES.</H2>

      <P>
        On July 21 AWS split SES into pricing plans. New accounts now start on
        Essentials at $0.16 per 1,000 emails. À la carte is still $0.10. The
        plan is set per account and per Region, and your bill doesn&rsquo;t
        point out the difference.
      </P>

      <Panel label="If you send through SES">
        <P>
          Run <Code>wraps email plan</Code>. It reads the plan in each Region
          you deployed to and names the cheaper one for your volume. It changes
          nothing unless you pass <Code>--set</Code>.
        </P>
      </Panel>

      <Terminal lines={[{ kind: "command", text: "wraps email plan" }]} />

      <Rule />

      <Kicker>Thank you</Kicker>

      <P>
        Three people outside Wraps landed code in the repo this year. feelepxyz
        opened inbound email to every region with an SES receiving endpoint,
        rallisf1 cleaned up the DNS blocklists we check against, and AlexikM
        made a dashboard test catch what it was missing. Thank you.
      </P>

      <Rule />

      <Kicker>Next</Kicker>

      <P>
        We&rsquo;re testing a visual template editor. Reply if you want to try
        it early.
      </P>

      <DarkCta
        ctaHref="https://wraps.dev/changelog"
        ctaText="Read the changelog"
        description="December's entries are at the top."
        title="Everything from 2026"
      />

      <Small>
        What should Wraps do in 2027 that it doesn&rsquo;t do today? Reply and
        tell me. I read every one. &mdash; Jarod
      </Small>
    </Shell>
  );
}
