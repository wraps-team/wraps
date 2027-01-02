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
  "December — three things to check, and Wraps over MCP with nothing to install";
export const emailType = "marketing" as const;
export const previewText =
  "API keys need a scope for every route now, event tracking included. Reply threading needs CLI v3.26.0. And an MCP client can connect with a URL and a key.";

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
        alt="A dark Wraps card reading: Wraps MCP, nothing to install. Point an MCP client at api.wraps.dev/mcp with a Wraps API key."
        height={240}
        src="https://wraps.dev/email/2026-12-hosted-mcp.png"
      />

      <H1>Three checks, then the new things.</H1>

      <P>
        December was 7 CLI releases, v3.22.1 through v3.26.1, and 7 releases of{" "}
        <Code>@wraps.dev/mcp</Code>. Three of the changes may need something
        from you, so those come first.
      </P>

      <StatGrid
        stats={[
          { value: "7", label: "CLI releases in December" },
          { value: "v3.26.1", label: "where the CLI landed" },
          { value: "v0.16.0", label: "where the MCP server landed" },
        ]}
      />

      <Rule />

      <Kicker>Check these first</Kicker>

      <H2>API keys, reply threading, responsive templates.</H2>

      <Panel label="If your app or agent uses an API key">
        <P>
          Every API route now needs a scope. That includes event tracking, which
          took any key when I wrote to you in November. It needs{" "}
          <Code>events:write</Code> now. Inbound email needs{" "}
          <Code>inbound:read</Code>, domains and account health need{" "}
          <Code>connections:read</Code>, connecting an AWS account needs{" "}
          <Code>connections:write</Code>, and agents need{" "}
          <Code>agents:read</Code> or <Code>agents:write</Code>.
        </P>
        <P>
          Full-access keys got all of these automatically. Read-only keys got
          the new read scopes, but not <Code>events:write</Code>, so a read-only
          key that tracks events now returns 403. Keys with a hand-picked list
          got nothing new. To fix either one, edit the key in your organization
          settings and add the scope.
        </P>
      </Panel>

      <Panel label="If you use reply threading">
        <P>
          Update the CLI to v3.26.0 or later everywhere it deploys, CI included,
          then run <Code>wraps email config</Code>, once per Region if you
          deploy to more than one. Older versions delete the reply signing
          secrets when they redeploy the email stack. The new one keeps them,
          and lets <Code>wraps-email-role</Code> read them. If your app sends
          with a role you manage yourself, add <Code>ssm:GetParameter</Code> by
          hand.
        </P>
        <P>
          If a secret is already gone, this creates a new one, and replies to
          addresses signed with the old one no longer verify.
        </P>
      </Panel>

      <Panel label="If your templates use classes such as sm: or dark:">
        <P>
          With <Code>tailwindcss</Code> 4.3.3 or later, those classes applied at
          every screen size and in both color modes. CLI v3.26.1 and the
          dashboard keep them conditional, but a template you already published
          keeps the old HTML until it is compiled again.
        </P>
        <P>
          In the dashboard, make a small edit to the source, save, then publish.
          Publishing without an edit sends the old HTML.
        </P>
        <P>
          From the CLI, update to v3.26.1 and run{" "}
          <Code>wraps email templates push</Code> with the template&rsquo;s slug
          and <Code>--force</Code>. This replaces the dashboard&rsquo;s version.
          If anyone edited the template there, pull first, and copy a changed
          subject, preview text, email type or variable into your file by hand,
          because a pull brings back only the source.
        </P>
      </Panel>

      <SecondaryButton href="https://wraps.dev/docs/guides/reply-threading">
        Reply threading guide
      </SecondaryButton>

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
        type says so. The subject line isn&rsquo;t checked, and neither are the
        contact fields Wraps fills in itself, such as{" "}
        <Code>contactFirstName</Code>, so give those a fallback. To keep sending
        without a required variable, make the prop optional, wrap it in an{" "}
        <Code>{"{{#if}}"}</Code> on its own name, or give it a fallback.
      </P>

      <P>
        Templates last compiled before early December aren&rsquo;t checked until
        you push them again, or edit, save and publish them in the dashboard.
      </P>

      <Rule />

      <Kicker>Also shipped</Kicker>

      <P>
        Unsubscribes now survive imports. Importing contacts with topics, bulk
        subscribing, or replacing a contact&rsquo;s topics over the API keeps
        the record of who opted out, and an import or bulk subscribe skips
        anyone with that record.
      </P>

      <P>
        Two older cases need a check. Before December 30, an import that updated
        existing contacts, or a bulk subscribe, could put people back on a topic
        they had left. Through December 31, replacing a contact&rsquo;s topics
        with <Code>PUT /v1/contacts/:id/topics</Code> deleted the record for
        each topic you left out, so your next import could still add those
        people back. If you did either, compare the topic with your own opt-out
        records before you import again.
      </P>

      <P>
        Creating an API key, inviting a teammate, and changing SSO, SCIM or your
        email address now ask you to verify it&rsquo;s you if you signed in more
        than 10 minutes ago. On the CLI, run <Code>wraps auth login</Code> and
        retry. Changing your password signs out your other sessions, the CLI
        included.
      </P>

      <P>
        Publishing from the dashboard or the API updates an SES template only if
        Wraps created it. If the name is already taken in your account, you get
        an error and your own template stays as it was.{" "}
        <Code>wraps email templates push</Code> doesn&rsquo;t check this yet: it
        updates whatever SES template has the slug&rsquo;s name.
      </P>

      <DarkCta
        ctaHref="https://wraps.dev/changelog"
        ctaText="Read the changelog"
        description="Seven new entries from December, plus hosted MCP."
        title="Everything from December"
      />

      <Small>
        If a key started returning 403 in December and the scope list
        doesn&rsquo;t explain it, reply with the route and I will look. &mdash;
        Jarod
      </Small>
    </Shell>
  );
}
