"use client";

import { Badge } from "@wraps/ui/components/ui/badge";
import { Button } from "@wraps/ui/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@wraps/ui/components/ui/card";
import { AlertTriangle, ArrowRight } from "lucide-react";
import Link from "next/link";
import { CopyForAIButton } from "@/components/docs/copy-for-ai-button";
import { SectionHeading } from "@/components/docs/section-heading";
import { DocsLayout } from "@/components/docs-layout";
import {
  CodeBlock,
  CodeBlockBody,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockFilename,
  CodeBlockFiles,
  CodeBlockHeader,
  CodeBlockItem,
} from "@/components/ui/shadcn-io/code-block";

const retryPatternCode = `import { WrapsEmail, SESError } from '@wraps.dev/email';

const email = new WrapsEmail();

async function sendWithRetry(params, maxRetries = 3) {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      return await email.send(params);
    } catch (error) {
      if (error instanceof SESError && error.retryable && attempt < maxRetries - 1) {
        await new Promise(r => setTimeout(r, Math.pow(2, attempt) * 1000));
        continue;
      }
      throw error;
    }
  }
}`;

const errorHandlingCode = `import { WrapsEmail, SESError, DynamoDBError, ValidationError } from '@wraps.dev/email';

const email = new WrapsEmail();

try {
  await email.send({
    from: 'hello@yourdomain.com',
    to: 'user@example.com',
    subject: 'Hello',
    html: '<p>Hello!</p>',
  });
} catch (error) {
  if (error instanceof ValidationError) {
    console.error('Invalid input:', error.field, error.message);
  } else if (error instanceof SESError) {
    console.error('SES error:', error.code, error.retryable);
  } else if (error instanceof DynamoDBError) {
    console.error('DynamoDB error:', error.code, error.retryable);
  }
}`;

const jsonErrorEnvelopeCode = `{
  "success": false,
  "command": "email.init",
  "error": {
    "code": "<error code — see below>",
    "message": "...",
    "suggestion": "...",
    "docsUrl": "https://wraps.dev/docs/..."
  }
}`;

// ============================================================================
// MARKDOWN CONTENT FOR AI COPY
// ============================================================================

type ErrorRow = { code: string; message: string; solution: string };
type ErrorSection = { id: string; title: string; rows: ErrorRow[] };

// Source of truth: the second argument to every `new WrapsError(...)` call
// across packages/cli/src, plus the UNKNOWN_ERROR JSON-mode fallback in
// handleCLIError (errors.ts:375). Re-extract with the CLI source if this
// page ever drifts — see baseline/cli-error-code-docs-parity.test.ts.
const CLI_ERROR_SECTIONS: ErrorSection[] = [
  {
    id: "credentials-session",
    title: "Credentials & Session",
    rows: [
      {
        code: "NO_AWS_CREDENTIALS",
        message: "AWS credentials not found",
        solution:
          "Set up AWS SSO (aws configure sso), IAM access keys (aws configure), environment variables, or AWS_PROFILE",
      },
      {
        code: "PROFILE_NOT_FOUND",
        message: 'AWS profile "<profile>" not found',
        solution:
          "List available profiles, or configure a new one: aws configure --profile <profile>",
      },
      {
        code: "CREDENTIALS_FILE_MISSING",
        message: "AWS credentials file not found",
        solution:
          "Set up AWS SSO, IAM access keys, environment variables, or AWS_PROFILE",
      },
      {
        code: "ACCESS_KEY_INVALID",
        message: "AWS access key is invalid or has been deactivated",
        solution:
          "Check the IAM console, run aws configure, or generate new access keys",
      },
      {
        code: "SESSION_TOKEN_EXPIRED",
        message: "AWS session token has expired",
        solution:
          "SSO users: aws sso login. Assumed roles: re-run your assume-role command",
      },
      {
        code: "SSO_SESSION_EXPIRED",
        message: 'AWS SSO session has expired for profile "<profile>"',
        solution: "Run aws sso login --profile <profile>",
      },
      {
        code: "NOT_AUTHENTICATED",
        message: "Not authenticated to Wraps Platform",
        solution: "Run wraps auth login, or provide --token / WRAPS_API_KEY",
      },
      {
        code: "ORG_NOT_FOUND",
        message: "Could not determine organization",
        solution: "Pass --org, or sign in first: wraps auth login",
      },
    ],
  },
  {
    id: "iam-permissions",
    title: "IAM & Permissions",
    rows: [
      {
        code: "IAM_PERMISSION_DENIED",
        message: "Permission denied: <action> on <resource>",
        solution:
          "Your credentials lack the permission. List the permissions Wraps needs (JSON to read, not a policy to paste): wraps permissions --json",
      },
      {
        code: "SES_PERMISSION_DENIED",
        message: "SES permission denied: <action>",
        solution:
          "Your IAM user/role needs the ses:<action> permission. List the SES permissions Wraps needs (JSON to read, not a policy to paste): wraps permissions --service email --json",
      },
      {
        code: "DYNAMODB_PERMISSION_DENIED",
        message: "DynamoDB permission denied",
        solution: "Needs CreateTable, DeleteTable, DescribeTable, UpdateTable",
      },
      {
        code: "LAMBDA_PERMISSION_DENIED",
        message: "Lambda permission denied",
        solution:
          "Needs CreateFunction, UpdateFunctionCode, DeleteFunction, or, for inbound reprocess, InvokeFunction on wraps-inbound-email-processor",
      },
      {
        code: "EVENTBRIDGE_PERMISSION_DENIED",
        message: "EventBridge permission denied",
        solution: "Needs PutRule, PutTargets, DeleteRule",
      },
      {
        code: "SQS_PERMISSION_DENIED",
        message: "SQS permission denied",
        solution:
          "Needs CreateQueue, DeleteQueue, GetQueueAttributes, or, for inbound reprocess, ReceiveMessage and DeleteMessage on wraps-inbound-events-dlq",
      },
      {
        code: "CLOUDWATCH_LOGS_PERMISSION_DENIED",
        message: "CloudWatch Logs permission denied",
        solution:
          "Needs logs:DescribeLogGroups, logs:FilterLogEvents, logs:StartLiveTail",
      },
      {
        code: "ROUTE53_PERMISSION_DENIED",
        message: "Route53 permission denied",
        solution:
          "Needs ChangeResourceRecordSets, ListHostedZones (optional — add DNS records manually instead)",
      },
      {
        code: "IAM_ENTITY_NOT_FOUND",
        message: "IAM entity not found",
        solution: "Run wraps platform connect",
      },
      {
        code: "POLICY_DIR_WRITE_FAILED",
        message: "Could not write <dir>/wraps-deployer-<n>.json: <detail>",
        solution:
          "Raised by wraps permissions --policy-dir when the folder can't be created, written or listed, a wraps-deployer-<n>.json in it is a symlink, or an old file can't be checked or removed. Old wraps-deployer-<n>.json files are removed only after every new one is written, so a failed write removes nothing. After the writes, every old file is attempted: if any can't be checked or removed, the message names each one it couldn't remove and each one it removed. Delete the ones it couldn't remove yourself, don't create IAM policies from them, and detach and delete the IAM policies named after every file the message lists. If the folder can't be listed, the message names no files: delete any wraps-deployer-<n>.json numbered above the new count yourself, and detach and delete any IAM policies named after them. Otherwise fix the folder and re-run.",
      },
      {
        code: "POLICY_SPLIT_FAILED",
        message:
          'Duplicate IAM statement Sid "<sid>", or IAM statement "<sid>" alone is over the 6144-character managed policy limit',
        solution:
          "Raised by wraps permissions when the CLI's own deployer policy can't be split into managed policies. It's a bug in the CLI, not in your setup: report it with the command you ran (wraps support).",
      },
    ],
  },
  {
    id: "region-aws-limits",
    title: "Region & AWS Limits",
    rows: [
      {
        code: "INVALID_REGION",
        message: "Invalid AWS region: <region>",
        solution:
          "Use a valid AWS region like us-east-1, eu-west-1, ap-southeast-1",
      },
      {
        code: "REGION_REQUIRED",
        message: "Region is required and could not be determined",
        solution: "Pass --region or set AWS_REGION",
      },
      {
        code: "REGION_REQUIRED_FOR_SET",
        message: "Could not determine which Region to change",
        solution: "Pass --region <r> with the Region you want to change",
      },
      {
        code: "AWS_THROTTLED",
        message: "AWS request was throttled",
        solution:
          "Wait and retry. Request a quota increase if this happens repeatedly",
      },
      {
        code: "AWS_LIMIT_EXCEEDED",
        message: "AWS service limit exceeded",
        solution: "Request a quota increase in Service Quotas",
      },
    ],
  },
  {
    id: "stack-deployment",
    title: "Stack & Deployment",
    rows: [
      {
        code: "NO_STACK",
        message: "No Wraps infrastructure found in this AWS account",
        solution: "Run wraps email init",
      },
      {
        code: "STACK_EXISTS",
        message: 'Stack "<stackName>" already exists',
        solution:
          "To update: wraps email upgrade. To remove: wraps destroy --stack <stackName>",
      },
      {
        code: "STACK_LOCKED",
        message: "The Pulumi stack is locked from a previous run",
        solution:
          "Remove ~/.wraps/pulumi/.pulumi/locks (local), or delete the lock object under .pulumi/locks/ in your wraps-state-* bucket (S3)",
      },
      {
        code: "PENDING_OPERATIONS",
        message:
          "The Pulumi stack has unresolved operations from a previous deployment",
        solution:
          "Run pulumi refresh to reconcile state, or pulumi stack export to inspect it. If a deployment is genuinely still running elsewhere, wait for it instead.",
      },
      {
        code: "PULUMI_ERROR",
        message: "Infrastructure deployment failed: <message>",
        solution:
          "The message above is Pulumi's own output. Re-run the command if it looks transient; see the troubleshooting guide if it persists.",
      },
      {
        code: "PULUMI_NOT_INSTALLED",
        message: "Pulumi CLI is not installed",
        solution:
          "Install via brew/curl/choco, or download from pulumi.com/docs/install",
      },
      {
        code: "RESOURCE_CONFLICT",
        message: "Resource already exists: <resourceName>",
        solution:
          "Diagnose first: wraps email doctor. Only run --cleanup if it lists orphaned resources.",
      },
      {
        code: "S3_STATE_BUCKET_CREATION_FAILED",
        message: "Failed to create S3 state bucket: <bucketName>",
        solution:
          "Ensure s3:CreateBucket, s3:PutBucketEncryption, s3:PutBucketVersioning, or export WRAPS_LOCAL_ONLY=1",
      },
      {
        code: "S3_STATE_ACCESS_DENIED",
        message: "Access denied to S3 state bucket",
        solution:
          "Ensure s3:GetObject, s3:PutObject, s3:ListBucket on wraps-state-*, or export WRAPS_LOCAL_ONLY=1",
      },
      {
        code: "STATE_MIGRATION_FAILED",
        message: "Failed to migrate Pulumi state to S3",
        solution:
          "Local state is still intact. export WRAPS_LOCAL_ONLY=1 to skip migration",
      },
      {
        code: "STATE_BACKEND_UNREACHABLE",
        message:
          "Wraps won't remove infrastructure using local state while the S3 state backend is unreachable",
        solution:
          "Fix S3 access to wraps-state-<account>-<region>. Local state is stale after migration; set WRAPS_LOCAL_ONLY=1 for that one run, only if state was never migrated",
      },
      {
        code: "PULUMI_PROJECT_MISMATCH",
        message:
          "This machine's Pulumi project (<name>) doesn't match this account's (<name>)",
        solution:
          "Edit name in this machine's Pulumi project file to the project the error names. See Pulumi project mismatch or split (#pulumi-project-mismatch-or-split)",
      },
      {
        code: "STACK_PROJECT_CONFLICT",
        message: "Wraps state for this account is split across Pulumi projects",
        solution:
          "Don't deploy or destroy this account; back up the state and contact support. See Pulumi project mismatch or split (#pulumi-project-mismatch-or-split)",
      },
      {
        code: "STATE_BACKEND_LIST_FAILED",
        message:
          "Wraps couldn't list or read the state bucket to check this machine's Pulumi project",
        solution:
          "Run the same command again; for AccessDenied grant s3:ListBucket and s3:GetObject on wraps-state-*. See #pulumi-project-mismatch-or-split",
      },
      {
        code: "SELFHOST_NO_LOG_GROUPS",
        message: "No self-hosted log groups found in <region>",
        solution: "Check wraps selfhost status, or target a different region",
      },
      {
        code: "SELFHOST_NO_LOG_GROUPS_FOR_SOURCE",
        message: "No <source> log groups in this deployment",
        solution: "Drop the filter: wraps selfhost logs",
      },
      {
        code: "LAMBDA_FUNCTION_NOT_FOUND",
        message: "Agent enforcer Lambda not found",
        solution: "Deploy it: wraps email agent create",
      },
      {
        code: "DYNAMODB_TABLE_NOT_FOUND",
        message: "Agent policy table not found",
        solution: "Deploy it: wraps email agent create",
      },
    ],
  },
  {
    id: "email-ses",
    title: "Email / SES",
    rows: [
      {
        code: "SES_MESSAGE_REJECTED",
        message: "SES rejected the message: <detail>",
        solution:
          "Sandbox with unverified recipient, unverified sender identity, or receiving-only domain. Check wraps email status / wraps email doctor",
      },
      {
        code: "SES_MAIL_FROM_NOT_VERIFIED",
        message: "SES MAIL FROM domain is not verified: <detail>",
        solution: "Check DNS records: wraps email verify",
      },
      {
        code: "SES_ACCOUNT_SENDING_PAUSED",
        message: "SES account-level sending is paused",
        solution: "Check the SES console Reputation Dashboard",
      },
      {
        code: "SES_CONFIG_SET_SENDING_PAUSED",
        message: "SES configuration set sending is paused",
        solution:
          "Resume it in the SES console, or send without that configuration set",
      },
      {
        code: "SES_CONFIG_SET_MISSING",
        message: "SES configuration set does not exist: <detail>",
        solution:
          "Create it in the SES console, switch regions, or remove ConfigurationSetName",
      },
      {
        code: "EVENT_DESTINATION_NOT_FOUND",
        message: "Event destination not found for <domain>",
        solution: "Run wraps email upgrade",
      },
      {
        code: "INVALID_EVENT_DESTINATION",
        message:
          "Event destination for <domain> is not an EventBridge destination",
        solution: "Run wraps email upgrade",
      },
      {
        code: "EVENT_TYPES_MISSING_SUPPRESSION_EVENTS",
        message:
          "eventTracking.events is missing required event type(s): <missing>",
        solution:
          "BOUNCE and COMPLAINT must always be included in eventTracking.events",
      },
      {
        code: "INVALID_SES_PRICING_PLAN",
        message: "No pricing plan specified",
        solution: "Pass --set with one of the valid pricing plans",
      },
      {
        code: "SES_PRICING_PLAN_CHANGE_REJECTED",
        message: "SES rejected the pricing plan change: <detail>",
        solution: "Check the current plan: wraps email plan",
      },
      {
        code: "SES_VDM_CHANGE_REJECTED",
        message: "SES rejected the VDM change: <detail>",
        solution: "Check the current state: wraps email vdm",
      },
      {
        code: "INVALID_VALIDATION_THRESHOLD",
        message: "Invalid validation threshold: <detail>",
        solution: "Valid values: medium, high, managed",
      },
      {
        code: "SUPPRESSION_OPTIONS_MISSING",
        message:
          "Configuration set <name> has no suppression options, so Auto Validation cannot be added without changing its suppression behaviour",
        solution:
          "Set suppression explicitly first: wraps email domains config --suppress-bounce --suppress-complaint",
      },
      {
        code: "CONFLICTING_VDM_FLAGS",
        message: "Pass either --enable or --disable, not both",
        solution: "Use one of the two flags",
      },
      {
        code: "SENDING_POOL_CONFLICT",
        message:
          'The configuration set already sends through dedicated IP pool "<pool>"',
        solution:
          "Wraps will not replace a pool it did not attach. Detach it in the SES console or leave managed dedicated IPs off.",
      },
      {
        code: "MANAGED_POOL_NAME_TAKEN",
        message:
          'A STANDARD dedicated IP pool named "wraps-email-managed" already exists',
        solution:
          "Wraps will not convert it (MANAGED is irreversible). Rename or delete that pool, then retry.",
      },
      {
        code: "MANAGED_DEDICATED_IPS_UNAVAILABLE",
        message:
          "Managed dedicated IPs are unavailable on your SES plan: <reason>",
        solution: "Check your current SES pricing plan: wraps email plan",
      },
      {
        code: "PRODUCTION_ACCESS_PENDING",
        message:
          "A production access request is already under review for this account",
        solution:
          "Wait for AWS to finish the current review before submitting another. Run wraps email production-access to see its status.",
      },
      {
        code: "PRODUCTION_ACCESS_REJECTED",
        message: "AWS rejected the request: <detail>",
        solution:
          "Check the website URL (must be a full https:// URL) and contact addresses, then retry.",
      },
      {
        code: "PRODUCTION_ACCESS_ALREADY_ENABLED",
        message:
          "Production access is already enabled for this account in <region>",
        solution:
          "Nothing to do — run wraps email production-access to confirm",
      },
      {
        code: "INVALID_WEBSITE_URL",
        message: "Invalid --website: <value>",
        solution:
          "Pass a full URL starting with http:// or https://, up to 1000 characters",
      },
      {
        code: "INVALID_MAIL_TYPE",
        message: "Invalid --mail-type: <value>",
        solution: "Valid values: transactional, marketing",
      },
      {
        code: "INVALID_CONTACT_EMAIL",
        message: "Invalid contact email: <value>",
        solution:
          "Pass valid email addresses, comma-separated, via --contact (max 4)",
      },
      {
        code: "TENANTS_ATTACHED",
        message:
          "SES tenants still use this email setup (or: what this command deletes): <resource> is used by <tenants>. Nothing was deleted.",
        solution:
          "Delete these tenants first, or remove the association in the SES console, then run the command again. Nothing was deleted, and --force doesn't skip this check.",
      },
      {
        code: "TENANT_CHECK_FAILED",
        message:
          "Could not check for SES tenants. Nothing was deleted. Run the command again.",
        solution:
          "SES couldn't be reached, throttled the check, failed or timed out. Run the command again.",
      },
    ],
  },
  {
    id: "tracking-domains",
    title: "Tracking Domains",
    rows: [
      {
        code: "INVALID_TRACKING_DOMAIN",
        message: "Invalid --tracking-domain: <problem>",
        solution:
          "A tracking domain must be a hostname under the sending domain, e.g. track.news.example.com for news.example.com",
      },
      {
        code: "PRIMARY_TRACKING_DOMAIN_MANAGED_BY_PULUMI",
        message:
          "<domain> is the primary domain — its tracking domain is managed by wraps email upgrade",
        solution:
          'Run wraps email upgrade and choose "tracking". domains config sets tracking domains on additional domains only.',
      },
      {
        code: "TRACKING_DOMAIN_REQUIRED",
        message: "<domain> has no tracking domain yet",
        solution:
          "Set one before enabling HTTPS: wraps email domains config --domain <domain> --tracking-domain <host>",
      },
      {
        code: "PRIMARY_TRACKING_HTTPS_MANAGED_BY_PULUMI",
        message:
          "<domain> is the primary domain — its HTTPS tracking is managed by wraps email upgrade",
        solution: 'Run wraps email upgrade and choose "tracking"',
      },
      {
        code: "TRACKING_HTTPS_PROVISION_FAILED",
        message: "Failed to provision HTTPS for tracking domain: <detail>",
        solution:
          "Usually the ACM certificate is not ISSUED yet (validation takes 5-30 minutes), the tracking domain is already claimed by another CloudFront distribution, or the account lacks acm:RequestCertificate / cloudfront:CreateDistributionWithTags. Retry with wraps email domains config --domain <domain> --tracking-https.",
      },
    ],
  },
  {
    id: "inbound-email",
    title: "Inbound Email",
    rows: [
      {
        code: "INVALID_FLAG_USAGE",
        message: "--root and --subdomain cannot be used together",
        solution:
          "Also raised for an unexpected argument, such as a value after a flag that takes none (--root wraps.dev). Use --domain for the parent domain or --subdomain <label> for the label.",
      },
      {
        code: "INBOUND_NOT_DEPLOYED",
        message: "Inbound email is not deployed in <region>",
        solution:
          "Raised by wraps email inbound reprocess when the dead-letter queue or the processor Lambda is missing. Run wraps email inbound init in that region, or pass --region for the region where inbound is deployed.",
      },
      {
        code: "INBOUND_REGION_NOT_SUPPORTED",
        message: "SES email receiving is not supported in <region>",
        solution:
          "Deploy in a region with an SES email receiving endpoint, such as us-east-1, eu-west-1, or eu-central-1",
      },
      {
        code: "INBOUND_REQUIRES_OUTBOUND",
        message: "Inbound email requires outbound email infrastructure",
        solution: "Run wraps email init, then wraps email inbound init",
      },
      {
        code: "RECEIPT_RULE_SET_CONFLICT",
        message:
          "Receipt rule set <name> is active in <region>; activating wraps-inbound-rules would deactivate it",
        solution:
          "SES allows one active receipt rule set per region, so activating wraps-inbound-rules deactivates <name> and its rules stop applying to incoming mail. wraps email inbound init, inbound add and reply init ask first, including when the active set can't be read (e.g. AccessDenied). When they can't ask (--yes; or, for inbound add and reply init, --json or no terminal; inbound init without --yes stops earlier with NON_INTERACTIVE_INPUT) and --replace-active-rule-set was not passed, they raise this before changing anything. Answer yes, or pass the flag, only after the AWS account owner agrees. If the active set changed during the run, they raise it at activation instead: by then the stack, rule set and rule may already be in place but inactive, and the error says what is in place and prints a wraps email inbound init command with your saved domain that asks again from a terminal (run unattended, inbound init needs both --yes and --replace-active-rule-set).",
      },
      {
        code: "INBOUND_MX_CONFLICT",
        message: "<domain> already has mail routed to it",
        solution:
          "Pick a subdomain with no existing MX record, e.g. wraps email inbound add --subdomain support. Or run interactively (without --yes) to confirm and proceed anyway.",
      },
      {
        code: "INBOUND_TEST_SEND_FAILED",
        message: "Failed to send inbound test email to <recipient>",
        solution: "Check wraps email status / wraps email doctor",
      },
      {
        code: "INBOUND_TEST_MAIL_FROM_NOT_VERIFIED",
        message: "Custom MAIL FROM domain is not verified for <domain>",
        solution: "Verify DNS records: wraps email verify",
      },
      {
        code: "INBOUND_TEST_MESSAGE_REJECTED",
        message: "SES rejected the inbound test send: <message>",
        solution:
          "Sandbox with unverified recipient, unverified sender domain, or receiving-only domain. Check wraps email status / doctor",
      },
      {
        code: "INBOUND_TEST_SENDING_PAUSED",
        message: "SES sending is paused for this account",
        solution: "Check the SES console Reputation Dashboard",
      },
      {
        code: "INBOUND_TEST_PERMISSION_DENIED",
        message: "IAM permission denied: ses:SendEmail in <region>",
        solution: "wraps permissions --service email --json",
      },
      {
        code: "INBOUND_TRIGGER_SWITCH_FAILED",
        message:
          "Inbound trigger switch did not finish. Stopped at step <n> (<state>). Cause: <message>",
        solution:
          "Fix the cause, then run wraps email upgrade --action redeploy --region <region> --yes to finish the switch (add --preview first to see the stack changes). Mail keeps one live trigger at every step, and what the command saved before the switch stays saved.",
      },
      {
        code: "RECEIPT_RULE_DELETE_FAILED",
        message:
          "Could not delete the SES receipt rule wraps-inbound-catch-all or rule set wraps-inbound-rules: <message>. The email stack was not destroyed; the receipt rule or rule set may already be deleted or deactivated.",
        solution:
          "On AccessDenied, grant ses:DeleteReceiptRule, ses:DeleteReceiptRuleSet and ses:SetActiveReceiptRuleSet (wraps permissions --service email --json). Otherwise fix the SES error shown (or retry after throttling). Then run wraps email destroy again.",
      },
    ],
  },
  {
    id: "reply-threading",
    title: "Reply Threading",
    rows: [
      {
        code: "REPLY_SECRET_PARAMETER_MISSING",
        message:
          "SSM parameter for <domain> was not created, or SSM parameter <name> not found",
        solution:
          "The signing secret isn't in SSM. Run the command the error prints: wraps email config creates a new secret, and wraps email reply init --domain <domain> finishes a setup that stopped partway. Reply addresses signed with a deleted secret stop verifying.",
      },
      {
        code: "REPLY_SECRET_UNMANAGED",
        message:
          "A reply-threading secret exists in SSM, but the email stack doesn't manage it",
        solution:
          "The deploy stopped to protect a signing key that may be in use. A deploy takes over an existing secret, but it couldn't read this one. Allow ssm:GetParameter on it for the AWS identity that deploys (and kms:Decrypt if it uses your own KMS key; wraps-email-role and wraps-inbound-lambda-role need it too, because they read the secret later), then deploy again. If the identity already has the permission, the read failed for another reason, such as throttling: deploy again.",
      },
      {
        code: "REPLY_SECRET_INVALID",
        message:
          "The SSM parameter <name> doesn't hold a reply-threading secret",
        solution:
          "The deploy stopped and left the parameter as it is. Find out what wrote the value first: the error prints a command that shows when it was changed and by whom. If the parameter held a signing key before, put that value back. Otherwise write a new key with wraps email reply rotate --domain <domain>, then deploy again. If wraps email reply init stopped here, run it again to finish the setup: it keeps the new key.",
      },
      {
        code: "REPLY_DOMAIN_NAME_CLASH",
        message:
          "Reply threading can't be enabled for both <target> and <other>",
        solution:
          "The names differ only in dots and dashes, and the stack can hold one of them. If the other one is enabled: wraps email reply destroy --domain <other>",
      },
      {
        code: "REPLY_REQUIRES_INBOUND",
        message: "Reply threading requires inbound email infrastructure",
        solution: "Deploy inbound first: wraps email inbound init",
      },
      {
        code: "REPLY_NO_INBOUND_DOMAINS",
        message: "No inbound domains configured",
        solution: "Add one: wraps email inbound add --domain yourapp.com",
      },
      {
        code: "REPLY_INBOUND_DOMAIN_NOT_FOUND",
        message: "Domain <target> is not configured for inbound email",
        solution: "Add it to inbound first: wraps email inbound add <target>",
      },
      {
        code: "REPLY_ALREADY_ENABLED",
        message: "Reply threading is already enabled for <target>",
        solution:
          "To rotate the signing secret: wraps email reply rotate --domain <target>",
      },
      {
        code: "REPLY_MISSING_DOMAIN",
        message: "Specify a domain or use --all",
        solution: "wraps email reply init --domain yourapp.com, or --all",
      },
      {
        code: "REPLY_ROTATE_MISSING_DOMAIN",
        message: "--domain is required for rotate",
        solution: "wraps email reply rotate --domain yourapp.com",
      },
      {
        code: "REPLY_NOT_ENABLED",
        message: "Reply threading is not enabled",
        solution:
          "Enable it first: wraps email reply init --domain yourapp.com",
      },
      {
        code: "REPLY_DOMAIN_NOT_ENABLED",
        message: "Reply threading is not enabled for <domain>",
        solution: "Enable it first: wraps email reply init --domain <domain>",
      },
      {
        code: "REPLY_DESTROY_MISSING_DOMAIN",
        message: "Specify a domain or use --all",
        solution: "wraps email reply destroy --domain yourapp.com, or --all",
      },
      {
        code: "REPLY_DECODE_MISSING_ADDRESS",
        message: "Usage: wraps email reply decode <token>@r.mail.yourapp.com",
        solution: "Provide a signed reply address",
      },
      {
        code: "REPLY_DECODE_MALFORMED_ADDRESS",
        message: "Address must be in the form <token>@r.mail.example.com",
        solution: "Pass a full signed reply address",
      },
    ],
  },
  {
    id: "sms-errors",
    title: "SMS",
    rows: [
      {
        code: "SMS_NOT_CONFIGURED",
        message: "SMS infrastructure not found",
        solution: "Run wraps sms init",
      },
      {
        code: "SMS_PHONE_NOT_VERIFIED",
        message: "Phone number registration not complete",
        solution:
          "Toll-free numbers require registration (15+ days). Check status in the AWS console",
      },
      {
        code: "SMS_OPTED_OUT",
        message: "Destination number <phoneNumber> has opted out",
        solution: "The recipient can opt back in by texting START",
      },
      {
        code: "SMS_SPENDING_LIMIT",
        message: "AWS SMS spending limit reached",
        solution: "Request a spending limit increase in the AWS console",
      },
      {
        code: "SMS_INVALID_PHONE_NUMBER",
        message: "Invalid phone number format: <phoneNumber>",
        solution: "Use E.164 format, e.g. +14155551234",
      },
      {
        code: "SMS_INVALID_COUNTRIES",
        message: "Invalid --countries value: <raw>",
        solution:
          "Comma-separated ISO 3166-1 alpha-2 codes, e.g. --countries US,CA,GB",
      },
      {
        code: "SMS_INVALID_VOLUME",
        message: "Invalid --volume value: <raw>",
        solution: "Positive whole number of messages per month",
      },
      {
        code: "SMS_SIMULATOR_LIMIT",
        message: "Simulator daily message limit reached (100 messages)",
        solution: "Upgrade: wraps sms upgrade --phone-type toll-free",
      },
    ],
  },
  {
    id: "smtp-errors",
    title: "SMTP",
    rows: [
      {
        code: "SMTP_CREDENTIALS_NOT_FOUND",
        message: "SMTP credentials not found",
        solution: 'wraps email upgrade and select "Enable SMTP credentials"',
      },
      {
        code: "SMTP_REQUIRES_SENDING",
        message: "SMTP credentials require email sending to be enabled",
        solution: 'wraps email upgrade and select "Custom configuration"',
      },
    ],
  },
  {
    id: "templates-config",
    title: "Templates & Config",
    rows: [
      {
        code: "WRAPS_CONFIG_NOT_FOUND",
        message: "wraps/wraps.config.ts not found",
        solution: "Initialize templates first: wraps email templates init",
      },
      {
        code: "TEMPLATE_COMPILATION_FAILED",
        message: 'Failed to compile template "<name>": <error>',
        solution: "Check your template for syntax errors and valid imports",
      },
      {
        code: "TEMPLATE_PUSH_FAILED",
        message: 'Failed to push template "<name>": <error>',
        solution: "Check your API key and network connection",
      },
      {
        code: "TEMPLATES_DIR_EXISTS",
        message: "wraps/ directory already exists",
        solution:
          "Use --force to overwrite: wraps email templates init --force",
      },
      {
        code: "NOT_AVAILABLE",
        message:
          "Migrating template variables is not available for this account",
        solution:
          "Raised by wraps email templates migrate-variables. If you belong to several organizations, check org in wraps/wraps.config.ts; an API key uses its own organization. If you set WRAPS_API_URL or run your own API, check the address and that its version has this command",
      },
      {
        code: "MIGRATION_INCOMPLETE",
        message: "<n> file(s) could not be migrated",
        solution:
          "Read each file's reason in the output (error in data.files with --json)",
      },
      {
        code: "UNSUPPORTED_TEMPLATES_DIR",
        message: 'A templatesDir other than "./templates" isn\'t supported',
        solution:
          'wraps email templates migrate-variables needs templatesDir to be "./templates" in wraps/wraps.config.ts',
      },
      {
        code: "IMPORTS_UNREADABLE",
        message:
          "The imports can't be relied on: a file won't bundle, imports by the project's own package name or by a path built from a variable, two names differ only in case, or package.json can't be read",
        solution:
          "Fix what the message names: the imports or syntax errors, a literal relative path for each import, rename one of the two, or fix package.json. Then run wraps email templates migrate-variables again",
      },
      {
        code: "LIBRARY_CONFLICT",
        message: "<path> was changed since your last push or pull",
        solution:
          "Run wraps email templates pull --dry-run to see which local files have edits, or replace the server's copy with wraps email templates push <slug> --force on one template that imports it, which also overwrites that template and the other files it imports",
      },
      {
        code: "LIBRARY_NOT_AUTHENTICATED",
        message:
          "The API rejected your sign-in (401) for a shared template file",
        solution: "Run wraps auth login, or pass a valid key with --token",
      },
      {
        code: "LIBRARY_FORBIDDEN",
        message: "You are not allowed to read or write templates (403)",
        solution: "Use a session or API key with template access",
      },
      {
        code: "LIBRARY_NOT_FOUND",
        message: "The server has no template library (404)",
        solution: "Run the command again",
      },
      {
        code: "LIBRARY_RATE_LIMITED",
        message: "Too many requests (429), still refused after waiting",
        solution: "Wait a minute, then retry",
      },
      {
        code: "LIBRARY_SERVER_ERROR",
        message:
          "The server failed while reading or writing a shared template file",
        solution:
          "Run the command again; the next push retries a failed upload",
      },
      {
        code: "LIBRARY_NO_RESPONSE",
        message: "No response from the API for a shared template file",
        solution: "Check your network connection, then retry",
      },
      {
        code: "LIBRARY_REFUSED",
        message: "The API refused a shared template file",
        solution: "Fix what the message names, then retry",
      },
    ],
  },
  {
    id: "cli-usage-automation",
    title: "CLI Usage & Automation",
    rows: [
      {
        code: "FORBIDDEN",
        message: "The API refused the request as not permitted (403)",
        solution:
          "Check that your role or API key scopes include the permission the command needs. Reading templates needs the API key scope campaigns:read",
      },
      {
        code: "RATE_LIMITED",
        message: "Too many requests (429)",
        solution: "Wait a minute, then run the command again",
      },
      {
        code: "NETWORK_ERROR",
        message: "Could not reach the Wraps API",
        solution:
          "Check your network connection and WRAPS_API_URL, then run the command again",
      },
      {
        code: "SERVER_ERROR",
        message: "The Wraps API failed with a server error",
        solution: "Run the command again. If it keeps failing, contact support",
      },
      {
        code: "API_ERROR",
        message:
          "The Wraps API refused the request, or sent a response the CLI could not read",
        solution:
          "Update the CLI and run the command again. If it keeps failing, contact support",
      },
      {
        code: "NON_INTERACTIVE_INPUT",
        message: "<what> is required in non-interactive mode",
        solution: "Pass the required flag, or run in an interactive terminal",
      },
      {
        code: "UNKNOWN_COMMAND",
        message: "Unknown <command kind>: <what was typed>",
        solution:
          "Run wraps --help, or use one of the commands listed in the error's suggestion",
      },
      {
        code: "MISSING_REQUIRED_FLAG",
        message: "A required flag is missing in JSON mode",
        solution: "Provide the flag named in the error message",
      },
      {
        code: "JSON_REQUIRES_FORCE",
        message:
          "--force flag is required in JSON mode for destructive operations",
        solution: "Add --force to the command",
      },
      {
        code: "CONFIRMATION_REQUIRED",
        message: "Confirmation required to change your SES pricing plan",
        solution: "Pass --yes to skip the confirmation prompt",
      },
      {
        code: "OPERATION_CANCELLED",
        message: "Operation cancelled",
        solution: "Pass --region to skip the interactive prompt",
      },
      {
        code: "INVALID_LOG_SOURCE",
        message: "Unknown --source value: <value>",
        solution: "Valid sources: api, web, workers, other, all",
      },
      {
        code: "INVALID_LOG_WINDOW",
        message: "Invalid --since value: <value>",
        solution: "Use a positive number followed by s, m, h, or d",
      },
      {
        code: "UNKNOWN_ERROR",
        message: "An unexpected error occurred",
        solution:
          "The thrown value was not a recognized WrapsError. Check the CLI logs for details",
      },
    ],
  },
];

const sectionMd = (s: ErrorSection) =>
  [
    `### ${s.title}`,
    "",
    "| Code | Message | Solution |",
    "|------|---------|----------|",
    ...s.rows.map((r) => `| ${r.code} | ${r.message} | ${r.solution} |`),
  ].join("\n");

const PREFIXED_CODES_MD = `### Codes that carry a prefix in \`--json\`

Most codes reach \`--json\` exactly as the tables below list them. Two families are emitted with a prefix added.

- **\`PULUMI_*\`** — a failure during infrastructure deployment is emitted as \`PULUMI_\` plus the code in the tables, so \`STACK_LOCKED\` arrives as \`PULUMI_STACK_LOCKED\`. A Pulumi failure the CLI could not classify is emitted as \`PULUMI_PULUMI_ERROR\`.
- **\`AWS_*\`** — an error raised by the AWS SDK itself is emitted as \`AWS_\` plus the SDK's own error name, for example \`AWS_ExpiredTokenException\` or \`AWS_AccessDenied\`. This family is open-ended and not listed here. The two \`AWS_*\` rows in the tables (\`AWS_THROTTLED\`, \`AWS_LIMIT_EXCEEDED\`) are Wraps' own codes, not members of it.

Match on the documented code. Treat an unrecognised \`AWS_*\` or \`PULUMI_*\` code as the underlying tool's error, surfaced verbatim.`;

const PROJECT_SECTION_MD = `### Pulumi project mismatch or split

\`PULUMI_PROJECT_MISMATCH\`, \`STACK_PROJECT_CONFLICT\` and \`STATE_BACKEND_LIST_FAILED\` change no state. Wraps stores each account's stacks in the state bucket under a Pulumi project name, and this machine keeps its own project name in \`~/.wraps/pulumi/Pulumi.yaml\` (or \`Pulumi.yml\` / \`Pulumi.json\`). The error means the two disagree, or Wraps couldn't check.

- **See where stacks are:** \`aws s3 ls s3://wraps-state-<account>-<region>/.pulumi/stacks/ --recursive\`, with the same AWS profile and region Wraps uses.
- **Mismatch (fix this machine):** edit \`name\` in this machine's project file to the project the error names. If this machine also deploys an account whose stacks are under the old name, that account will then report a mismatch: contact support rather than switching back and forth.
- **Split (fix the bucket):** don't deploy or destroy this account from any machine until it's resolved. Save a copy of the state: \`aws s3 cp s3://wraps-state-<account>-<region>/.pulumi/ ./wraps-state-backup/ --recursive\` (it holds encrypted secrets and resource details, so keep it private). Contact support with the error output. Wraps creates the bucket with versioning on, so nothing is lost by waiting. Never run \`pulumi destroy\`, \`pulumi stack rm\` or \`pulumi stack rename\` on these stacks without support.
- **Local state:** if you already run Wraps with \`WRAPS_LOCAL_ONLY=1\`, the same advice applies to \`~/.wraps/pulumi/.pulumi/\`; back it up with \`cp -r\`.
- **Couldn't list or read:** run the command again. A stack file ending in \`.zst\` that Wraps can't read needs Node 22.15 or later: upgrade Node, or contact support. For AccessDenied, grant \`s3:ListBucket\` and \`s3:GetObject\` on \`wraps-state-*\` with no \`s3:prefix\` condition.`;

const CLI_ERRORS_MD = [
  ...CLI_ERROR_SECTIONS.map(sectionMd),
  PROJECT_SECTION_MD,
].join("\n\n");

const EXIT_CODES_MD = `### Exit Codes

Every command exits \`0\` on success and \`1\` on error, with one exception:

| Command | Exit code | Meaning |
|---------|-----------|---------|
| Any command | \`0\` | Success |
| Any command | \`1\` | Error |
| \`wraps email check\` | \`0\` | Deliverability grade A or B |
| \`wraps email check\` | \`1\` | Deliverability grade C or D |
| \`wraps email check\` | \`2\` | Deliverability grade F |
| \`wraps email check\` | \`4\` | Check itself failed to run, or grade was unrecognized |

In \`--json\` mode, errors are still written to **stdout** as a JSON envelope (the exit code is what signals failure to scripts):

\`\`\`json
${jsonErrorEnvelopeCode}
\`\`\``;

const SECTION_MD = {
  sdkEmailErrors: `## SDK Error Classes — Email SDK (@wraps.dev/email)

- **WrapsEmailError** — Base class every other email SDK error extends. Catch-all \`instanceof\` check.
- **SESError** — AWS SES API error. Properties: \`code\` (string), \`requestId\` (string), \`retryable\` (boolean). Common codes: MessageRejected, Throttling, AccountSuspended, MailFromDomainNotVerified.
- **DynamoDBError** — Email history read/write error. Properties: \`code\` (string), \`requestId\` (string), \`retryable\` (boolean).
- **ValidationError** — Invalid input. Properties: \`field\` (string), \`message\` (string).
- **CredentialsError** — The AWS credential chain produced nothing, so no request was signed. Properties: \`cause\` (unknown). The message lists every way to supply credentials without ranking them.
- **SandboxError** — Extends \`SESError\`. SES rejected the send because an identity is not verified in the region used — either a region mismatch or the SES sandbox; the message separates the two. Properties: \`region\` (string, when resolvable) plus everything on \`SESError\`.

\`sendBatch()\` never throws on partial send failure — it reports per-entry outcomes in its resolved \`SendBatchResult\` (\`results\`, \`successCount\`, \`failureCount\`). A credential failure is the exception: nothing was attempted, so it throws \`CredentialsError\`. (\`BatchError\` was removed in 0.13.0 — it was never thrown.)`,

  sdkSmsErrors: `## SDK Error Classes — SMS SDK (@wraps.dev/sms)

- **WrapsSMSError** — Base class every other SMS SDK error extends. Catch-all \`instanceof\` check.
- **SMSError** — AWS End User Messaging error. Properties: \`code\` (string), \`retryable\` (boolean).
- **ValidationError** — Invalid input. Properties: \`field\` (string), \`message\` (string).
- **OptedOutError** — Recipient opted out. Properties: \`phoneNumber\` (string).
- **RateLimitError** — Rate limit exceeded. Properties: \`retryAfter\` (number, seconds).
- **CredentialsError** — The AWS credential chain produced nothing. Properties: \`cause\` (unknown). Neutral message listing every credential option.
- **ConfigurationError** — No AWS region could be resolved from config, environment, or profile. Properties: \`cause\` (unknown). New in 0.2.0: there is no implicit us-east-1 default.
- **SendingRestrictionError** — AWS refused the send because of an account-level restriction, not the request. Properties: \`restriction\` (e.g. SANDBOX_DESTINATION_NOT_VERIFIED, NO_ORIGINATION_IDENTITY, SPEND_LIMIT_REACHED).`,

  retryPattern: `## Retry Pattern

The SDKs do NOT automatically retry failed requests. If \`retryable\` is \`true\`, implement your own retry logic.

\`\`\`typescript
${retryPatternCode}
\`\`\``,
};

const FULL_PAGE_MD = `# Error Codes & Troubleshooting

Complete reference for all CLI error codes and SDK error classes, with solutions for each.

## CLI Error Codes

${PREFIXED_CODES_MD}

${CLI_ERRORS_MD}

${EXIT_CODES_MD}

${SECTION_MD.sdkEmailErrors}

${SECTION_MD.sdkSmsErrors}

${SECTION_MD.retryPattern}
`;

const SLASH_COMMAND_MD = `---
description: Wraps error codes and troubleshooting - use this when debugging CLI or SDK errors
---

${FULL_PAGE_MD}`;

// ============================================================================
// ERROR TABLE COMPONENT
// ============================================================================

function ErrorTable({
  rows,
}: {
  rows: { code: string; message: string; solution: string }[];
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b">
            <th className="px-4 py-2 text-left font-medium">Code</th>
            <th className="px-4 py-2 text-left font-medium">Message</th>
            <th className="px-4 py-2 text-left font-medium">Solution</th>
          </tr>
        </thead>
        <tbody className="text-muted-foreground">
          {rows.map((row, i) => (
            <tr
              className={i < rows.length - 1 ? "border-b" : ""}
              key={row.code}
            >
              <td className="px-4 py-2">
                <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                  {row.code}
                </code>
              </td>
              <td className="px-4 py-2">{row.message}</td>
              <td className="px-4 py-2">{row.solution}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ============================================================================
// PAGE CONTENT
// ============================================================================

export default function PageContent() {
  return (
    <DocsLayout
      headerActions={
        <CopyForAIButton
          markdown={FULL_PAGE_MD}
          slashCommand={SLASH_COMMAND_MD}
        />
      }
    >
      {/* Page Header */}
      <div className="mb-12">
        <Badge className="mb-4" variant="outline">
          Reference
        </Badge>
        <h1 className="mb-4 font-bold text-4xl tracking-tight">
          Error Codes & Troubleshooting
        </h1>
        <p className="text-lg text-muted-foreground">
          Complete reference for all CLI error codes and SDK error classes, with
          solutions for each.
        </p>
      </div>

      {/* CLI Error Codes */}
      <section className="mb-12">
        <SectionHeading
          className="mb-6"
          id="cli-error-codes"
          markdown={`## CLI Error Codes\n\n${PREFIXED_CODES_MD}\n\n${CLI_ERRORS_MD}`}
          title="CLI Error Codes"
        />

        <div className="mb-8">
          <h3 className="mb-3 font-medium text-lg" id="prefixed-codes">
            Codes that carry a prefix in{" "}
            <code className="rounded bg-muted px-1.5 py-0.5">--json</code>
          </h3>
          <p className="mb-3 text-muted-foreground">
            Most codes reach{" "}
            <code className="rounded bg-muted px-1.5 py-0.5">--json</code>{" "}
            exactly as the tables below list them. Two families are emitted with
            a prefix added.
          </p>
          <ul className="mb-3 list-disc space-y-2 pl-6 text-muted-foreground">
            <li>
              <code className="rounded bg-muted px-1.5 py-0.5">PULUMI_*</code>:
              a failure during infrastructure deployment is emitted as{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">PULUMI_</code>{" "}
              plus the code in the tables, so{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">
                STACK_LOCKED
              </code>{" "}
              arrives as{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">
                PULUMI_STACK_LOCKED
              </code>
              . A Pulumi failure the CLI could not classify is emitted as{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">
                PULUMI_PULUMI_ERROR
              </code>
              .
            </li>
            <li>
              <code className="rounded bg-muted px-1.5 py-0.5">AWS_*</code>: an
              error raised by the AWS SDK itself is emitted as{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">AWS_</code> plus
              the SDK&apos;s own error name, for example{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">
                AWS_ExpiredTokenException
              </code>{" "}
              or{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">
                AWS_AccessDenied
              </code>
              . This family is open-ended and not listed here. The two{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">AWS_*</code> rows
              in the tables (
              <code className="rounded bg-muted px-1.5 py-0.5">
                AWS_THROTTLED
              </code>
              ,{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">
                AWS_LIMIT_EXCEEDED
              </code>
              ) are Wraps&apos; own codes, not members of it.
            </li>
          </ul>
          <p className="text-muted-foreground">
            Match on the documented code. Treat an unrecognised{" "}
            <code className="rounded bg-muted px-1.5 py-0.5">AWS_*</code> or{" "}
            <code className="rounded bg-muted px-1.5 py-0.5">PULUMI_*</code>{" "}
            code as the underlying tool&apos;s error, surfaced verbatim.
          </p>
        </div>

        {CLI_ERROR_SECTIONS.map((section) => (
          <div className="mb-8" key={section.id}>
            <h3 className="mb-3 font-medium text-lg" id={section.id}>
              {section.title}
            </h3>
            <Card>
              <CardContent className="p-0">
                <ErrorTable rows={section.rows} />
              </CardContent>
            </Card>
          </div>
        ))}

        <div className="mb-8">
          <h3
            className="mb-3 font-medium text-lg"
            id="pulumi-project-mismatch-or-split"
          >
            Pulumi project mismatch or split
          </h3>
          <p className="mb-3 text-muted-foreground">
            These errors change no state. Wraps stores each account&apos;s
            stacks in the state bucket under a Pulumi project name, and this
            machine keeps its own project name in{" "}
            <code className="rounded bg-muted px-1.5 py-0.5">
              ~/.wraps/pulumi/Pulumi.yaml
            </code>{" "}
            (or{" "}
            <code className="rounded bg-muted px-1.5 py-0.5">Pulumi.yml</code> /{" "}
            <code className="rounded bg-muted px-1.5 py-0.5">Pulumi.json</code>
            ). The error means the two disagree, or Wraps couldn&apos;t check.
          </p>
          <ul className="mb-3 list-disc space-y-2 pl-6 text-muted-foreground">
            <li>
              <strong>See where stacks are:</strong>{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">
                aws s3 ls
                s3://wraps-state-&lt;account&gt;-&lt;region&gt;/.pulumi/stacks/
                --recursive
              </code>{" "}
              with the same AWS profile and region Wraps uses.
            </li>
            <li>
              <strong>Mismatch (fix this machine):</strong> edit{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">name</code> in
              this machine&apos;s project file to the project the error names.
              If this machine also deploys an account whose stacks are under the
              old name, that account will then report a mismatch: contact
              support rather than switching back and forth.
            </li>
            <li>
              <strong>Split (fix the bucket):</strong> don&apos;t deploy or
              destroy this account from any machine until it&apos;s resolved.
              Save a copy of the state:{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">
                aws s3 cp
                s3://wraps-state-&lt;account&gt;-&lt;region&gt;/.pulumi/
                ./wraps-state-backup/ --recursive
              </code>{" "}
              (it holds encrypted secrets and resource details, so keep it
              private). Contact support with the error output. Wraps creates the
              bucket with versioning on, so nothing is lost by waiting. Never
              run{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">
                pulumi destroy
              </code>
              ,{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">
                pulumi stack rm
              </code>{" "}
              or{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">
                pulumi stack rename
              </code>{" "}
              on these stacks without support.
            </li>
            <li>
              <strong>Local state:</strong> if you already run Wraps with{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">
                WRAPS_LOCAL_ONLY=1
              </code>
              , the same advice applies to{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">
                ~/.wraps/pulumi/.pulumi/
              </code>
              ; back it up with{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">cp -r</code>.
            </li>
            <li>
              <strong>Couldn&apos;t list or read:</strong> run the command
              again. A stack file ending in{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">.zst</code> that
              Wraps can&apos;t read needs Node 22.15 or later: upgrade Node, or
              contact support. For AccessDenied, grant{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">
                s3:ListBucket
              </code>{" "}
              and{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">
                s3:GetObject
              </code>{" "}
              on{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">
                wraps-state-*
              </code>{" "}
              with no{" "}
              <code className="rounded bg-muted px-1.5 py-0.5">s3:prefix</code>{" "}
              condition.
            </li>
          </ul>
        </div>
      </section>

      {/* Exit Codes */}
      <section className="mb-12">
        <SectionHeading
          className="mb-6"
          id="exit-codes"
          markdown={EXIT_CODES_MD}
          title="Exit Codes"
        />
        <p className="mb-4 text-muted-foreground">
          Every command exits{" "}
          <code className="rounded bg-muted px-1.5 py-0.5">0</code> on success
          and <code className="rounded bg-muted px-1.5 py-0.5">1</code> on
          error, with one exception.
        </p>
        <Card>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b">
                    <th className="px-4 py-2 text-left font-medium">Command</th>
                    <th className="px-4 py-2 text-left font-medium">
                      Exit code
                    </th>
                    <th className="px-4 py-2 text-left font-medium">Meaning</th>
                  </tr>
                </thead>
                <tbody className="text-muted-foreground">
                  <tr className="border-b">
                    <td className="px-4 py-2">Any command</td>
                    <td className="px-4 py-2">
                      <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                        0
                      </code>
                    </td>
                    <td className="px-4 py-2">Success</td>
                  </tr>
                  <tr className="border-b">
                    <td className="px-4 py-2">Any command</td>
                    <td className="px-4 py-2">
                      <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                        1
                      </code>
                    </td>
                    <td className="px-4 py-2">Error</td>
                  </tr>
                  <tr className="border-b">
                    <td className="px-4 py-2">
                      <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                        wraps email check
                      </code>
                    </td>
                    <td className="px-4 py-2">
                      <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                        0
                      </code>
                    </td>
                    <td className="px-4 py-2">Deliverability grade A or B</td>
                  </tr>
                  <tr className="border-b">
                    <td className="px-4 py-2">
                      <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                        wraps email check
                      </code>
                    </td>
                    <td className="px-4 py-2">
                      <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                        1
                      </code>
                    </td>
                    <td className="px-4 py-2">Deliverability grade C or D</td>
                  </tr>
                  <tr className="border-b">
                    <td className="px-4 py-2">
                      <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                        wraps email check
                      </code>
                    </td>
                    <td className="px-4 py-2">
                      <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                        2
                      </code>
                    </td>
                    <td className="px-4 py-2">Deliverability grade F</td>
                  </tr>
                  <tr>
                    <td className="px-4 py-2">
                      <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                        wraps email check
                      </code>
                    </td>
                    <td className="px-4 py-2">
                      <code className="rounded bg-muted px-1.5 py-0.5 text-xs">
                        4
                      </code>
                    </td>
                    <td className="px-4 py-2">
                      Check itself failed to run, or grade was unrecognized
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
        <p className="mt-4 text-muted-foreground text-sm">
          In <code className="rounded bg-muted px-1.5 py-0.5">--json</code>{" "}
          mode, errors are still written to <strong>stdout</strong> as a JSON
          envelope — the exit code is what signals failure to scripts:
        </p>
        <CodeBlock
          className="mt-3 h-auto"
          data={[
            {
              language: "json",
              filename: "error-envelope.json",
              code: jsonErrorEnvelopeCode,
            },
          ]}
          defaultValue="json"
        >
          <CodeBlockHeader>
            <CodeBlockFiles>
              {(item) => (
                <CodeBlockFilename key={item.language} value={item.language}>
                  {item.filename}
                </CodeBlockFilename>
              )}
            </CodeBlockFiles>
            <CodeBlockCopyButton />
          </CodeBlockHeader>
          <CodeBlockBody>
            {(item) => (
              <CodeBlockItem
                key={item.language}
                lineNumbers={false}
                value={item.language}
              >
                <CodeBlockContent language={item.language}>
                  {item.code}
                </CodeBlockContent>
              </CodeBlockItem>
            )}
          </CodeBlockBody>
        </CodeBlock>
      </section>

      {/* SDK Error Classes */}
      <section className="mb-12">
        <SectionHeading
          className="mb-6"
          id="sdk-error-classes"
          markdown={`${SECTION_MD.sdkEmailErrors}\n\n${SECTION_MD.sdkSmsErrors}`}
          title="SDK Error Classes"
        />

        {/* Email SDK */}
        <div className="mb-8">
          <h3 className="mb-4 font-medium text-lg" id="email-sdk-errors">
            Email SDK (
            <code className="rounded bg-muted px-1.5 py-0.5">
              @wraps.dev/email
            </code>
            )
          </h3>
          <div className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle className="text-base">WrapsEmailError</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-muted-foreground text-sm">
                  Base class every other email SDK error extends. Use it for a
                  single catch-all{" "}
                  <code className="rounded bg-muted px-1.5 py-0.5">
                    instanceof
                  </code>{" "}
                  check that covers all of them.
                </p>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">SESError</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="mb-3 text-muted-foreground text-sm">
                  Thrown when an AWS SES API call fails.
                </p>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b">
                        <th className="px-4 py-2 text-left font-medium">
                          Property
                        </th>
                        <th className="px-4 py-2 text-left font-medium">
                          Type
                        </th>
                        <th className="px-4 py-2 text-left font-medium">
                          Description
                        </th>
                      </tr>
                    </thead>
                    <tbody className="text-muted-foreground">
                      <tr className="border-b">
                        <td className="px-4 py-2">
                          <code className="rounded bg-muted px-1.5 py-0.5">
                            code
                          </code>
                        </td>
                        <td className="px-4 py-2">string</td>
                        <td className="px-4 py-2">
                          MessageRejected, Throttling, AccountSuspended,
                          MailFromDomainNotVerified
                        </td>
                      </tr>
                      <tr className="border-b">
                        <td className="px-4 py-2">
                          <code className="rounded bg-muted px-1.5 py-0.5">
                            requestId
                          </code>
                        </td>
                        <td className="px-4 py-2">string</td>
                        <td className="px-4 py-2">AWS request identifier</td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2">
                          <code className="rounded bg-muted px-1.5 py-0.5">
                            retryable
                          </code>
                        </td>
                        <td className="px-4 py-2">boolean</td>
                        <td className="px-4 py-2">
                          Whether the request can be retried
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">DynamoDBError</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="mb-3 text-muted-foreground text-sm">
                  Thrown when an email history read/write operation fails.
                </p>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b">
                        <th className="px-4 py-2 text-left font-medium">
                          Property
                        </th>
                        <th className="px-4 py-2 text-left font-medium">
                          Type
                        </th>
                        <th className="px-4 py-2 text-left font-medium">
                          Description
                        </th>
                      </tr>
                    </thead>
                    <tbody className="text-muted-foreground">
                      <tr className="border-b">
                        <td className="px-4 py-2">
                          <code className="rounded bg-muted px-1.5 py-0.5">
                            code
                          </code>
                        </td>
                        <td className="px-4 py-2">string</td>
                        <td className="px-4 py-2">DynamoDB error code</td>
                      </tr>
                      <tr className="border-b">
                        <td className="px-4 py-2">
                          <code className="rounded bg-muted px-1.5 py-0.5">
                            requestId
                          </code>
                        </td>
                        <td className="px-4 py-2">string</td>
                        <td className="px-4 py-2">AWS request identifier</td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2">
                          <code className="rounded bg-muted px-1.5 py-0.5">
                            retryable
                          </code>
                        </td>
                        <td className="px-4 py-2">boolean</td>
                        <td className="px-4 py-2">
                          Whether the request can be retried
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">ValidationError</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="mb-3 text-muted-foreground text-sm">
                  Thrown when input parameters are invalid.
                </p>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b">
                        <th className="px-4 py-2 text-left font-medium">
                          Property
                        </th>
                        <th className="px-4 py-2 text-left font-medium">
                          Type
                        </th>
                        <th className="px-4 py-2 text-left font-medium">
                          Description
                        </th>
                      </tr>
                    </thead>
                    <tbody className="text-muted-foreground">
                      <tr className="border-b">
                        <td className="px-4 py-2">
                          <code className="rounded bg-muted px-1.5 py-0.5">
                            field
                          </code>
                        </td>
                        <td className="px-4 py-2">string</td>
                        <td className="px-4 py-2">
                          Which field failed validation
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2">
                          <code className="rounded bg-muted px-1.5 py-0.5">
                            message
                          </code>
                        </td>
                        <td className="px-4 py-2">string</td>
                        <td className="px-4 py-2">
                          Human-readable error description
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">CredentialsError</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="mb-3 text-muted-foreground text-sm">
                  The AWS credential chain produced nothing usable, so no
                  request was ever signed. The message lists every way to supply
                  credentials — SSO, access keys, environment variables, a named
                  profile, or the constructor — without ranking one over
                  another.
                </p>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b">
                        <th className="px-4 py-2 text-left font-medium">
                          Property
                        </th>
                        <th className="px-4 py-2 text-left font-medium">
                          Type
                        </th>
                        <th className="px-4 py-2 text-left font-medium">
                          Description
                        </th>
                      </tr>
                    </thead>
                    <tbody className="text-muted-foreground">
                      <tr className="border-b">
                        <td className="px-4 py-2">
                          <code className="rounded bg-muted px-1.5 py-0.5">
                            cause
                          </code>
                        </td>
                        <td className="px-4 py-2">unknown</td>
                        <td className="px-4 py-2">
                          The underlying AWS SDK error, for debugging
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">SandboxError</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="mb-3 text-muted-foreground text-sm">
                  Extends SESError. SES rejected the send because an identity
                  involved is not verified in the region the request went to.
                  Two unrelated causes produce this one AWS error — a region
                  mismatch and the SES sandbox — so the message names the region
                  actually used and walks through both, including the
                  mailbox-simulator address that proves sending works without
                  production access.
                </p>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b">
                        <th className="px-4 py-2 text-left font-medium">
                          Property
                        </th>
                        <th className="px-4 py-2 text-left font-medium">
                          Type
                        </th>
                        <th className="px-4 py-2 text-left font-medium">
                          Description
                        </th>
                      </tr>
                    </thead>
                    <tbody className="text-muted-foreground">
                      <tr className="border-b">
                        <td className="px-4 py-2">
                          <code className="rounded bg-muted px-1.5 py-0.5">
                            region
                          </code>
                        </td>
                        <td className="px-4 py-2">string | undefined</td>
                        <td className="px-4 py-2">
                          The region this client sent to, when resolvable
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>
          </div>
        </div>

        {/* SMS SDK */}
        <div className="mb-8">
          <h3 className="mb-4 font-medium text-lg" id="sms-sdk-errors">
            SMS SDK (
            <code className="rounded bg-muted px-1.5 py-0.5">
              @wraps.dev/sms
            </code>
            )
          </h3>
          <div className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle className="text-base">WrapsSMSError</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="text-muted-foreground text-sm">
                  Base class every other SMS SDK error extends. Use it for a
                  single catch-all{" "}
                  <code className="rounded bg-muted px-1.5 py-0.5">
                    instanceof
                  </code>{" "}
                  check that covers all of them.
                </p>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">SMSError</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="mb-3 text-muted-foreground text-sm">
                  Thrown when an AWS End User Messaging API call fails.
                </p>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b">
                        <th className="px-4 py-2 text-left font-medium">
                          Property
                        </th>
                        <th className="px-4 py-2 text-left font-medium">
                          Type
                        </th>
                        <th className="px-4 py-2 text-left font-medium">
                          Description
                        </th>
                      </tr>
                    </thead>
                    <tbody className="text-muted-foreground">
                      <tr className="border-b">
                        <td className="px-4 py-2">
                          <code className="rounded bg-muted px-1.5 py-0.5">
                            code
                          </code>
                        </td>
                        <td className="px-4 py-2">string</td>
                        <td className="px-4 py-2">AWS error code</td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2">
                          <code className="rounded bg-muted px-1.5 py-0.5">
                            retryable
                          </code>
                        </td>
                        <td className="px-4 py-2">boolean</td>
                        <td className="px-4 py-2">
                          Whether the request can be retried
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">ValidationError</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="mb-3 text-muted-foreground text-sm">
                  Thrown when input parameters are invalid.
                </p>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b">
                        <th className="px-4 py-2 text-left font-medium">
                          Property
                        </th>
                        <th className="px-4 py-2 text-left font-medium">
                          Type
                        </th>
                        <th className="px-4 py-2 text-left font-medium">
                          Description
                        </th>
                      </tr>
                    </thead>
                    <tbody className="text-muted-foreground">
                      <tr className="border-b">
                        <td className="px-4 py-2">
                          <code className="rounded bg-muted px-1.5 py-0.5">
                            field
                          </code>
                        </td>
                        <td className="px-4 py-2">string</td>
                        <td className="px-4 py-2">
                          Which field failed validation
                        </td>
                      </tr>
                      <tr>
                        <td className="px-4 py-2">
                          <code className="rounded bg-muted px-1.5 py-0.5">
                            message
                          </code>
                        </td>
                        <td className="px-4 py-2">string</td>
                        <td className="px-4 py-2">
                          Human-readable error description
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">OptedOutError</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="mb-3 text-muted-foreground text-sm">
                  Thrown when the recipient has opted out of receiving messages.
                </p>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b">
                        <th className="px-4 py-2 text-left font-medium">
                          Property
                        </th>
                        <th className="px-4 py-2 text-left font-medium">
                          Type
                        </th>
                        <th className="px-4 py-2 text-left font-medium">
                          Description
                        </th>
                      </tr>
                    </thead>
                    <tbody className="text-muted-foreground">
                      <tr>
                        <td className="px-4 py-2">
                          <code className="rounded bg-muted px-1.5 py-0.5">
                            phoneNumber
                          </code>
                        </td>
                        <td className="px-4 py-2">string</td>
                        <td className="px-4 py-2">
                          The phone number that opted out
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="text-base">RateLimitError</CardTitle>
              </CardHeader>
              <CardContent>
                <p className="mb-3 text-muted-foreground text-sm">
                  Thrown when the sending rate limit has been exceeded.
                </p>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b">
                        <th className="px-4 py-2 text-left font-medium">
                          Property
                        </th>
                        <th className="px-4 py-2 text-left font-medium">
                          Type
                        </th>
                        <th className="px-4 py-2 text-left font-medium">
                          Description
                        </th>
                      </tr>
                    </thead>
                    <tbody className="text-muted-foreground">
                      <tr>
                        <td className="px-4 py-2">
                          <code className="rounded bg-muted px-1.5 py-0.5">
                            retryAfter
                          </code>
                        </td>
                        <td className="px-4 py-2">number</td>
                        <td className="px-4 py-2">
                          Seconds to wait before retrying
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </CardContent>
            </Card>
          </div>
        </div>
      </section>

      {/* Important Callout */}
      <section className="mb-12">
        <div className="rounded-lg border-warning border-l-4 bg-warning/10 p-4">
          <div className="flex gap-3">
            <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-warning" />
            <div>
              <p className="font-medium">No Automatic Retries</p>
              <p className="mt-1 text-muted-foreground text-sm">
                The SDKs do NOT automatically retry failed requests. If{" "}
                <code className="rounded bg-muted px-1.5 py-0.5">
                  retryable
                </code>{" "}
                is <code className="rounded bg-muted px-1.5 py-0.5">true</code>,
                implement your own retry logic using the pattern below.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Retry Pattern */}
      <section className="mb-12">
        <SectionHeading
          className="mb-4"
          id="retry-pattern"
          markdown={SECTION_MD.retryPattern}
          title="Retry Pattern"
        />
        <p className="mb-4 text-muted-foreground">
          Use exponential backoff when retrying failed requests. This example
          uses a simple retry loop with increasing delays.
        </p>
        <CodeBlock
          className="h-auto"
          data={[
            {
              language: "typescript",
              filename: "retry-pattern.ts",
              code: retryPatternCode,
            },
          ]}
          defaultValue="typescript"
        >
          <CodeBlockHeader>
            <CodeBlockFiles>
              {(item) => (
                <CodeBlockFilename key={item.language} value={item.language}>
                  {item.filename}
                </CodeBlockFilename>
              )}
            </CodeBlockFiles>
            <CodeBlockCopyButton />
          </CodeBlockHeader>
          <CodeBlockBody>
            {(item) => (
              <CodeBlockItem
                key={item.language}
                lineNumbers={false}
                value={item.language}
              >
                <CodeBlockContent language={item.language}>
                  {item.code}
                </CodeBlockContent>
              </CodeBlockItem>
            )}
          </CodeBlockBody>
        </CodeBlock>
      </section>

      {/* Error Handling Example */}
      <section className="mb-12">
        <SectionHeading
          className="mb-4"
          id="error-handling-example"
          markdown={`## Error Handling Example\n\n\`\`\`typescript\n${errorHandlingCode}\n\`\`\``}
          title="Error Handling Example"
        />
        <p className="mb-4 text-muted-foreground">
          Catch and handle specific error types to provide appropriate responses
          in your application.
        </p>
        <CodeBlock
          className="h-auto"
          data={[
            {
              language: "typescript",
              filename: "error-handling.ts",
              code: errorHandlingCode,
            },
          ]}
          defaultValue="typescript"
        >
          <CodeBlockHeader>
            <CodeBlockFiles>
              {(item) => (
                <CodeBlockFilename key={item.language} value={item.language}>
                  {item.filename}
                </CodeBlockFilename>
              )}
            </CodeBlockFiles>
            <CodeBlockCopyButton />
          </CodeBlockHeader>
          <CodeBlockBody>
            {(item) => (
              <CodeBlockItem
                key={item.language}
                lineNumbers={false}
                value={item.language}
              >
                <CodeBlockContent language={item.language}>
                  {item.code}
                </CodeBlockContent>
              </CodeBlockItem>
            )}
          </CodeBlockBody>
        </CodeBlock>
      </section>

      {/* Next Steps */}
      <section className="mb-12">
        <h2 className="mb-6 font-bold text-2xl">Next Steps</h2>
        <div className="grid gap-4 md:grid-cols-3">
          <Card className="transition-colors hover:border-primary/50">
            <CardHeader>
              <CardTitle className="text-lg">Email SDK</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="mb-4 text-muted-foreground text-sm">
                Full API reference for the @wraps.dev/email TypeScript SDK.
              </p>
              <Button
                render={<Link href="/docs/sdk-reference" />}
                variant="outline"
              >
                View Reference
                <ArrowRight className="ml-2 h-4 w-4" />
              </Button>
            </CardContent>
          </Card>

          <Card className="transition-colors hover:border-primary/50">
            <CardHeader>
              <CardTitle className="text-lg">SMS SDK</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="mb-4 text-muted-foreground text-sm">
                Full API reference for the @wraps.dev/sms TypeScript SDK.
              </p>
              <Button
                render={<Link href="/docs/sms-sdk-reference" />}
                variant="outline"
              >
                View Reference
                <ArrowRight className="ml-2 h-4 w-4" />
              </Button>
            </CardContent>
          </Card>

          <Card className="transition-colors hover:border-primary/50">
            <CardHeader>
              <CardTitle className="text-lg">AWS Setup</CardTitle>
            </CardHeader>
            <CardContent>
              <p className="mb-4 text-muted-foreground text-sm">
                Configure AWS credentials and permissions for Wraps.
              </p>
              <Button
                render={<Link href="/docs/guides/aws-setup" />}
                variant="outline"
              >
                View Guide
                <ArrowRight className="ml-2 h-4 w-4" />
              </Button>
            </CardContent>
          </Card>
        </div>
      </section>
    </DocsLayout>
  );
}
