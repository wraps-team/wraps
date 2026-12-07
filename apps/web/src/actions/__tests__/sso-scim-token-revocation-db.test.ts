/**
 * An org's SCIM token rests on its SSO setup: removing the org's last SSO
 * provider revokes the token, so the IdP has to be reconfigured. Removing one
 * of several providers leaves it working. The token is revoked before the
 * provider is deleted. Real DB; the better-auth delete is mocked to delete the
 * row the way the SSO plugin does.
 */

import { auth } from "@wraps/auth";
import { findScimProviderByToken, hashScimToken } from "@wraps/auth/scim-token";
import {
  db,
  member,
  organization,
  scimProvider,
  ssoProvider,
  user,
} from "@wraps/db";
import { APIError } from "better-auth/api";
import { eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { deleteSsoProvider } from "../sso";

const PREFIX = "sso-scim-revoke-test";
const stamp = Date.now();
const userId = `${PREFIX}-user-${stamp}`;

// Step-up passes here; the gate itself is covered by the step-up tests.
vi.mock("@wraps/auth/step-up/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@wraps/auth/step-up/session")>()),
  requireRecentAuth: async () => ({ ok: true }),
}));

vi.mock("@/lib/plan-limits", () => ({
  checkFeatureAccess: vi
    .fn()
    .mockResolvedValue({ allowed: true, requiredPlan: null }),
}));

vi.mock("next/headers", () => ({ headers: () => new Headers() }));
vi.mock("next/server", () => ({ after: vi.fn((fn: () => unknown) => fn()) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

vi.mock("@wraps/auth", async () => {
  const { db: realDb, ssoProvider: providers } = await import("@wraps/db");
  const { eq: eqOp } = await import("drizzle-orm");
  return {
    auth: {
      api: {
        getSession: vi.fn(async () => ({
          user: { id: userId, email: `${userId}@example.com`, name: "Owner" },
          session: {
            id: `${userId}-session`,
            createdAt: new Date(),
            updatedAt: new Date(),
            userId,
            expiresAt: new Date(Date.now() + 86_400_000),
            token: `${userId}-token`,
          },
        })),
        deleteSSOProvider: vi.fn(
          async ({ body }: { body: { providerId: string } }) => {
            await realDb
              .delete(providers)
              .where(eqOp(providers.providerId, body.providerId));
          }
        ),
      },
    },
  };
});

async function orgWithProviders(name: string, providerCount: number) {
  const orgId = `${PREFIX}-${name}-${stamp}`;
  await db.insert(organization).values({
    id: orgId,
    name: orgId,
    slug: orgId,
    createdAt: new Date(),
  });
  await db.insert(member).values({
    id: `${orgId}-owner`,
    organizationId: orgId,
    userId,
    role: "owner",
    createdAt: new Date(),
  });
  const providerIds: string[] = [];
  for (let i = 0; i < providerCount; i++) {
    const providerId = `${orgId}-sso-${i}`;
    providerIds.push(providerId);
    await db.insert(ssoProvider).values({
      id: providerId,
      providerId,
      issuer: "https://idp.example.test",
      domain: `${orgId}-${i}.test`,
      organizationId: orgId,
      domainVerified: true,
    });
  }
  const token = `${orgId}-scim-token`;
  await db.insert(scimProvider).values({
    id: `${orgId}-scim`,
    providerId: `scim-${orgId}`,
    organizationId: orgId,
    scimToken: await hashScimToken(token),
  });
  return { orgId, providerIds, token };
}

async function cleanup() {
  await db.delete(organization).where(like(organization.id, `${PREFIX}-%`));
  await db.delete(user).where(like(user.id, `${PREFIX}-%`));
}

beforeAll(async () => {
  await cleanup();
  await db.insert(user).values({
    id: userId,
    name: "Owner",
    email: `${userId}@example.com`,
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
});

afterAll(cleanup);

describe("deleteSsoProvider and the org's SCIM token", () => {
  it("revokes the SCIM token when the org's last SSO provider is removed", async () => {
    const { orgId, providerIds, token } = await orgWithProviders("last", 1);

    const result = await deleteSsoProvider(orgId, providerIds[0] ?? "");

    expect(result).toEqual({ success: true });
    expect(await findScimProviderByToken(token)).toBeNull();
  });

  it("has revoked the SCIM token when deleting the last provider fails", async () => {
    const { orgId, providerIds, token } = await orgWithProviders(
      "delete-fails",
      1
    );
    const api = auth.api as unknown as {
      deleteSSOProvider: ReturnType<typeof vi.fn>;
    };
    api.deleteSSOProvider.mockRejectedValueOnce(
      new APIError("INTERNAL_SERVER_ERROR", { message: "delete failed" })
    );

    const result = await deleteSsoProvider(orgId, providerIds[0] ?? "");

    expect(result.success).toBe(false);
    expect(await findScimProviderByToken(token)).toBeNull();
    const remaining = await db
      .select({ id: ssoProvider.id })
      .from(ssoProvider)
      .where(eq(ssoProvider.organizationId, orgId));
    expect(remaining).toHaveLength(1);
  });

  it("keeps the SCIM token while another SSO provider remains", async () => {
    const { orgId, providerIds, token } = await orgWithProviders(
      "one-of-two",
      2
    );

    const result = await deleteSsoProvider(orgId, providerIds[0] ?? "");

    expect(result).toEqual({ success: true });
    expect(await findScimProviderByToken(token)).not.toBeNull();
    const remaining = await db
      .select({ id: ssoProvider.id })
      .from(ssoProvider)
      .where(eq(ssoProvider.organizationId, orgId));
    expect(remaining).toHaveLength(1);
  });
});
