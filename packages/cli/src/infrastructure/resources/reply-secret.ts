import * as aws from "@pulumi/aws";
import * as pulumi from "@pulumi/pulumi";
import type { WrapsEmailConfig } from "../../types/index.js";

/**
 * Reply-threading signing secret configuration
 *
 * One SSM SecureString parameter per sending domain. The parameter value is a
 * JSON blob `{ kid, current, previous? }` (all secrets base64-encoded) so
 * rotation is atomic: a single `PutParameter` swaps both current and previous
 * keys at once.
 *
 * Pulumi OWNS the parameter resource (create/destroy), but NOT the value
 * after the first apply — rotations happen out-of-band via `ssm:PutParameter`
 * in `wraps email reply rotate`. `ignoreChanges: ["value"]` prevents
 * subsequent `pulumi up` runs from replacing the stored secret with the
 * `initialSecret` of that run.
 *
 * Every deploy must declare the parameter of every reply-threading domain:
 * Pulumi deletes a parameter that a run doesn't declare. Never set
 * `overwrite`: if the parameter exists outside Pulumi's state, the create must
 * fail instead of replacing the signing key in use.
 *
 * Don't change the type, tier, key or description of existing parameters
 * without a refresh first: the provider then writes the value from Pulumi's
 * state, which is the secret from before the last rotation. Tags are safe.
 */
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

/**
 * Create an SSM SecureString parameter that holds the signing secret for a
 * single sending domain's reply-threading tokens.
 *
 * Path convention: `/wraps/email/reply-secret/{domain}`. The Lambda
 * verifier has a wildcard IAM grant on `.../reply-secret/*` and appends the
 * sending domain at runtime.
 */
export function createReplySecret(
  config: ReplySecretConfig
): ReplySecretResources {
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
      // After initial creation, the parameter value is rotated out-of-band by
      // `wraps email reply rotate` (direct ssm:PutParameter). Pulumi must NOT
      // overwrite the rotated value on subsequent `pulumi up` calls.
      ignoreChanges: ["value"],
    }
  );

  return {
    parameterArn: parameter.arn,
    parameterName,
    domain: config.domain,
  };
}
