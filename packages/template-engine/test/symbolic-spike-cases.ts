// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the strings are template source.
// Hand-migrated corpus templates: the literal handlebars strings rewritten as
// JSX conditionals on props, for `symbolic.test.ts`. Each must compile in
// symbolic mode to what its original compiles to.
//
// A rewrite keeps the original split of children. React separates adjacent
// text children with `<!-- -->`, so a site written as one string stays one
// string (a template literal or a text conditional), and payment-failure's
// `{"{{#if invoiceUrl}}"}<Link/>…{"{{/if}}"}` becomes a fragment holding the
// same children.

/** `[find, replace]`, applied once each to the template's source. */
export type SpikeCase = {
  entry: string;
  edits: [find: string, replace: string][];
};

export const SPIKE_CASES: SpikeCase[] = [
  {
    entry: "templates/welcome-series-tips.tsx",
    edits: [
      [
        `          "{{#if firstName}}You've been poking around, {{firstName}}, so here are{{else}}Here are{{/if}}"`,
        `          firstName
            ? \`You've been poking around, \${firstName}, so here are\`
            : "Here are"`,
      ],
      [
        `export default function WelcomeSeriesTips({
`,
        `export default function WelcomeSeriesTips({
  firstName,
`,
      ],
    ],
  },
  {
    entry: "templates/activation-first-broadcast.tsx",
    edits: [
      [
        `"Your first email just landed in {{#if recipientCount}}{{recipientCount}} inboxes{{else}}your contacts' inboxes{{/if}}"`,
        `\`Your first email just landed in \${recipientCount ? \`\${recipientCount} inboxes\` : "your contacts' inboxes"}\``,
      ],
      [
        `"{{#if firstName}}Congrats {{firstName}}! You{{else}}Congrats! You{{/if}}"`,
        `firstName ? \`Congrats \${firstName}! You\` : "Congrats! You"`,
      ],
      [
        `"just sent {{#if templateName}}“{{templateName}}”{{else}}your first broadcast{{/if}} to {{#if recipientCount}}{{recipientCount}} contacts{{else}}your contacts{{/if}}. SES is processing"`,
        `\`just sent \${templateName ? \`“\${templateName}”\` : "your first broadcast"} to \${recipientCount ? \`\${recipientCount} contacts\` : "your contacts"}. SES is processing\``,
      ],
      [
        `"{{#if recipientCount}}{{recipientCount}}{{else}}—{{/if}}"`,
        `recipientCount || "—"`,
      ],
      [
        "FirstBroadcastEmail({ unsubscribeUrl }: Props)",
        "FirstBroadcastEmail({ unsubscribeUrl, firstName, templateName, recipientCount }: Props)",
      ],
    ],
  },
  {
    entry: "templates/payment-failure.tsx",
    edits: [
      [
        `{"{{#if name}}Hi {{name}}, we{{else}}We{{/if}}"}`,
        '{name ? `Hi ${name}, we` : "We"}',
      ],
      [`{"{{amount}}"}`, "{amount}"],
      [`{"{{organizationName}}"}`, "{organizationName}"],
      [`href="{{billingUrl}}"`, "href={billingUrl}"],
      [
        `                {"{{#if invoiceUrl}}"}
                <Link className="text-gray-400 underline" href="{{invoiceUrl}}">
                  View invoice on Stripe
                </Link>
                {" &bull; "}
                {"{{/if}}"}`,
        `                {invoiceUrl && (
                  <>
                    <Link className="text-gray-400 underline" href={invoiceUrl}>
                      View invoice on Stripe
                    </Link>
                    {" &bull; "}
                  </>
                )}`,
      ],
      [
        "PaymentFailure(_props: Props)",
        "PaymentFailure({ name, amount, organizationName, billingUrl, invoiceUrl }: Props)",
      ],
    ],
  },
];
