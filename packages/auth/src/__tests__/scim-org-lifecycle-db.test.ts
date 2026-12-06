/**
 * An org's SCIM authority ends with its basis. Closing or deleting the org
 * retires its SCIM connection, which releases the profiles it managed. The
 * SSO plugin's own provider-delete route is not reachable over HTTP, so the
 * dashboard action (which revokes the SCIM token with the last provider) is
 * the only way to delete a provider.
 */

import { db, ssoProvider } from "@wraps/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { scimHarness } from "./scim-harness";

vi.mock("@wraps/email", () => ({ getWrapsClient: vi.fn() }));
vi.mock("posthog-node", () => ({ PostHog: vi.fn() }));

// `betterAuth<BetterAuthOptions>` erases plugin endpoint types from `auth.api`.
type OrgApi = {
  deleteOrganization(input: {
    body: { organizationId: string };
    headers: Headers;
  }): Promise<unknown>;
};
type SsoApi = {
  deleteSSOProvider(input: {
    body: { providerId: string };
    headers: Headers;
  }): Promise<unknown>;
};

async function providerCount(orgId: string) {
  const rows = await db
    .select({ id: ssoProvider.id })
    .from(ssoProvider)
    .where(eq(ssoProvider.organizationId, orgId));
  return rows.length;
}

const h = scimHarness("scim-org-lifecycle-test");

beforeAll(h.setup, 60_000);
afterAll(h.cleanup);

/** An org whose only member is its owner, managing a user on its domain. */
async function orgManagingADomainUser() {
  const owner = await h.signUpOwner();
  const org = await h.createOrg("closing", { verifiedDomain: true });
  await h.addMember(org.id, owner.userId, "owner");
  const email = `${h.nextId("employee")}@${org.domain}`;
  const userId = await h.createUser(email);
  await h.provision(org, email);
  expect(await h.profileSourceOf(userId)).toBeTruthy();
  return { owner, org, userId };
}

describe("an org's SCIM authority ends with the org", () => {
  it("deleting the owner's account retires the SCIM connection of the org it closes", async () => {
    const { owner, org, userId } = await orgManagingADomainUser();

    await h.auth.api.deleteUser({ body: {}, headers: owner.headers });

    expect(await h.connectionStatus(org.id)).toBe("complete");
    expect(await h.profileSourceOf(userId)).toBeNull();
  });

  it("deleting an org retires its SCIM connection", async () => {
    const { owner, org, userId } = await orgManagingADomainUser();

    await (h.auth.api as unknown as OrgApi).deleteOrganization({
      body: { organizationId: org.id },
      headers: owner.headers,
    });

    expect(await h.connectionStatus(org.id)).toBe("complete");
    expect(await h.profileSourceOf(userId)).toBeNull();
  });

  it("the SSO plugin's provider-delete route is not reachable over HTTP", async () => {
    const owner = await h.signUpOwner();
    const org = await h.createOrg("sso-route", { verifiedDomain: true });
    await h.addMember(org.id, owner.userId, "owner");

    const res = await h.auth.handler(
      new Request("http://localhost:3000/api/auth/sso/delete-provider", {
        method: "POST",
        headers: {
          cookie: owner.headers.get("cookie") ?? "",
          "content-type": "application/json",
          origin: "http://localhost:3000",
        },
        body: JSON.stringify({ providerId: `${org.id}-sso` }),
      })
    );

    expect(res.status).toBe(404);
    expect(await providerCount(org.id)).toBe(1);
  });

  it("the server-side provider delete the dashboard uses still works", async () => {
    const owner = await h.signUpOwner();
    const org = await h.createOrg("sso-server", { verifiedDomain: true });
    await h.addMember(org.id, owner.userId, "owner");

    await (h.auth.api as unknown as SsoApi).deleteSSOProvider({
      body: { providerId: `${org.id}-sso` },
      headers: owner.headers,
    });

    expect(await providerCount(org.id)).toBe(0);
  });
});
