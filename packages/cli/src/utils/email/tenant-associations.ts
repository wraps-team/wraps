import { ListResourceTenantsCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import * as clack from "@clack/prompts";
import { DEFAULT_CONFIG_SET_NAME } from "@wraps/core";
import type { WrapsEmailConfig } from "../../types/email.js";
import type { AWSIdentity } from "../shared/aws.js";
import { isAWSNotFoundError, WrapsError } from "../shared/errors.js";
import { isJsonMode } from "../shared/json-output.js";
import { domainToConfigSetName } from "./config-set-slug.js";

/** Tenant names shown per resource; the rest are counted. */
const MAX_NAMES_SHOWN = 5;
/** Reading a resource's tenants stops here: the answer is already "stop". */
const MAX_NAMES_READ = 100;

const TEMPORARY_ERROR_NAMES = new Set([
  "LimitExceededException",
  "RequestLimitExceeded",
  "Throttling",
  "ThrottlingException",
  "TooManyRequestsException",
  // The SDK also gives reset and broken connections the name TimeoutError.
  "RequestTimeout",
  "RequestTimeoutException",
  "TimeoutError",
]);

/** Connection failures the SDK passes on under the name "Error". */
const TEMPORARY_ERROR_CODES = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
]);

const UNCHECKED_WARNING =
  "Could not check whether SES tenants use what this command deletes. The check needs the ses:ListResourceTenants permission; if you have it, run the command again. If tenants use any of it, their mail will stop.";

const NO_SETTINGS_WARNING = `No saved settings for this email deployment, so only the configuration set ${DEFAULT_CONFIG_SET_NAME} was checked for SES tenants. If tenants use this deployment's domain, their mail will stop.`;

export type TenantAssociation = {
  /** Domain or configuration set name. */
  resource: string;
  /** The same, with its kind, for messages. */
  label: string;
  /** At most `MAX_NAMES_READ` names. */
  tenants: string[];
};

type TenantResources = { identities: string[]; configurationSets: string[] };

/** The SES resources that belong to an email deployment. */
export function emailStackTenantResources(
  config: WrapsEmailConfig | undefined
): TenantResources & { usedThing: string } {
  const domain = config?.domain;
  return {
    usedThing: "this email setup",
    identities: domain ? [domain] : [],
    configurationSets: [
      ...new Set([
        // Stacks without a domain, and older ones with a domain, use this name.
        DEFAULT_CONFIG_SET_NAME,
        ...(domain ? [domainToConfigSetName(domain)] : []),
        ...(config?.additionalDomains ?? []).flatMap(
          (d) => d.configSetName || []
        ),
      ]),
    ],
  };
}

/** Throttled, a 5xx, a timeout or no connection: the same call can succeed later. */
function isTemporaryError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const { code, $metadata } = error as Error & {
    code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const status = $metadata?.httpStatusCode;
  return (
    TEMPORARY_ERROR_NAMES.has(error.name) ||
    (code !== undefined && TEMPORARY_ERROR_CODES.has(code)) ||
    status === 429 ||
    (status !== undefined && status >= 500)
  );
}

/**
 * Find the SES tenants associated with these domains and configuration sets.
 * Found associations win over a failed lookup of another resource or page.
 *
 * `unchecked` is true when a lookup failed for good, such as access denied.
 * Throws `TENANT_CHECK_FAILED` when one failed for now, such as throttling.
 */
export async function findTenantAssociations(
  params: TenantResources & {
    region: string;
    accountId: string;
    partition: string;
  }
): Promise<{ associations: TenantAssociation[]; unchecked: boolean }> {
  const { region, accountId, partition } = params;
  // SES documents one management call per second. With the SDK's default of 3
  // attempts, a few lookups in a row could fail on that alone.
  const ses = new SESv2Client({ region, maxAttempts: 6 });
  const resources = [
    ...params.identities.map((name) => ({
      type: "identity",
      kind: "domain",
      name: name.toLowerCase(),
    })),
    ...params.configurationSets.map((name) => ({
      type: "configuration-set",
      kind: "configuration set",
      name,
    })),
  ];

  const associations: TenantAssociation[] = [];
  let unchecked = false;
  let failedForNow = false;

  for (const { type, kind, name } of resources) {
    const tenants: string[] = [];
    try {
      let token: string | undefined;
      while (tenants.length < MAX_NAMES_READ) {
        const page = await ses.send(
          new ListResourceTenantsCommand({
            ResourceArn: `arn:${partition}:ses:${region}:${accountId}:${type}/${name}`,
            NextToken: token,
          })
        );
        const found = page.ResourceTenants ?? [];
        tenants.push(
          ...found.map((t) => t.TenantName ?? t.TenantId ?? "unnamed tenant")
        );
        // SES can return a token on its last page.
        if (found.length === 0 || !page.NextToken || page.NextToken === token) {
          break;
        }
        token = page.NextToken;
      }
    } catch (error) {
      if (isTemporaryError(error)) {
        failedForNow = true;
      } else if (!isAWSNotFoundError(error)) {
        unchecked = true;
      }
    }
    if (tenants.length > 0) {
      associations.push({
        resource: name,
        label: `${kind} ${name}`,
        tenants: tenants.slice(0, MAX_NAMES_READ),
      });
    }
  }

  if (failedForNow && associations.length === 0) {
    throw new WrapsError(
      "Could not check for SES tenants. Nothing was deleted. Run the command again.",
      "TENANT_CHECK_FAILED"
    );
  }
  return { associations, unchecked };
}

function describeAssociation({ label, tenants }: TenantAssociation): string {
  const names = tenants.slice(0, MAX_NAMES_SHOWN).join(", ");
  if (tenants.length >= MAX_NAMES_READ) {
    return `${label} is used by ${MAX_NAMES_READ} or more tenants, including ${names}`;
  }
  const rest = tenants.length - MAX_NAMES_SHOWN;
  return `${label} is used by ${names}${rest > 0 ? ` and ${rest} more` : ""}`;
}

/** clack writes to stdout, which belongs to the envelope in JSON mode. */
function warn(message: string): void {
  if (isJsonMode()) {
    console.error(message);
    return;
  }
  clack.log.warn(message);
}

/**
 * Stop a teardown before its first change when SES tenants still use what it
 * deletes. SES refuses to delete such a domain or configuration set, but
 * nothing protects the DNS records, event pipeline and history around it.
 *
 * Without an `identity` there is no account to look in: it warns, like a
 * lookup that SES denied. With `previewOf` (the command) it warns, never throws.
 * With `settingsMissing` the caller doesn't know the domain, so a clean lookup
 * still counts as unchecked.
 */
export async function assertNoTenantAssociations(
  params: TenantResources & {
    region: string;
    identity: AWSIdentity | undefined;
    /** What the tenants use, for the message. */
    usedThing?: string;
    previewOf?: string;
    settingsMissing?: boolean;
  }
): Promise<{ unchecked: boolean }> {
  const {
    region,
    identity,
    usedThing = "what this command deletes",
    previewOf,
    settingsMissing = false,
  } = params;
  if (!identity) {
    warn(UNCHECKED_WARNING);
    return { unchecked: true };
  }

  let result: Awaited<ReturnType<typeof findTenantAssociations>>;
  try {
    result = await findTenantAssociations({
      region,
      accountId: identity.accountId,
      partition: identity.arn.split(":")[1],
      identities: params.identities,
      configurationSets: params.configurationSets,
    });
  } catch (error) {
    if (
      previewOf &&
      error instanceof WrapsError &&
      error.code === "TENANT_CHECK_FAILED"
    ) {
      warn(
        `Could not check for SES tenants. If tenants use what this command deletes, \`${previewOf}\` will stop.`
      );
      return { unchecked: true };
    }
    throw error;
  }

  const { associations, unchecked } = result;
  if (associations.length > 0) {
    if (!previewOf) {
      throw new WrapsError(
        `SES tenants still use ${usedThing}: ${associations.map(describeAssociation).join("; ")}. Nothing was deleted.`,
        "TENANTS_ATTACHED",
        "Delete these tenants first, or remove the association in the SES console, then run the command again.",
        undefined,
        {
          resources: associations.map((a) => ({
            resource: a.resource,
            tenants: a.tenants.length,
          })),
        }
      );
    }
    for (const association of associations) {
      warn(`\`${previewOf}\` will stop: ${describeAssociation(association)}.`);
    }
  }
  if (unchecked) {
    warn(UNCHECKED_WARNING);
  } else if (settingsMissing && associations.length === 0) {
    warn(NO_SETTINGS_WARNING);
  }
  return { unchecked: unchecked || settingsMissing };
}
