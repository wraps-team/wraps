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

export const subject = "2026 at Wraps, in one email";
export const emailType = "marketing" as const;
export const previewText =
  "202 CLI releases, an AWS price change worth checking before your next bill, and the year's features by quarter.";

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

export default function YearInReview2026Email({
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

      <H1>202 CLI releases later.</H1>

      <P>
        Wraps started 2026 on CLI v1.6.3 and ended it on v3.26.1. In between
        came broadcasts, workflows, inbound email, and a way for your agent to
        work with all three. Here is the year by quarter, and one thing to check
        on your AWS bill.
      </P>

      <StatGrid
        stats={[
          { value: "202", label: "CLI releases in 2026" },
          { value: "29", label: "MCP server releases since May" },
          { value: "69", label: "docs pages, up from 12" },
        ]}
      />

      <Rule />

      <Kicker>January to March</Kicker>

      <H2>Campaigns, and mail coming in.</H2>

      <P>
        January brought broadcasts, topics with double opt-in, the workflow
        builder, the CDK and Pulumi packages, and the Free plan. February added
        inbound email: SES receives it in your AWS account, and your code gets
        an <Code>email.received</Code> event. Event webhooks and workflows
        defined in code came the same month, and SMS opened to everyone.
      </P>

      <Rule />

      <Kicker>April to June</Kicker>

      <H2>Teams, and threads that hold together.</H2>

      <P>
        Okta SSO, SCIM and role-based permissions arrived in April, next to
        signed reply threading, which ties an inbound reply to the conversation
        that started it. In May each sending domain could have its own
        configuration set, and the first <Code>@wraps.dev/mcp</Code> went to npm
        on the 21st.
      </P>

      <Rule />

      <Kicker>July to September</Kicker>

      <H2>AWS changed the price of SES.</H2>

      <P>
        On July 21 AWS split SES into pricing plans. New accounts now start on
        Essentials at $0.16 per 1,000 emails. À la carte is still $0.10. The
        plan is set per account and per Region, and your bill doesn&rsquo;t
        point out the difference.
      </P>

      <Panel label="If you do one thing from this email">
        <P>
          Run <Code>wraps email plan</Code>. It reads the plan in each Region
          you deployed to and names the cheaper one for your volume. It changes
          nothing unless you pass <Code>--set</Code>.
        </P>
      </Panel>

      <Terminal lines={[{ kind: "command", text: "wraps email plan" }]} />

      <P>
        The same quarter brought test sends, a list of which recipients failed
        and why, and a way to resume a stuck broadcast. In September you could
        request SES production access from the terminal, and add a sending
        domain and check its DNS from the dashboard.
      </P>

      <Rule />

      <Kicker>October to December</Kicker>

      <H2>Why it bounced, and agents that can help.</H2>

      <P>
        The Deliverability tab shows what is behind your bounces and complaints
        and lets you suppress the addresses. Broadcasts came to the Free plan.
        Most of the rest went to agents: contacts, broadcasts, workflows and
        inbound email from the CLI and the API, and since December an MCP
        endpoint you connect to with a URL and an API key.
      </P>

      <SecondaryButton href="https://wraps.dev/docs/mcp-reference#hosted-mcp">
        Connect an agent
      </SecondaryButton>

      <Rule />

      <Kicker>Thank you</Kicker>

      <P>
        Three people outside Wraps landed code in the repo this year. feelepxyz
        opened inbound email to every region with an SES receiving endpoint,
        rallisf1 cleaned up the DNS blocklists we check against, and AlexikM
        made a dashboard test catch what it was missing. Thank you.
      </P>

      <P>
        202 releases is a lot of upgrading, and two of them were major versions.
        If your CI still pins 1.x or 2.x, plan that upgrade for January.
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
        description="Every entry from 2026, newest first."
        title="The whole year"
      />

      <Small>
        What should Wraps do in 2027 that it doesn&rsquo;t do today? Reply and
        tell me. I read every one. &mdash; Jarod
      </Small>
    </Shell>
  );
}
