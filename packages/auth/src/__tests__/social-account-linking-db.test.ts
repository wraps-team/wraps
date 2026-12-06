/**
 * A Google, GitHub or SSO login links onto an existing Wraps account only
 * when that account's email is verified, except an SSO login whose address is
 * on the provider's verified domain.
 *
 * Driven through better-auth's own linking step (`handleOAuthUserInfo`, the
 * function every OAuth and SSO callback ends in) against the real auth
 * context and database. The SSO cases pass what the SSO plugin passes: its
 * domain trust decision, and a selected user when the plugin's configured
 * `resolveUser` returns `link`.
 */

import { account, db, organization, ssoProvider, user } from "@wraps/db";
import { handleOAuthUserInfo } from "better-auth/oauth2";
import { and, eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@wraps/email", () => ({ getWrapsClient: vi.fn() }));
vi.mock("posthog-node", () => ({ PostHog: vi.fn() }));

const PREFIX = "social-linking-test";
const stamp = Date.now();
let seq = 0;
const nextId = (name: string) => `${PREFIX}-${name}-${stamp}-${++seq}`;

let auth: typeof import("../index").auth;

type LinkCtx = Parameters<typeof handleOAuthUserInfo>[0];
type SsoResolution =
  | { action: "continue" }
  | { action: "link"; userId: string; profile: "preserve" | "update" }
  | { action: "reject"; code: string };
type SsoResolver = (
  input: Record<string, unknown>,
  context: { database: unknown }
) => Promise<SsoResolution>;

async function linkCtx(): Promise<LinkCtx> {
  return { context: await auth.$context } as unknown as LinkCtx;
}

async function accountsOf(userId: string, providerId: string) {
  return db
    .select({ id: account.id })
    .from(account)
    .where(and(eq(account.userId, userId), eq(account.providerId, providerId)));
}

async function signUpUnverified(email: string): Promise<string> {
  const { user: created } = await auth.api.signUpEmail({
    body: {
      email,
      password: "a-long-unbreached-test-passphrase-4f0c",
      name: "Password First",
    },
  });
  const [row] = await db.select().from(user).where(eq(user.id, created.id));
  expect(row?.emailVerified).toBe(false);
  return created.id;
}

async function cleanup() {
  await db.delete(user).where(like(user.email, `%${PREFIX}%`));
  await db.delete(organization).where(like(organization.id, `${PREFIX}-%`));
}

beforeAll(async () => {
  ({ auth } = await import("../index"));
  await cleanup();
}, 60_000);

afterAll(cleanup);

describe("a social login links only onto a verified local email", () => {
  it.each(["google", "github"])(
    "a verified %s login does not link onto an unverified password account",
    async (providerId) => {
      const email = `${nextId("pre-registered")}@example.test`;
      const userId = await signUpUnverified(email);

      const result = await handleOAuthUserInfo(await linkCtx(), {
        userInfo: {
          id: nextId(`${providerId}-sub`),
          email,
          emailVerified: true,
          name: "Provider Profile",
        },
        account: {
          providerId,
          accountId: nextId(`${providerId}-sub`),
          accessToken: "provider-access-token",
        },
      });

      expect(result.error).toBe("account not linked");
      expect(await accountsOf(userId, providerId)).toHaveLength(0);
      expect(await accountsOf(userId, "credential")).toHaveLength(1);
    }
  );
});

describe("an SSO login on the provider's verified domain links onto an unverified user", () => {
  async function ssoLogin(opts: {
    domainVerified: boolean;
  }): Promise<{ userId: string; result: { error: string | null } }> {
    const orgId = nextId("org");
    await db.insert(organization).values({
      id: orgId,
      name: orgId,
      slug: orgId,
      createdAt: new Date(),
    });
    const domain = `${orgId}.test`;
    const providerId = `${orgId}-sso`;
    const issuer = "https://idp.example.test";
    await db.insert(ssoProvider).values({
      id: providerId,
      providerId,
      issuer,
      domain,
      organizationId: orgId,
      domainVerified: opts.domainVerified,
    });
    // As the SCIM plugin creates them: unverified, no account.
    const email = `${nextId("provisioned")}@${domain}`;
    const userId = nextId("user");
    await db.insert(user).values({
      id: userId,
      name: "Provisioned",
      email,
      emailVerified: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const ctx = await linkCtx();
    const accountId = nextId("sub");
    const providerUser = { email, emailVerified: false, name: "From IdP" };
    const ssoPlugin = auth.options.plugins?.find((p) => p.id === "sso") as
      | { options?: { resolveUser?: SsoResolver } }
      | undefined;
    const resolveUser = ssoPlugin?.options?.resolveUser;
    const resolution = resolveUser
      ? await resolveUser(
          {
            protocol: "oidc",
            providerId,
            accountKey: { issuer, accountId },
            providerUser,
            providerClaims: {},
            verifiedIdTokenClaims: {},
            providerReference: {
              providerId,
              source: { type: "persisted", recordId: providerId },
              authenticationConfigurationFingerprint: "test",
            },
          },
          { database: (await auth.$context).adapter }
        )
      : undefined;

    const result = await handleOAuthUserInfo(ctx, {
      userInfo: { ...providerUser, id: accountId },
      account: { providerId, accountId, accessToken: "sso-access-token" },
      isTrustedProvider: opts.domainVerified,
      trustProviderByName: false,
      selectedUser:
        resolution?.action === "link"
          ? { userId: resolution.userId, profile: resolution.profile }
          : undefined,
    });
    return { userId, result };
  }

  it("links a provisioned user on a domain-verified provider's domain", async () => {
    const { userId, result } = await ssoLogin({ domainVerified: true });
    expect(result.error).toBeNull();
    const [row] = await db
      .select({ id: account.id })
      .from(account)
      .where(eq(account.userId, userId));
    expect(row).toBeDefined();
  });

  it("does not link when the provider's domain is not verified", async () => {
    const { userId, result } = await ssoLogin({ domainVerified: false });
    expect(result.error).toBe("account not linked");
    const rows = await db
      .select({ id: account.id })
      .from(account)
      .where(eq(account.userId, userId));
    expect(rows).toHaveLength(0);
  });
});
