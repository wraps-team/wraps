import { createHash } from "node:crypto";
import { SESv2Client } from "@aws-sdk/client-sesv2";
import { toPlainText } from "@react-email/render";
import { auth } from "@wraps/auth";
import {
  awsAccount,
  db,
  findContactByEmailHash,
  organizationExtension,
  ownScope,
  template,
} from "@wraps/db";
import { resolveConfigurationSetName, sendEmail } from "@wraps/email-send";
import {
  buildSesRenderData,
  renderTemplateStrict,
  transformVariablesForSes,
} from "@wraps/template-render";
import { and, eq } from "drizzle-orm";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { requireRoutePermission } from "@/app/api/shared/route-permission";
import { getOrAssumeRole } from "@/lib/aws/credential-cache";
import { createRequestLogger } from "@/lib/logger";
import { getOrganizationWithMembership } from "@/lib/organization";
import {
  generatePreferencesUrl,
  generateUnsubscribeUrl,
} from "@/lib/unsubscribe-token";

type RouteContext = {
  params: Promise<{
    orgSlug: string;
    id: string;
  }>;
};

// POST /api/[orgSlug]/emails/templates/[id]/send-test - Send test email
export async function POST(request: Request, context: RouteContext) {
  try {
    const { orgSlug, id } = await context.params;

    // Authenticate user
    const session = await auth.api.getSession({
      headers: await headers(),
    });

    if (!session?.user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Verify organization membership
    const orgWithMembership = await getOrganizationWithMembership(
      orgSlug,
      session.user.id
    );

    if (!orgWithMembership) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const denied = requireRoutePermission(
      orgWithMembership.userRole,
      "broadcasts",
      ["send"]
    );
    if (denied) return denied;

    // Parse request body
    const body = await request.json();
    const {
      recipients,
      subject,
      testData = {},
      from,
    } = body as {
      recipients: string[];
      subject: string;
      testData?: Record<string, unknown>;
      from?: string;
    };

    // Validate required fields
    if (!recipients || recipients.length === 0) {
      return NextResponse.json(
        { error: "At least one recipient is required" },
        { status: 400 }
      );
    }

    if (!subject) {
      return NextResponse.json(
        { error: "Subject is required" },
        { status: 400 }
      );
    }

    // Validate email format for all recipients
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const invalidEmails = recipients.filter(
      (email: string) => !emailRegex.test(email)
    );
    if (invalidEmails.length > 0) {
      return NextResponse.json(
        { error: `Invalid email addresses: ${invalidEmails.join(", ")}` },
        { status: 400 }
      );
    }

    // Fetch template
    const templateData = await db.query.template.findFirst({
      where: and(
        eq(template.id, id),
        eq(template.organizationId, orgWithMembership.id)
      ),
    });

    if (!templateData) {
      return NextResponse.json(
        { error: "Template not found" },
        { status: 404 }
      );
    }

    // Merge template's test data with provided test data
    const mergedTestData: Record<string, unknown> = {
      ...((templateData.testData as Record<string, unknown>) || {}),
      ...testData,
    };

    const isMarketing = templateData.emailType === "marketing";
    const orgId = orgWithMembership.id;

    if (!templateData.compiledHtml) {
      return NextResponse.json(
        {
          error:
            "Template must be compiled before sending a test. Open it in the editor first.",
        },
        { status: 400 }
      );
    }

    const compiledHtml = templateData.compiledHtml;

    function renderForSend(data: Record<string, unknown>): {
      html: string;
      text: string;
      subject: string;
    } {
      // Use the canonical Wraps Handlebars renderer so test sends evaluate
      // the same block helpers ({{#if}}, {{#each}}, etc.) that SES would
      // evaluate at broadcast send time. Strict: a malformed template fails
      // the test send with a clear error instead of shipping raw {{...}} —
      // the whole point of a test send is to catch that before a broadcast.
      // Neither body nor subject is entity-escaped, matching SES — a test
      // send that escaped would misrepresent the broadcast it is testing.
      // transformVariablesForSes first for the same reason the batch sender
      // does it: stored templates hold authoring syntax ({{var|fallback}},
      // dotted paths) that Handlebars cannot parse on its own.
      const merged = buildSesRenderData(data);
      const html = renderTemplateStrict(
        transformVariablesForSes(compiledHtml),
        merged
      );
      return {
        html,
        text: toPlainText(html),
        subject: renderTemplateStrict(
          transformVariablesForSes(subject),
          merged
        ),
      };
    }

    // For marketing templates, look up an existing contact and generate
    // real unsubscribe/preference URLs. Returns null if the recipient
    // isn't an existing contact (no side-effect contact creation).
    async function getMarketingUrls(recipientEmail: string) {
      const emailHash = createHash("sha256")
        .update(recipientEmail.toLowerCase().trim())
        .digest("hex");

      const contactRecord = await findContactByEmailHash(
        emailHash,
        ownScope(orgId)
      );

      if (!contactRecord) {
        return null;
      }

      const [unsubscribeUrl, preferencesUrl] = await Promise.all([
        generateUnsubscribeUrl(contactRecord.id, orgId),
        generatePreferencesUrl(contactRecord.id, orgId),
      ]);

      return { unsubscribeUrl, preferencesUrl };
    }

    // Get the organization's AWS account
    const customerAwsAccount = await db.query.awsAccount.findFirst({
      where: eq(awsAccount.organizationId, orgId),
    });

    if (!customerAwsAccount) {
      return NextResponse.json(
        {
          error:
            "No AWS account connected. Please connect an AWS account first.",
        },
        { status: 400 }
      );
    }

    // Get credentials for the customer's AWS account
    const credentials = await getOrAssumeRole({
      roleArn: customerAwsAccount.roleArn,
      externalId: customerAwsAccount.externalId,
      region: customerAwsAccount.region,
    });

    // Use SESv2 directly (mirroring the broadcast batch-sender pipeline) so
    // test sends carry the same List-Unsubscribe headers, configuration set,
    // and EmailTags as production broadcasts. The SDK's `send()` is built on
    // SES v1 and can't attach custom headers without falling back to raw MIME.
    const sesClient = new SESv2Client({
      region: customerAwsAccount.region,
      credentials: {
        accessKeyId: credentials.accessKeyId,
        secretAccessKey: credentials.secretAccessKey,
        sessionToken: credentials.sessionToken,
      },
    });

    // Resolve sender from request body, then org defaults
    let senderEmail = from;
    let senderName: string | undefined;

    if (!senderEmail) {
      const orgExtension = await db.query.organizationExtension.findFirst({
        where: eq(organizationExtension.organizationId, orgId),
      });
      senderEmail = orgExtension?.defaultFrom ?? undefined;
      senderName = orgExtension?.defaultFromName ?? undefined;
    }

    if (!senderEmail) {
      return NextResponse.json(
        {
          error:
            "No sender email configured. Set a default sender in Settings > Sender Defaults, or provide a 'from' address.",
        },
        { status: 400 }
      );
    }

    // Send to each recipient (marketing URLs generated per-recipient)
    const warnings: string[] = [];
    const fromAddress = senderName
      ? `${senderName} <${senderEmail}>`
      : senderEmail;

    // Resolve the SES config set from the actual sender domain (config sets are
    // per-domain). Looks up a set discovery confirmed exists; never derives a
    // name that could hard-fail delivery.
    const configurationSetName = resolveConfigurationSetName({
      fromDomain: senderEmail.split("@").at(-1),
      storedConfigSetName: customerAwsAccount.features?.email?.configSetName,
      identities: customerAwsAccount.features?.email?.identities,
    });
    const results = await Promise.allSettled(
      recipients.map(async (recipient: string) => {
        const recipientData = { ...mergedTestData };
        let unsubscribeUrl: string | undefined;

        if (isMarketing) {
          const marketingUrls = await getMarketingUrls(recipient);
          if (marketingUrls) {
            recipientData.unsubscribeUrl = marketingUrls.unsubscribeUrl;
            recipientData.preferencesUrl = marketingUrls.preferencesUrl;
            unsubscribeUrl = marketingUrls.unsubscribeUrl;
          } else {
            warnings.push(
              `${recipient} is not an existing contact — unsubscribe and preference center links will not work in this test send.`
            );
          }
        }

        const {
          html,
          text,
          subject: renderedSubject,
        } = renderForSend(recipientData);

        const result = await sendEmail({
          client: sesClient,
          from: fromAddress,
          to: recipient,
          subject: renderedSubject,
          html,
          text,
          configurationSetName,
          marketing:
            isMarketing && unsubscribeUrl ? { unsubscribeUrl } : undefined,
          tags: [
            { name: "organizationId", value: orgId },
            { name: "templateId", value: id },
            { name: "source", value: "test" },
          ],
        });
        return { recipient, messageId: result.messageId };
      })
    );

    // Process results
    const successful: string[] = [];
    const failed: { recipient: string; error: string }[] = [];

    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      const recipient = recipients[i];

      if (result.status === "fulfilled") {
        successful.push(recipient);
      } else {
        failed.push({
          recipient,
          error: result.reason?.message || "Failed to send",
        });
      }
    }

    return NextResponse.json({
      success: failed.length === 0,
      sent: successful.length,
      failed: failed.length,
      warnings,
      details: {
        successful,
        failed,
      },
    });
  } catch (error) {
    const orgSlug = (await context.params).orgSlug;
    const log = createRequestLogger({
      path: "/api/[orgSlug]/emails/templates/[id]/send-test",
      method: "POST",
      orgSlug,
    });
    log.error({ err: error }, "Error sending test email");
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to send test email",
      },
      { status: 500 }
    );
  }
}
