import type { GenericEndpointContext } from "@better-auth/core";
import { BASE_ERROR_CODES } from "@better-auth/core/error";
import { passkey } from "@better-auth/passkey";
import {
  type SCIMCanonicalUser,
  type SCIMProjectedUserState,
  type SCIMTransactionContext,
  scim,
} from "@better-auth/scim";
import {
  type SSOUserResolution,
  type SSOUserResolutionContext,
  type SSOUserResolutionInput,
  sso,
} from "@better-auth/sso";
import { stripe } from "@better-auth/stripe";
import { inbox } from "@byo-oss/notifications";
import { captureException } from "@sentry/nextjs";
import { getPostHogClient } from "@wraps/analytics";
import { and, auditLog, db, eq, member } from "@wraps/db";
import * as schema from "@wraps/db/schema/auth";
import * as scimSchema from "@wraps/db/schema/scim-provider";
import * as ssoSchema from "@wraps/db/schema/sso-provider";
import { getWrapsClient } from "@wraps/email";
import { wraps as wrapsContactSync } from "@wraps.dev/better-auth";
import { createPlatformClient } from "@wraps.dev/client";
import { type BetterAuthOptions, betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import {
  APIError,
  createAuthMiddleware,
  getSessionFromCtx,
  isAPIError,
} from "better-auth/api";
import { parseCookies } from "better-auth/cookies";
import { nextCookies } from "better-auth/next-js";
import {
  admin,
  bearer,
  deviceAuthorization,
  haveIBeenPwned,
  lastLoginMethod,
  organization,
  twoFactor,
} from "better-auth/plugins";
import { userAc } from "better-auth/plugins/admin/access";
import { desc, ne } from "drizzle-orm";
import Stripe from "stripe";
import { ac, roles } from "./access";
import { createBillingAuthorizer } from "./billing-authorization";
import {
  cancelOrganizationSubscriptions,
  closeOrganizationsOwnedBy,
  isOwner,
} from "./close-organization";
import { sendLoginAlertSms } from "./login-alert-sms";
import { notificationsOptions } from "./notifications-config";
import { notifyUser } from "./notify";
import { findScimProviderByToken } from "./scim-token";
import { stepUp } from "./step-up/plugin";
import { safeReturnTo } from "./step-up/return-to";
import {
  isSignInPath,
  markSessionVerified,
  REAUTH_REQUIRED,
  requireRecentAuth,
  type SignInCookies,
} from "./step-up/session";
import { onStripeEvent } from "./stripe-webhooks";
import {
  setSubscriptionCustomer,
  stripeCustomerIdOf,
} from "./subscription-customer";

// --- Attribution tracking ---

type Attribution = {
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_content?: string;
  utm_term?: string;
  ref?: string;
  referrer?: string;
  landing_page?: string;
  timestamp?: string;
};

const ATTRIBUTION_COOKIE = "wraps_attribution";

/**
 * Parse the wraps_attribution cookie from a raw Cookie header string.
 * Returns null if the cookie is missing or malformed.
 */
function getAttributionFromContext(
  context?: {
    headers?: Headers;
  } | null
): Attribution | null {
  try {
    const cookieHeader = context?.headers?.get?.("cookie");
    if (!cookieHeader) {
      return null;
    }

    // Parse cookie string to find our attribution cookie
    const match = cookieHeader
      .split(";")
      .map((c) => c.trim())
      .find((c) => c.startsWith(`${ATTRIBUTION_COOKIE}=`));

    if (!match) {
      return null;
    }

    const value = decodeURIComponent(
      match.slice(ATTRIBUTION_COOKIE.length + 1)
    );
    return JSON.parse(value) as Attribution;
  } catch {
    return null;
  }
}

/**
 * Emit user.deleted platform event and track in PostHog.
 * Non-blocking - failures are logged but don't affect auth flow.
 */
async function trackUserDeleted(user: { email: string; name: string | null }) {
  try {
    const apiKey = process.env.WRAPS_API_KEY;
    if (apiKey) {
      const client = createPlatformClient({ apiKey });
      const normalizedEmail = user.email.toLowerCase().trim();
      await client.POST("/v1/events/", {
        body: {
          name: "user.deleted",
          contactEmail: normalizedEmail,
          properties: {
            name: user.name || undefined,
            deletedAt: new Date().toISOString(),
          },
        },
      });
    }

    const posthog = getPostHogClient();
    if (posthog) {
      posthog.capture({
        distinctId: user.email,
        event: "user_deleted",
        properties: {
          email: user.email,
          name: user.name,
        },
      });
      await posthog.flush();
    }
  } catch (err) {
    reportAuthSideEffectFailure("user-deleted-tracking", err);
  }
}

/**
 * Track user signup event in PostHog.
 * Non-blocking - failures are logged but don't affect auth flow.
 */
async function trackPostHogSignup(
  user: {
    email: string;
    name: string | null;
    method: "email" | "google" | "github" | "passkey";
  },
  attribution?: Attribution | null
) {
  try {
    const posthog = getPostHogClient();
    if (!posthog) {
      return;
    }

    const safeAttribution = attribution
      ? {
          utm_source: attribution.utm_source,
          utm_medium: attribution.utm_medium,
          utm_campaign: attribution.utm_campaign,
          utm_content: attribution.utm_content,
          utm_term: attribution.utm_term,
          ref: attribution.ref,
          referrer: attribution.referrer,
          landing_page: attribution.landing_page,
          timestamp: attribution.timestamp,
        }
      : undefined;

    posthog.identify({
      distinctId: user.email,
      properties: {
        email: user.email,
        name: user.name,
        ...safeAttribution,
      },
    });

    posthog.capture({
      distinctId: user.email,
      event: "user_signed_up",
      properties: {
        email: user.email,
        name: user.name,
        method: user.method,
        ...safeAttribution,
      },
    });

    await posthog.flush();
  } catch (err) {
    reportAuthSideEffectFailure("posthog-signup-tracking", err);
  }
}

/**
 * Check if this is a new device/IP for the user.
 * Returns true if either IP or user agent is different from all previous sessions.
 */
async function isNewDeviceOrIp(
  userId: string,
  currentIp?: string,
  currentUserAgent?: string
): Promise<boolean> {
  try {
    // Get user's previous sessions (excluding the current one being created)
    const previousSessions = await db.query.session.findMany({
      where: eq(schema.session.userId, userId),
      orderBy: [desc(schema.session.createdAt)],
      limit: 10, // Check last 10 sessions
    });

    if (previousSessions.length === 0) {
      // First session ever - don't alert (this is likely initial signup)
      return false;
    }

    // Check if current IP or user agent is new
    const knownIps = new Set(
      previousSessions.map((s) => s.ipAddress).filter(Boolean)
    );
    const knownAgents = new Set(
      previousSessions.map((s) => s.userAgent).filter(Boolean)
    );

    const isNewIp = currentIp && !knownIps.has(currentIp);
    const isNewAgent = currentUserAgent && !knownAgents.has(currentUserAgent);

    return Boolean(isNewIp || isNewAgent);
  } catch (error) {
    reportAuthSideEffectFailure("new-device-check", error);
    return false;
  }
}

/**
 * Write auth.login audit log rows for every org the user belongs to.
 * Exported for testability — called from session.create.after hook.
 * Failures are silently swallowed so a DB issue never breaks login.
 */
/**
 * Send an in-app "new sign-in" notification through `notifyUser`, which runs
 * on the notifications-only instance in `./notify`. `auth` does not exist
 * inside its own config, so the login path cannot reach the full instance
 * either; the notifications-only one is what makes `auth.api.notify` (and its
 * email route) available here. Fire-and-forget like the audit log: a failure
 * is reported and never reaches the session hook.
 */
export async function createLoginNotification(
  userId: string,
  ipAddress?: string,
  userAgent?: string
): Promise<void> {
  try {
    await notifyUser({
      userId,
      type: "security.new_device_login",
      title: "New sign-in to your account",
      body: `From ${ipAddress ?? "an unknown IP"}. If this wasn't you, review your sessions.`,
      href: "/settings/security",
      data: {
        ipAddress: ipAddress ?? null,
        userAgent: userAgent ?? null,
      },
    });
  } catch (error) {
    reportAuthSideEffectFailure("login notification", error);
  }
}

export async function writeLoginAuditLogs(
  userId: string,
  sessionId: string,
  userEmail: string
): Promise<void> {
  // biome-ignore lint/plugin: a login is recorded in every organization the user belongs to, so this reads the user's own memberships.
  const orgs = await db.query.member.findMany({
    where: eq(member.userId, userId),
    columns: { organizationId: true },
  });
  for (const { organizationId } of orgs) {
    await db
      .insert(auditLog)
      .values({
        organizationId,
        userId,
        actorEmail: userEmail,
        action: "auth.login",
        resource: "session",
        resourceId: sessionId,
        metadata: { userId },
        ipAddress: null,
        userAgent: null,
      })
      .catch(() => {});
  }
}

/**
 * Decides whether SCIM provisioning may attach to a Wraps user that already
 * exists with the pushed email address, and on what basis.
 *
 * Without a policy the plugin refuses every match, so SCIM `Create` 409s on
 * most of an org's team the day they turn it on. The plugin's `true` shortcut
 * is not usable here: in a multi-tenant app it would let any org's SCIM token
 * claim — and then deactivate or delete — an account belonging to someone
 * outside that org, purely by pushing their email address.
 *
 * - `"domain"`: the address is at a domain this org has proven it owns via
 *   DNS TXT (same domain-claim model as Google Workspace, Okta and Slack).
 *   Checked first, so a member on the domain keeps this basis.
 * - `"member"`: already a member of the org, off its verified domains. The
 *   user row is global and other orgs share it, so this basis links without
 *   handing the org's directory the user's profile.
 * - `null`: neither; the org's directory may not attach.
 *
 * Exported for testing; called from `resolveScimUser` below, which is what
 * the plugin's `identity.resolveUser` hook is actually wired to.
 */
export async function shouldLinkScimUser({
  user,
  email,
  provider,
}: {
  user: { id: string };
  email: string;
  provider: { organizationId?: string };
}): Promise<"domain" | "member" | null> {
  const organizationId = provider.organizationId;
  // Personal (non-org) tokens have no tenant to check the claim against.
  if (!organizationId) {
    return null;
  }

  const domain = email.split("@")[1]?.toLowerCase();
  if (domain) {
    // Compared in JS, not SQL: `domain` is stored exactly as the admin typed
    // it into the SSO form, so an `eq` would miss on casing.
    const providers = await db.query.ssoProvider.findMany({
      where: eq(ssoSchema.ssoProvider.organizationId, organizationId),
    });
    if (
      providers.some(
        (p) => p.domainVerified && p.domain.toLowerCase() === domain
      )
    ) {
      return "domain";
    }
  }

  const membership = await db.query.member.findFirst({
    where: and(
      eq(member.userId, user.id),
      eq(member.organizationId, organizationId)
    ),
  });
  return membership ? "member" : null;
}

/**
 * better-auth 1.7's `identity.resolveUser` hook: given an incoming SCIM
 * resource, decide whether to create a new user or link an existing one.
 * The plugin hands us no candidate user, so this function does the email
 * lookup, then applies `shouldLinkScimUser`'s policy.
 *
 * The link's `profile` is the org directory's authority over the global user
 * row: `manage` lets its pushes rewrite the user's email and name, `preserve`
 * links without that. Only a verified-domain basis gets `manage`.
 */
export async function resolveScimUser(input: {
  provisioningDomainId: string;
  resource: SCIMCanonicalUser;
}): Promise<
  | { action: "create" }
  | { action: "link"; userId: string; profile: "manage" | "preserve" }
> {
  const organizationId = input.provisioningDomainId;
  const email = input.resource.primaryEmail?.toLowerCase();
  if (!email) {
    return { action: "create" };
  }

  const existing = await db.query.user.findFirst({
    where: eq(schema.user.email, email),
  });
  if (!existing) {
    return { action: "create" };
  }

  const basis = await shouldLinkScimUser({
    user: { id: existing.id },
    email,
    provider: { organizationId },
  });

  if (basis) {
    return {
      action: "link",
      userId: existing.id,
      profile: basis === "domain" ? "manage" : "preserve",
    };
  }

  // Policy refuses. We cannot return `create` — the email is taken and the
  // insert would collide on `user.email`. 409 is what 1.6 produced here.
  //
  // The body must be SCIM-shaped or the IdP cannot parse it. 1.6.23 threw
  // `SCIMAPIError("CONFLICT", { detail, scimType: "uniqueness" })`; 1.7's
  // equivalent helper (`createSCIMError`) is NOT exported from the package,
  // so construct the same body by hand rather than passing `{ message }`.
  //
  // This must be a thrown APIError, never a bare Error: the plugin's
  // `runSCIMApplicationCallback` re-throws APIError untouched but converts
  // anything else into an opaque 500, which an IdP will retry.
  throw new APIError("CONFLICT", {
    schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"],
    status: "409",
    scimType: "uniqueness",
    detail: "A user with this email exists outside this organization",
  });
}

/** The SCIM plugin connection an org's token resolves to. */
function scimConnectionId(organizationId: string): string {
  return `scim-${organizationId}`;
}

/**
 * better-auth 1.7's application-owned SCIM bearer verifier: resolves the
 * incoming token to its `scim_provider` row and reports the provisioning
 * connection back to the plugin.
 *
 * `provisioningDomainId` MUST be the organization id — it is the tenancy
 * boundary the plugin scopes every provisioned row by, and `resolveScimUser`
 * reads it back as the org to authorize against. Using anything else
 * silently breaks multi-tenant isolation.
 *
 * Exported for testing; wired in as `scim({ authentication: { verifyBearerToken } })`
 * below.
 */
export async function verifyScimBearerToken({ token }: { token: string }) {
  const row = await findScimProviderByToken(token);
  if (!row) {
    return null;
  }
  return {
    connection: {
      id: scimConnectionId(row.organizationId),
      provisioningDomainId: row.organizationId,
    },
    credentialId: row.id,
    scopes: [
      "scim.users.read",
      "scim.users.write",
      "scim.groups.read",
      "scim.groups.write",
    ] as const,
  };
}

/**
 * The SCIM projection: an org's directory decides who stays in that org.
 * When a user has no active source left in the org (`active: false` after a
 * deactivate, or after a DELETE), their member row in that org is deleted
 * through the SCIM transaction, so it rolls back with the SCIM write. Rows in
 * other orgs are never touched, and an active source grants nothing: users
 * join an org through invites and SSO sign-in.
 *
 * The org's last owner is kept and the kept row is reported. While the org's
 * connection is being retired (org close or delete) the owner is kept
 * silently: the org row is about to go.
 *
 * Exported for testing; wired in as `scim({ projection: { reconcileUser } })`.
 */
export async function reconcileScimMembership(
  input: SCIMProjectedUserState,
  { database }: SCIMTransactionContext
): Promise<void> {
  if (input.active) {
    return;
  }
  const organizationId = input.provisioningDomainId;
  const row = await database.findOne<{ id: string; role: string }>({
    model: "member",
    where: [
      { field: "organizationId", value: organizationId },
      { field: "userId", value: input.userId },
    ],
  });
  if (!row) {
    return;
  }
  if (isOwner(row.role)) {
    const owners = await database.findMany<{ userId: string; role: string }>({
      model: "member",
      where: [
        { field: "organizationId", value: organizationId },
        { field: "role", value: "owner", operator: "contains" },
      ],
    });
    const otherOwner = owners.some(
      (m) => m.userId !== input.userId && isOwner(m.role)
    );
    if (!otherOwner) {
      const retiring = await database.findOne({
        model: "scimConnectionBinding",
        where: [
          { field: "provisioningDomainId", value: organizationId },
          { field: "decommissionStatus", value: "active", operator: "ne" },
        ],
      });
      if (!retiring) {
        reportAuthSideEffectFailure(
          "scim-last-owner",
          new Error(
            `SCIM deprovisioning kept the last owner: org ${organizationId}, user ${input.userId}`
          )
        );
      }
      return;
    }
  }
  await database.delete({
    model: "member",
    where: [{ field: "id", value: row.id }],
  });
}

/**
 * Whether an address is on one of an SSO provider's domains: the provider's
 * comma-separated list, each matching itself and its subdomains, as the SSO
 * plugin's own trust check reads it.
 */
function isOnProviderDomain(email: string, domains: string): boolean {
  const host = email.split("@")[1]?.trim().toLowerCase();
  if (!host) {
    return false;
  }
  return domains
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean)
    .some((d) => host === d || host.endsWith(`.${d}`));
}

/**
 * SSO sign-in's link decision (`sso({ resolveUser })`, OIDC and SAML). A
 * login whose address is on the provider's verified domain links onto the
 * Wraps user with that email even when its email is unverified: SCIM creates
 * users unverified, and the org proved it owns the domain. `preserve` keeps
 * the local name and email. Every other login is left to better-auth's
 * account-linking gate, which links only onto a verified local email.
 *
 * Reads through the SSO plugin's transaction handle. Exported for testing.
 */
export async function resolveSsoUser(
  input: SSOUserResolutionInput,
  { database }: SSOUserResolutionContext
): Promise<SSOUserResolution> {
  const provider = await database.findOne<{
    domain: string;
    domainVerified: boolean;
  }>({
    model: "ssoProvider",
    where: [{ field: "providerId", value: input.providerId }],
  });
  const email = input.providerUser.email.toLowerCase();
  if (
    !(provider?.domainVerified && isOnProviderDomain(email, provider.domain))
  ) {
    return { action: "continue" };
  }
  const local = await database.findOne<{ id: string }>({
    model: "user",
    where: [{ field: "email", value: email }],
  });
  if (!local) {
    return { action: "continue" };
  }
  return { action: "link", userId: local.id, profile: "preserve" };
}

// `betterAuth<BetterAuthOptions>` erases plugin endpoint types from `auth.api`.
type ScimServerApi = {
  decommissionSCIMConnection(input: {
    body: { connectionId: string; provisioningDomainId: string };
  }): Promise<{ status: "reconciling" | "complete" }>;
};

/**
 * Retire an org's SCIM connection when the org goes: its sources stop
 * counting, the profiles it managed are released for other orgs, its member
 * rows go (`reconcileScimMembership`) and users with no other active source
 * are signed out. Permanent for the connection, so callers run it only once
 * the org's deletion no longer depends on anything else (after the Stripe
 * cancels). A connection another worker is still retiring is reported.
 */
async function retireScimConnection(organizationId: string): Promise<void> {
  const result = await (
    auth.api as unknown as ScimServerApi
  ).decommissionSCIMConnection({
    body: {
      connectionId: scimConnectionId(organizationId),
      provisioningDomainId: organizationId,
    },
  });
  if (result.status !== "complete") {
    reportAuthSideEffectFailure(
      "scim-decommission",
      new Error(
        `SCIM connection for org ${organizationId} is still ${result.status}`
      )
    );
  }
}

// Only initialize Stripe client if the secret key is available
// This prevents build-time errors when env vars aren't set (e.g., during Next.js static generation)
const stripeClient = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, {
      apiVersion: "2025-10-29.clover",
      typescript: true,
    })
  : null;

/**
 * Subscription plan configuration for Stripe billing.
 * Exported for testing and reference.
 */
export const subscriptionPlans = [
  {
    name: "starter",
    priceId: process.env.STRIPE_STARTER_PRICE_ID,
    annualDiscountPriceId: process.env.STRIPE_STARTER_ANNUAL_PRICE_ID,
    limits: {
      emails: -1, // Unlimited (they pay AWS)
      awsAccounts: 1,
      aiMessages: 50,
      bulkBatchSize: 100,
      members: -1, // Unlimited (we don't gate on team size)
    },
  },
  {
    name: "growth",
    priceId: process.env.STRIPE_GROWTH_PRICE_ID,
    annualDiscountPriceId: process.env.STRIPE_GROWTH_ANNUAL_PRICE_ID,
    limits: {
      emails: -1, // Unlimited (they pay AWS)
      awsAccounts: 3,
      aiMessages: 250,
      bulkBatchSize: 1000,
      members: -1, // Unlimited (we don't gate on team size)
    },
  },
  {
    name: "scale",
    priceId: process.env.STRIPE_SCALE_PRICE_ID,
    annualDiscountPriceId: process.env.STRIPE_SCALE_ANNUAL_PRICE_ID,
    limits: {
      emails: -1, // Unlimited
      awsAccounts: -1, // Unlimited
      aiMessages: 1000,
      bulkBatchSize: 10_000,
      members: -1, // Unlimited
    },
  },
  {
    name: "pro",
    priceId: process.env.STRIPE_PRO_PRICE_ID,
    annualDiscountPriceId: process.env.STRIPE_PRO_ANNUAL_PRICE_ID,
    limits: {
      emails: -1,
      awsAccounts: 3,
      aiMessages: 250,
      bulkBatchSize: 2000,
      members: -1,
    },
  },
  {
    name: "business",
    priceId: process.env.STRIPE_BUSINESS_PRICE_ID,
    annualDiscountPriceId: process.env.STRIPE_BUSINESS_ANNUAL_PRICE_ID,
    limits: {
      emails: -1,
      awsAccounts: -1,
      aiMessages: 1000,
      bulkBatchSize: 10_000,
      members: -1,
    },
  },
] as const;

/**
 * Identity-provider origins the SSO plugin is allowed to reach.
 *
 * The SSO plugin refuses to fetch an OIDC discovery document — and refuses
 * every endpoint URL *inside* that document — unless the origin appears in
 * `trustedOrigins`. An issuer missing here makes `registerSSOProvider` fail
 * outright with "Untrusted OIDC discovery URL", the org never gets an
 * `sso_provider` row, and SCIM (which we only offer on top of a verified SSO
 * provider) is unreachable.
 *
 * This list is an allowlist because 6d79604d (2026-04-27) replaced a
 * `trustedOrigins` *function* that returned `https://*` on `/sso/` paths. That
 * accepted every IdP; narrowing it to five patterns silently dropped support
 * for everything else, with "can be added as needed" as the migration plan and
 * no way to do the adding without a code change. Hence
 * WRAPS_SSO_TRUSTED_ORIGINS below.
 *
 * Google is the reason this list carries more than issuer hosts: its issuer is
 * `accounts.google.com` but its discovery document points `token_endpoint` at
 * `oauth2.googleapis.com` and `userinfo_endpoint` at `openidconnect.googleapis.com`.
 * With only the issuer trusted, discovery got one step further and then failed
 * on the token endpoint.
 */
const IDP_TRUSTED_ORIGINS = [
  // Okta. `*.okta.com` covers US cell tenants only — EMEA tenants are served
  // from okta-emea.com and gov tenants from okta-gov.com, both of which are
  // ordinary paid Okta, not an edge case. Custom Okta domains (login.acme.com)
  // are unmatchable by any pattern and need WRAPS_SSO_TRUSTED_ORIGINS.
  "https://*.okta.com",
  "https://*.okta-emea.com",
  "https://*.okta-gov.com",
  "https://*.oktapreview.com",
  // Microsoft Entra ID — issuer, token, and JWKS all live on this host.
  "https://login.microsoftonline.com",
  // Google Workspace: issuer plus the two other hosts its discovery doc names.
  "https://accounts.google.com",
  "https://oauth2.googleapis.com",
  "https://openidconnect.googleapis.com",
  "https://www.googleapis.com",
  "https://*.auth0.com",
  "https://*.onelogin.com",
  "https://oauth.id.jumpcloud.com",
  "https://*.pingone.com",
  "https://*.pingidentity.com",
  "https://*.workos.com",
];

/**
 * Extra IdP origins from the environment, comma-separated.
 *
 * Self-hosted deployments are the case the built-in list cannot serve: an
 * enterprise running Keycloak at `sso.internal.example.com`, or Okta on a
 * custom domain, has an issuer nobody can enumerate ahead of time. Without this
 * their only route to working SSO is forking `packages/auth` and rebuilding.
 *
 * Values are origins (`https://sso.example.com`) or better-auth wildcard
 * patterns (`https://*.example.com`); anything that is not `http(s)` is dropped
 * rather than handed to better-auth, since a malformed entry there silently
 * widens nothing and hides the typo.
 */
function extraTrustedIdpOrigins(): string[] {
  return (process.env.WRAPS_SSO_TRUSTED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim().replace(/\/+$/, ""))
    .filter((origin) => /^https?:\/\/.+/.test(origin));
}

// The auth route in `apps/web` reports the `state_not_found` redirect that follows
// these. Other "Failed to parse state" errors are real failures: match on the code.
function isMissingStateLog(message: string, error: Error | undefined): boolean {
  return (
    message === "State not found" ||
    (message === "Failed to parse state" &&
      error !== undefined &&
      "code" in error &&
      error.code === "state_not_found")
  );
}

/**
 * better-auth catches its own failures. An OAuth callback that cannot query
 * the database logs and redirects to `/auth?error=internal_server_error`; an
 * endpoint that throws logs and answers 500. Neither reaches Sentry, so the
 * 1.7.1 `account.issuer` break stopped every signup for nine days in silence.
 * Error-level entries are reported here, except a missing state (above);
 * everything still goes to the console.
 */
export function logAuthEvent(
  level: "debug" | "info" | "warn" | "error",
  message: string,
  ...args: unknown[]
): void {
  const line = `[better-auth] ${message}`;
  if (level !== "error") {
    console.warn(line, ...args);
    return;
  }
  console.error(line, ...args);
  const error = args.find((arg) => arg instanceof Error);
  if (isMissingStateLog(message, error)) {
    return;
  }
  captureException(error ?? new Error(line), {
    tags: { feature: "better-auth" },
    extra: { message },
  });
}

/**
 * better-auth's base name for the signed cookie it sets between the password
 * step and the second factor (`plugins/two-factor/constant.mjs`; not
 * exported). Production adds a `__Secure-` prefix, so the full name always
 * comes from `createAuthCookie`.
 */
const TWO_FACTOR_COOKIE = "two_factor";

/** Which of better-auth's cookies the request that created a session carried. */
function signInCookiesOf(
  context: GenericEndpointContext | null | undefined
): SignInCookies {
  const cookieHeader = (context?.headers ?? context?.request?.headers)?.get(
    "cookie"
  );
  if (!(context && cookieHeader)) {
    return { twoFactor: false, sessionToken: false };
  }
  const cookies = parseCookies(cookieHeader);
  return {
    twoFactor: cookies.has(
      context.context.createAuthCookie(TWO_FACTOR_COOKIE).name
    ),
    sessionToken: cookies.has(context.context.authCookies.sessionToken.name),
  };
}

/**
 * Step-up: a session created by a real sign-in starts verified. Rotations
 * (change-password, 2FA enable) stay null = stale.
 */
async function stampSignInSession(
  session: { id: string; createdAt: Date },
  context: GenericEndpointContext | null | undefined
): Promise<void> {
  try {
    if (isSignInPath(context?.path, signInCookiesOf(context))) {
      await markSessionVerified(session.id, session.createdAt);
    }
  } catch (error) {
    // The session is just stale; never fail the sign-in.
    reportAuthSideEffectFailure("step-up-stamp", error);
  }
}

/**
 * Step-up: endpoint paths (the route template, `ctx.path`) that need a sign-in
 * from the last 10 minutes. They grant lasting access or take over the
 * account. `/scim/generate-token` does not exist in @better-auth/scim 1.7.16;
 * the dashboard's `generateScimToken` action is that gate.
 */
const STEP_UP_GATED_PATHS: ReadonlySet<string> = new Set([
  "/device/approve",
  "/passkey/generate-register-options",
  "/passkey/verify-registration",
  "/two-factor/enable",
  "/two-factor/disable",
  "/two-factor/get-totp-uri",
  "/two-factor/generate-backup-codes",
  "/change-email",
  "/link-social",
  "/unlink-account",
  "/delete-user",
  "/sso/register",
  // Returns every active session's token, a fresh sibling's included, which
  // would let a stale session borrow that sibling's step-up.
  "/list-sessions",
]);

/**
 * Nothing in the app calls these over HTTP. `disabledPaths` 404s them in the
 * router; the hook repeats that for HTTP requests. Server-side `auth.api`
 * calls stay allowed. `/verify-password` is `scope: "server"` but better-call
 * still routes it over HTTP, where it is an unthrottled password oracle for
 * any session cookie, stale or not.
 */
const DISABLED_PATHS = [
  "/organization/invite-member",
  "/sso/update-provider",
  // The dashboard action revokes the org's SCIM token with its last provider.
  "/sso/delete-provider",
  "/verify-password",
];

const SCIM_USER_PATH = "/scim/v2/Users/:userId";
const SCIM_USER_WRITES = new Set(["PATCH", "PUT", "DELETE"]);
const BEARER_TOKEN = /^Bearer\s+(.+)$/i;
/**
 * The SCIM plugin's `onResponse` gives a response carrying this header the
 * SCIM media type. A before-hook throw skips the plugin's after-hook that
 * normally sets it, so the guard's 404 sets it itself.
 */
const SCIM_RESPONSE_MARKER = "x-better-auth-scim-response";

/**
 * An org's SCIM directory can't act on a linked user who is no longer a
 * member of the org, isn't on one of its verified SSO domains, and belongs to
 * another org: PATCH, PUT and DELETE on `/Users/:userId` answer the plugin's
 * SCIM 404 and change nothing.
 *
 * With deprovisioning removing membership, that covers this case: once org
 * A's IdP deactivates an off-domain user who belongs to another org, A's IdP
 * can't reactivate or delete them through SCIM. They rejoin A through an SSO
 * sign-in with A's provider only if their account is already linked to it
 * (the SSO plugin adds the org's member on every sign-in); otherwise an admin
 * re-invites them. A user on A's verified domain, or in no other org, can
 * still be reactivated through SCIM, which restores the SCIM record but not
 * the member row: that also comes back with an SSO sign-in or an invite.
 *
 * Runs in `hooks.before`, ahead of the plugin's authentication, so it
 * resolves the bearer token with the plugin's own verifier and falls through
 * on an unknown token for the plugin to answer 401. `:userId` is the
 * `scim_user` id within the org's connection.
 */
async function refuseScimWriteToDepartedUser(
  ctx: GenericEndpointContext
): Promise<void> {
  const request = ctx.request;
  if (
    !request ||
    ctx.path !== SCIM_USER_PATH ||
    !SCIM_USER_WRITES.has(request.method)
  ) {
    return;
  }
  const token = request.headers.get("authorization")?.match(BEARER_TOKEN)?.[1];
  const scimUserId = ctx.params?.userId;
  if (!(token && typeof scimUserId === "string")) {
    return;
  }
  const verified = await verifyScimBearerToken({ token });
  if (!verified) {
    return;
  }
  const { id: connectionId, provisioningDomainId: organizationId } =
    verified.connection;
  const linked = await db.query.scimUser.findFirst({
    where: and(
      eq(scimSchema.scimUser.id, scimUserId),
      eq(scimSchema.scimUser.connectionId, connectionId)
    ),
    columns: { userId: true },
  });
  const target = linked
    ? await db.query.user.findFirst({
        where: eq(schema.user.id, linked.userId),
        columns: { id: true, email: true },
      })
    : undefined;
  if (!target) {
    return;
  }
  const basis = await shouldLinkScimUser({
    user: { id: target.id },
    email: target.email,
    provider: { organizationId },
  });
  if (basis) {
    return;
  }
  const elsewhere = await db.query.member.findFirst({
    where: and(
      eq(member.userId, target.id),
      ne(member.organizationId, organizationId)
    ),
    columns: { id: true },
  });
  if (!elsewhere) {
    return;
  }
  throw new APIError(
    "NOT_FOUND",
    {
      schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"],
      status: "404",
      detail: "SCIM User not found",
    },
    { [SCIM_RESPONSE_MARKER]: "1" }
  );
}

/**
 * A password-reset link carries a live reset token, so its redirect may go
 * only to a safe relative path or a Wraps origin (`BETTER_AUTH_URL`,
 * `CORS_ORIGIN`). Checked when the reset is requested (`redirectTo`) and when
 * the emailed link is followed (`callbackURL`), for HTTP requests only. An
 * empty value is allowed: better-auth then uses its own error page.
 */
function assertResetRedirectAllowed(ctx: GenericEndpointContext): void {
  if (!ctx.request) {
    return;
  }
  let targets: unknown[];
  let error: (typeof BASE_ERROR_CODES)[keyof typeof BASE_ERROR_CODES];
  if (ctx.path === "/request-password-reset") {
    targets = [ctx.body?.redirectTo];
    error = BASE_ERROR_CODES.INVALID_REDIRECT_URL;
  } else if (ctx.path === "/reset-password/:token") {
    // Every value: a repeated parameter must not slip one past the check.
    targets = new URL(ctx.request.url).searchParams.getAll("callbackURL");
    error = BASE_ERROR_CODES.INVALID_CALLBACK_URL;
  } else {
    return;
  }
  const allowedOrigins = [ctx.context.baseURL, process.env.CORS_ORIGIN]
    .filter((v): v is string => !!v && URL.canParse(v))
    .map((v) => new URL(v).origin);
  const allowed = (target: unknown): boolean =>
    target === undefined ||
    target === null ||
    target === "" ||
    (typeof target === "string" &&
      (safeReturnTo(target, ctx.context.baseURL) !== null ||
        (URL.canParse(target) &&
          allowedOrigins.includes(new URL(target).origin))));
  if (!targets.every(allowed)) {
    throw APIError.from("FORBIDDEN", error);
  }
}

/**
 * One `hooks.before` middleware runs for every endpoint. It runs before
 * `bearer()` turns an `Authorization` header into a session cookie, so it
 * cannot see a bearer session: gated paths refuse the header outright.
 */
const stepUpGate = createAuthMiddleware(async (ctx) => {
  await refuseScimWriteToDepartedUser(ctx);
  if (ctx.request && DISABLED_PATHS.includes(ctx.path)) {
    throw new APIError("NOT_FOUND");
  }
  assertResetRedirectAllowed(ctx);
  if (!STEP_UP_GATED_PATHS.has(ctx.path)) {
    return;
  }
  if (
    ctx.headers?.has("authorization") ||
    ctx.request?.headers.has("authorization")
  ) {
    throw APIError.from("FORBIDDEN", {
      code: "BEARER_NOT_ACCEPTED",
      message: "This action needs a signed-in browser session.",
    });
  }
  // getSessionFromCtx turns a failed read into null; refuse rather than let
  // the endpoint re-read and run unchecked.
  const session = await getSessionFromCtx(ctx);
  if (!session) {
    throw APIError.from("UNAUTHORIZED", {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
    });
  }
  const stepUp = await requireRecentAuth(session.session.id);
  if (!stepUp.ok) {
    throw APIError.from("FORBIDDEN", {
      code: REAUTH_REQUIRED,
      message: "This action needs a sign-in from the last 10 minutes.",
    });
  }
});

/** A failed auth side effect (email, tracking, alert) — logged and reported. */
export function reportAuthSideEffectFailure(
  operation: string,
  error: unknown
): void {
  console.error(`[auth] ${operation} failed:`, error);
  captureException(error instanceof Error ? error : new Error(String(error)), {
    tags: { feature: "better-auth", operation },
  });
}

/** Shared by `passkey()` and `stepUp()` so both verify assertions the same way. */
const passkeyConfig = {
  rpID: process.env.PASSKEY_RP_ID || "localhost",
  rpName: process.env.PASSKEY_RP_NAME || "Wraps",
  origin: process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000",
};

export const auth = betterAuth<BetterAuthOptions>({
  baseURL: process.env.BETTER_AUTH_URL,
  logger: { log: logAuthEvent },
  database: drizzleAdapter(db, {
    provider: "pg",
    schema: { ...schema, ...ssoSchema, ...scimSchema },
    // better-auth 1.7's SCIM plugin requires native interactive
    // transactions from the adapter (its own construction throws
    // "requires a database adapter with native transaction support"
    // without this) — this option defaults to false in the drizzle
    // adapter regardless of what the underlying driver supports. This repo
    // is Drizzle over node-postgres against real Postgres (Neon), which
    // supports standard multi-statement transactions natively; the named
    // exclusion in better-auth's upgrade guide is Cloudflare D1, not this.
    transaction: true,
  }),
  user: {
    changeEmail: {
      enabled: true,
    },
    deleteUser: {
      enabled: true,
      beforeDelete: async (user) => {
        await closeOrganizationsOwnedBy(
          stripeClient,
          user.id,
          retireScimConnection
        );
      },
      afterDelete: async (user) => {
        await trackUserDeleted({
          email: user.email,
          name: user.name,
        });
      },
    },
  },
  // Land auth-flow error redirects on the sign-in page, which maps the codes
  // to human messages. Without this, the SSO callback falls back to
  // better-auth's `/api/auth/error`, whose sanitizer rejects codes containing
  // spaces ("account not linked") and rewrites them to an unmappable
  // `/?error=UNKNOWN`. The SSO callback prefers this URL and forwards its
  // codes raw.
  onAPIError: {
    errorURL: "/auth",
    // Setting onError replaces better-auth's own logging (router onError in
    // better-auth/dist/api/index.mjs), so this must log as well as report.
    // Its value over logAuthEvent: the schema-mismatch branch there logs only
    // e.message, so the stack of the exact bug class that caused the
    // 2026-09 signup outage was lost.
    onError: (error) => {
      if (isAPIError(error) && error.status !== "INTERNAL_SERVER_ERROR") {
        return;
      }
      console.error("[better-auth] API error", error);
      captureException(error, {
        tags: { feature: "better-auth", source: "onAPIError" },
      });
    },
  },
  session: {
    cookieCache: {
      enabled: true,
      maxAge: 5 * 60, // 5 minutes — avoids DB query on every getSession call
    },
    // Off: better-auth's check measures session age from createdAt, so it
    // would refuse passkey register after a step-up on any session over a day
    // old. `stepUpGate` guards what it covered (passkey register,
    // /unlink-account, /delete-user without a password, /list-sessions).
    freshAge: 0,
  },
  disabledPaths: DISABLED_PATHS,
  hooks: { before: stepUpGate },
  trustedOrigins: [
    process.env.CORS_ORIGIN,
    ...IDP_TRUSTED_ORIGINS,
    ...extraTrustedIdpOrigins(),
  ].filter((v): v is string => !!v),
  socialProviders: {
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID as string,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET as string,
    },
    github: {
      clientId: process.env.GITHUB_CLIENT_ID as string,
      clientSecret: process.env.GITHUB_CLIENT_SECRET as string,
    },
  },
  emailAndPassword: {
    enabled: true,
    requireEmailVerification: false,
    // A completed reset signs out every session, CLI device sessions included.
    revokeSessionsOnPasswordReset: true,
    sendResetPassword: async ({ user, url }) => {
      try {
        const wraps = await getWrapsClient();
        await wraps.sendTemplate({
          from: process.env.AUTH_EMAIL_FROM as string,
          to: user.email,
          template: "password-reset",
          configurationSetName: process.env.AUTH_EMAIL_CONFIGURATION_SET,
          templateData: {
            privacyUrl: "https://wraps.dev/privacy",
            resetPasswordUrl: url,
            name: user.name,
            email: user.email,
          },
        });
      } catch (error) {
        reportAuthSideEffectFailure("password-reset-email", error);
      }
    },
    onPasswordReset: async ({ user }) => {
      try {
        const wraps = await getWrapsClient();
        await wraps.sendTemplate({
          from: process.env.AUTH_EMAIL_FROM as string,
          to: user.email,
          template: "password-changed",
          configurationSetName: process.env.AUTH_EMAIL_CONFIGURATION_SET,
          templateData: {
            name: user.name,
            email: user.email,
          },
        });
      } catch (error) {
        reportAuthSideEffectFailure("password-changed-email", error);
      }
    },
  },
  emailVerification: {
    sendVerificationEmail: async ({ user, url }) => {
      // Dynamic import to avoid bundling email package in edge/middleware
      const { sendVerificationEmail } = await import(
        "@wraps/email/emails/verification"
      );
      await sendVerificationEmail({
        to: user.email,
        url,
        name: user.name,
      });
    },
  },
  plugins: [
    haveIBeenPwned({
      customPasswordCompromisedMessage:
        "This password has been exposed in a data breach. Please choose a more secure password.",
    }),
    // Upserts the Wraps contact and emits user.signup, which is what triggers
    // the welcome-series workflow. `attribution: true` reads the
    // wraps_attribution cookie the marketing site sets on first touch, so the
    // contact record carries the campaign that produced the signup.
    //
    // Its database hooks are additive — better-auth collects plugin hooks and
    // this file's own `databaseHooks` into one list and runs both.
    wrapsContactSync({
      apiKey: process.env.WRAPS_API_KEY,
      eventName: "user.signup",
      topicSlugs: ["wraps-product-updates"],
      attribution: true,
      properties: (user) => ({
        name: user.name || undefined,
        signupAt: new Date().toISOString(),
        source: "web",
      }),
      onError: (error, { stage }) =>
        reportAuthSideEffectFailure(`contact-sync:${stage}`, error),
    }),
    lastLoginMethod({
      storeInDatabase: true,
    }),
    passkey(passkeyConfig),
    // Re-verify for step-up auth; checks passkeys with the same rpID/origin.
    stepUp({ passkey: passkeyConfig }),
    twoFactor({
      issuer: "Wraps",
    }),
    organization({
      ac,
      roles,
      organizationHooks: {
        // The subscription row cascades with the org; Stripe would keep billing.
        // The SCIM connection is retired after the cancels: it is permanent.
        beforeDeleteOrganization: async ({ organization: org }) => {
          await cancelOrganizationSubscriptions(stripeClient, org.id);
          await retireScimConnection(org.id);
        },
      },
    }),
    // Not used for SCIM: @better-auth/scim never writes `banned`, and SCIM
    // deprovisioning removes org membership instead (`reconcileScimMembership`).
    // Its columns are in the schema; dropping the plugin is a separate change.
    //
    // Keeping it from becoming a platform-admin surface takes `roles`, not
    // `adminRoles`. `adminRoles` only decides whether a *target* account is
    // treated as an admin (impersonation protection); it is not consulted when
    // authorizing the caller. That goes through `hasPermission`, which resolves
    // `user.role` against this map — and better-auth's default map carries an
    // `admin` role holding cross-tenant list/ban/impersonate/set-password over
    // every user in the database.
    //
    // Handing it only `user` (better-auth's own empty-permission role) means
    // `user.role = "admin"` resolves to nothing and authorizes nothing, so a
    // stray DB edit or a future feature that starts writing `role` cannot open
    // that door by accident. Tenancy stays the organization plugin's job.
    admin({ adminRoles: [], roles: { user: userAc } }),
    inbox(notificationsOptions),
    sso({
      domainVerification: { enabled: true },
      // Links logins on the provider's verified domain onto existing users;
      // any other login falls back to better-auth's own account-linking check.
      resolveUser: resolveSsoUser,
      organizationProvisioning: { disabled: false, defaultRole: "member" },
      provisionUser: async ({ user, userInfo }) => {
        if (userInfo.given_name || userInfo.family_name) {
          await db
            .update(schema.user)
            .set({
              name:
                [userInfo.given_name, userInfo.family_name]
                  .filter(Boolean)
                  .join(" ") || user.name,
            })
            .where(eq(schema.user.id, user.id));
        }
      },
    }),
    scim({
      // Empty: the application verifier below resolves the connection for
      // every request, which the plugin explicitly supports.
      connections: [],
      authentication: { verifyBearerToken: verifyScimBearerToken },
      identity: { resolveUser: resolveScimUser },
      projection: { reconcileUser: reconcileScimMembership },
    }),
    bearer(),
    deviceAuthorization({
      verificationUri: "/device",
      expiresIn: "15m",
      interval: "3s",
      userCodeLength: 8,
      validateClient: async (clientId) => clientId === "wraps-cli",
    }),
    // Only include Stripe plugin if the client and webhook secret are both available
    ...(stripeClient && process.env.STRIPE_WEBHOOK_SECRET
      ? [
          stripe({
            stripeClient,
            stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
            onEvent: onStripeEvent,
            // Each org is billed through a Stripe customer of its own.
            organization: { enabled: true },
            subscription: {
              enabled: true,
              getCheckoutSessionParams: (_details, _ctx) => ({
                params: {
                  automatic_tax: {
                    enabled: true,
                  },
                  allow_promotion_codes: true,
                },
              }),
              authorizeReference: createBillingAuthorizer(stripeClient),
              // A checkout can complete on a reused row whose customer is
              // missing or stale; record the one Stripe billed.
              onSubscriptionComplete: async ({
                subscription,
                stripeSubscription,
              }) => {
                const stripeCustomerId = stripeCustomerIdOf(stripeSubscription);
                if (
                  subscription &&
                  stripeCustomerId &&
                  subscription.stripeCustomerId !== stripeCustomerId
                ) {
                  await setSubscriptionCustomer(
                    subscription.id,
                    stripeSubscription.id,
                    stripeCustomerId,
                    { replace: true }
                  );
                }
              },
              plans: [...subscriptionPlans],
            },
          }),
        ]
      : []),
    // Must stay last: better-auth forwards Set-Cookie into the Next.js cookie
    // store from this plugin's `after` hook, so any plugin listed after it can
    // set a cookie that never reaches the browser.
    nextCookies(),
  ],
  databaseHooks: {
    user: {
      create: {
        after: async (user, context) => {
          // Track all new user signups (email/password + OAuth)
          // Uses databaseHooks instead of response-level after hook because
          // Better-Auth's after hooks are skipped for OAuth redirect responses.
          try {
            // Detect signup method from the request path
            let method: "email" | "google" | "github" | "passkey" = "email";
            if (context?.path?.includes("/callback/google")) {
              method = "google";
            } else if (context?.path?.includes("/callback/github")) {
              method = "github";
            }

            // Parse marketing attribution from cookie. The Wraps contact and
            // the user.signup event are handled by the wrapsContactSync plugin
            // above; this hook only owns PostHog.
            const attribution = getAttributionFromContext(context);

            await trackPostHogSignup(
              { email: user.email, name: user.name, method },
              attribution
            );
          } catch (error) {
            reportAuthSideEffectFailure("user-create-hook", error);
          }
        },
      },
    },
    session: {
      create: {
        before: async (session) => {
          // Auto-set active organization to first org user is a member of
          // biome-ignore lint/plugin: picks the new session's organization from the user's own memberships.
          const memberRecord = await db.query.member.findFirst({
            where: (members, { eq: eqFn }) =>
              eqFn(members.userId, session.userId),
            orderBy: (members, { asc }) => [asc(members.createdAt)],
          });

          if (memberRecord) {
            return {
              data: {
                ...session,
                activeOrganizationId: memberRecord.organizationId,
              },
            };
          }

          return { data: session };
        },
        after: async (session, context) => {
          await stampSignInSession(session, context);

          // Send login alert SMS if new device/IP detected
          try {
            const user = await db.query.user.findFirst({
              where: eq(schema.user.id, session.userId),
            });

            if (user?.loginAlertsEnabled) {
              const isNew = await isNewDeviceOrIp(
                session.userId,
                session.ipAddress ?? undefined,
                session.userAgent ?? undefined
              );

              if (isNew) {
                await createLoginNotification(
                  session.userId,
                  session.ipAddress ?? undefined,
                  session.userAgent ?? undefined
                );

                // SMS only when a phone number is on file
                if (user.phoneNumber) {
                  // Awaited: on Vercel the function can freeze once the
                  // response is sent, cutting off an unawaited send.
                  // sendLoginAlertSms never throws, so auth is unaffected.
                  await sendLoginAlertSms(user.phoneNumber, {
                    ipAddress: session.ipAddress ?? undefined,
                    userAgent: session.userAgent ?? undefined,
                  });
                }
              }
            }

            // Write auth.login audit log for each org the user belongs to
            if (user) {
              await writeLoginAuditLogs(session.userId, session.id, user.email);
            }
          } catch (error) {
            reportAuthSideEffectFailure("login-alert-hook", error);
          }
        },
      },
    },
  },
});

// Export the Stripe client for use in webhook handlers
export { stripeClient };

export { sendLoginAlertSms } from "./login-alert-sms";
