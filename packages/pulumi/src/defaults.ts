import * as pulumi from "@pulumi/pulumi";
import {
  type ArchiveRetention,
  type AutoValidationConfig,
  DEFAULT_AUTO_VALIDATION_THRESHOLD,
  DEFAULT_EVENT_TYPES,
  DEFAULT_SUPPRESSION_REASONS,
  DEFAULT_TAGS,
  type DNSConfig,
  type SESEventType,
  type SuppressionReason,
} from "@wraps/core";
import type { ResolvedConfig, WrapsEmailArgs } from "./types.js";

/**
 * Apply default values to WrapsEmailArgs
 */
export function applyDefaults(args: WrapsEmailArgs): ResolvedConfig {
  // Extract values from pulumi.Input (for simple cases where we can unwrap)
  // Note: In practice, some of these will be pulumi.Output and need special handling
  const vercel = args.vercel as
    | { teamSlug: string; projectName: string }
    | undefined;
  const oidc = args.oidc as
    | { providerUrl: string; audience: string; subjectPattern: string }
    | undefined;
  const domain = args.domain as string | undefined;
  // `tracking.opens` and `tracking.clicks` decide what the SES event
  // destination subscribes to at deploy time, so they must be plain values. An
  // Output can't be read here and counts as "on". Warn rather than throw: a
  // program that worked before keeps working.
  if (pulumi.Output.isInstance(args.tracking)) {
    pulumi.log.warn(
      "tracking was given as a Pulumi Output. opens and clicks can't be read from an Output, so they count as on and OPEN and CLICK stay in the SES event destination. Pass tracking as a plain value to turn them off."
    );
  }
  const tracking = args.tracking as
    | {
        enabled?: boolean;
        opens?: boolean;
        clicks?: boolean;
        customRedirectDomain?: string;
        httpsEnabled?: boolean;
        wafEnabled?: boolean;
      }
    | undefined;
  const events = args.events as
    | {
        types?: SESEventType[];
        storeHistory?: boolean;
        retention?: string;
      }
    | undefined;
  const suppressionList = args.suppressionList as
    | { enabled?: boolean; reasons?: SuppressionReason[] }
    | undefined;
  const autoValidationArg = args.autoValidation as
    | AutoValidationConfig
    | undefined;
  const tags = args.tags as Record<string, string> | undefined;

  const dns = args.dns as DNSConfig | undefined;

  const resolvedSuppressionList = {
    enabled: suppressionList?.enabled ?? true,
    reasons: suppressionList?.reasons ?? DEFAULT_SUPPRESSION_REASONS,
  };
  const autoValidation = autoValidationArg
    ? {
        enabled: autoValidationArg.enabled ?? true,
        threshold:
          autoValidationArg.threshold ?? DEFAULT_AUTO_VALIDATION_THRESHOLD,
      }
    : undefined;

  // SES stores Auto Validation inside the configuration set's suppression
  // options, so writing it without suppression reasons would cancel
  // suppression for this configuration set — fail fast rather than deploy
  // that silently.
  if (autoValidation?.enabled && !resolvedSuppressionList.enabled) {
    throw new Error(
      "autoValidation requires suppressionList.enabled: true — SES stores Auto Validation inside the configuration set's suppression options, and writing it without suppression reasons would cancel suppression for this configuration set."
    );
  }

  return {
    vercel,
    oidc,
    domain,
    dns,
    mailFromSubdomain: (args.mailFromSubdomain as string) ?? "mail",
    tracking: {
      enabled: tracking?.enabled ?? true,
      opens: tracking?.opens ?? true,
      clicks: tracking?.clicks ?? true,
      customRedirectDomain: tracking?.customRedirectDomain,
      httpsEnabled: tracking?.httpsEnabled ?? false,
      wafEnabled: tracking?.wafEnabled ?? false,
    },
    events: events
      ? {
          types: events.types ?? DEFAULT_EVENT_TYPES,
          storeHistory: events.storeHistory ?? true,
          retention: (events.retention ?? "90days") as ArchiveRetention,
        }
      : undefined,
    archiving: args.archiving as
      | { enabled?: boolean; retention?: ArchiveRetention }
      | undefined,
    smtp: args.smtp as { enabled?: boolean } | undefined,
    suppressionList: resolvedSuppressionList,
    autoValidation,
    reputationMetrics: (args.reputationMetrics as boolean) ?? true,
    tlsRequired: (args.tlsRequired as boolean) ?? false,
    dedicatedIp: (args.dedicatedIp as boolean) ?? false,
    managedDedicatedIps: (args.managedDedicatedIps as boolean) ?? false,
    sendingEnabled: (args.sendingEnabled as boolean) ?? true,
    webhook: args.webhook as
      | { awsAccountNumber: string; webhookSecret: string; webhookUrl?: string }
      | undefined,
    tags: {
      ...DEFAULT_TAGS,
      ManagedBy: "wraps-pulumi",
      ...(tags || {}),
    },
  };
}
