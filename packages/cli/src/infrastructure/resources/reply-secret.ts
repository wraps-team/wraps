import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import type { WrapsEmailConfig } from "../../types/index.js";
import { errors } from "../../utils/shared/errors.js";

/**
 * Reply-threading signing secret configuration
 *
 * One SSM SecureString parameter per sending domain. The parameter value is a
 * JSON blob `{ kid, current, previous? }` (all secrets base64-encoded) so
 * rotation is atomic: a single `PutParameter` swaps both current and previous
 * keys at once.
 *
 * Pulumi creates and deletes the parameter, and never updates it. After the
 * creation only `wraps email reply rotate` changes it (`ssm:PutParameter`), so
 * a deploy can't write an old key back. See `NEVER_UPDATED`.
 *
 * Every deploy must declare the parameter of every reply-threading domain:
 * Pulumi deletes a parameter that a run doesn't declare. A parameter that
 * exists outside Pulumi's state is imported as it is. Never set `overwrite`:
 * if the import isn't possible, the create must fail instead of replacing the
 * signing key in use.
 */

/**
 * Everything a stored parameter can differ in from what the stack declares.
 * Without this, a deploy would undo what a customer changed (tags, KMS key,
 * description), and replace a parameter whose tier was raised to Advanced,
 * because AWS can't lower a tier. The replacement gets a new key.
 *
 * The price: changing one of these below reaches new parameters only.
 */
const NEVER_UPDATED = [
  "value",
  "type",
  "tier",
  "keyId",
  "description",
  "allowedPattern",
  "dataType",
  "tags",
];

export type ReplySecretConfig = {
  domain: string;
  accountId: string;
  region: string;
  initialSecret: Buffer;
};

/**
 * Reply-threading secret resource outputs
 */
export type ReplySecretResources = {
  parameterArn: pulumi.Output<string>;
  parameterName: string;
  domain: string;
};

/**
 * The domains with a reply-threading signing secret. Empty unless inbound is
 * enabled, because reply threading needs it. Everything that reads a secret
 * (the inbound Lambda, the runtime role) gets its grant from this one list.
 */
export function replyThreadingDomains(
  emailConfig: WrapsEmailConfig
): NonNullable<WrapsEmailConfig["replyThreading"]>["domains"] {
  if (!(emailConfig.inbound?.enabled && emailConfig.replyThreading?.enabled)) {
    return [];
  }
  return emailConfig.replyThreading.domains ?? [];
}

/**
 * Pulumi's name for a domain's parameter. Dots become dashes, so two domains
 * that differ only in that get the same name and can't share a stack. Don't
 * change it: that would replace existing parameters.
 */
export function replySecretLogicalName(domain: string): string {
  return `wraps-email-reply-secret-${domain.replace(/\./g, "-")}`;
}

/** JSON with a signing key in `current`, the only value Wraps stores here. */
function isReplySecret(value: string | undefined): boolean {
  try {
    const { current } = JSON.parse(value ?? "") as { current?: unknown };
    return typeof current === "string" && current !== "";
  } catch {
    return false;
  }
}

/**
 * Whether the parameter exists and can be imported. Throws when it holds
 * something other than a reply-threading secret: that isn't ours to manage.
 *
 * Any failed read means no import, not only `ParameterNotFound`. A parameter
 * the stack already manages doesn't need one, and for any other the create
 * refuses (`ParameterAlreadyExists`), so the key stays either way.
 */
async function canImport(
  parameterName: string,
  region: string
): Promise<boolean> {
  let value: string | undefined;
  try {
    const { GetParameterCommand, SSMClient } = await import(
      "@aws-sdk/client-ssm"
    );
    const response = await new SSMClient({ region }).send(
      new GetParameterCommand({ Name: parameterName, WithDecryption: true })
    );
    value = response.Parameter?.Value;
  } catch {
    return false;
  }
  if (!isReplySecret(value)) {
    throw errors.replySecretInvalid(parameterName);
  }
  return true;
}

/**
 * Declare the SSM SecureString parameter that holds the signing secret for a
 * single sending domain's reply-threading tokens. If it already exists in SSM,
 * it keeps its value and `initialSecret` isn't used.
 *
 * Path convention: `/wraps/email/reply-secret/{domain}`. The Lambda
 * verifier has a wildcard IAM grant on `.../reply-secret/*` and appends the
 * sending domain at runtime.
 */
export async function createReplySecret(
  config: ReplySecretConfig
): Promise<ReplySecretResources> {
  const parameterName = `/wraps/email/reply-secret/${config.domain}`;

  const logicalName = replySecretLogicalName(config.domain);

  const parameter = new aws.ssm.Parameter(
    logicalName,
    {
      name: parameterName,
      type: "SecureString",
      tier: "Standard",
      keyId: "alias/aws/ssm",
      value: pulumi.secret(
        JSON.stringify({
          kid: 1,
          current: config.initialSecret.toString("base64"),
        })
      ),
      tags: {
        ManagedBy: "wraps-cli",
        Service: "email-reply-threading",
        Domain: config.domain,
      },
    },
    {
      ignoreChanges: NEVER_UPDATED,
      // For a parameter that is already in the stack's state this imports
      // nothing, but Pulumi then refuses to replace it.
      ...((await canImport(parameterName, config.region))
        ? { import: parameterName }
        : {}),
    }
  );

  return {
    parameterArn: parameter.arn,
    parameterName,
    domain: config.domain,
  };
}
