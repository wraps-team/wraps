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

export const subject =
  "December — four things to check, and Wraps over MCP with nothing to install";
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

      <H1>Four checks, then the new things.</H1>

      <P>
        December was 7 CLI releases, v3.22.1 through v3.26.1, and 7 releases of{" "}
        <Code>@wraps.dev/mcp</Code>. Four of the changes may need something from
        you, so those come first.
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

      <H2>Keys, reply threading, templates, unsubscribes.</H2>

      <Panel label="If your app or agent uses an API key">
        <P>
          Every API route now needs a scope. That includes event tracking, which
          took any key when I wrote to you in November and needs{" "}
          <Code>events:write</Code> now. Full-access keys are fine. A read-only
          key that tracks events gets a 403 until you add the scope in your
          organization settings.{" "}
          <A href="https://wraps.dev/changelog/api-keys-need-a-scope-for-every-route">
            Scopes by route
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

      <Panel label="If you import contacts or set their topics over the API">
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
