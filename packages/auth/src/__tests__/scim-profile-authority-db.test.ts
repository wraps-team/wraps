/**
 * An org's SCIM directory changes a user's global profile (email, name) only
 * when the address is on one of the org's verified SSO domains. A user linked
 * because they are a member keeps their own profile, so several orgs can
 * provision the same person. Driven as an IdP would, through the real auth
 * handler, SCIM plugin and database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { changeEmail, deactivate, scimHarness } from "./scim-harness";

vi.mock("@wraps/email", () => ({ getWrapsClient: vi.fn() }));
vi.mock("posthog-node", () => ({ PostHog: vi.fn() }));

const h = scimHarness("scim-profile-test");

beforeAll(h.setup, 60_000);
afterAll(h.cleanup);

describe("an org's directory changes a user's profile only on its verified domain", () => {
  it("leaves the email and name of a member who is off the org's verified domain", async () => {
    const orgA = await h.createOrg("profile-a");
    const orgB = await h.createOrg("profile-b");
    const email = `${h.nextId("contractor")}@elsewhere.test`;
    const userId = await h.createUser(email);
    await h.addMember(orgB.id, userId, "owner");
    await h.addMember(orgA.id, userId);

    const scimId = await h.provision(orgA, email);
    const res = await h.patch(
      orgA,
      scimId,
      changeEmail(`${h.nextId("rewritten")}@elsewhere.test`)
    );
    expect(res.status).toBe(200);

    const row = await h.userRow(userId);
    expect(row?.email).toBe(email);
    expect(row?.emailVerified).toBe(true);
    expect(row?.name).toBe("Before SCIM");
  });

  it("syncs the email of a new user on the org's verified domain", async () => {
    const org = await h.createOrg("profile-domain", { verifiedDomain: true });
    const email = `${h.nextId("employee")}@${org.domain}`;
    const userId = await h.createUser(email);

    const scimId = await h.provision(org, email);
    const renamed = `${h.nextId("renamed")}@${org.domain}`;
    expect((await h.patch(org, scimId, changeEmail(renamed))).status).toBe(200);

    expect((await h.userRow(userId))?.email).toBe(renamed);
  });

  it("syncs the email of an existing member on the org's verified domain", async () => {
    const org = await h.createOrg("profile-domain-member", {
      verifiedDomain: true,
    });
    const email = `${h.nextId("employee")}@${org.domain}`;
    const userId = await h.createUser(email);
    await h.addMember(org.id, userId);

    const scimId = await h.provision(org, email);
    const renamed = `${h.nextId("renamed")}@${org.domain}`;
    expect((await h.patch(org, scimId, changeEmail(renamed))).status).toBe(200);

    expect((await h.userRow(userId))?.email).toBe(renamed);
  });

  it("deactivation in one org leaves the user's membership of another", async () => {
    const orgA = await h.createOrg("multi-a");
    const orgB = await h.createOrg("multi-b");
    const email = `${h.nextId("shared")}@elsewhere.test`;
    const userId = await h.createUser(email);
    await h.addMember(orgA.id, userId);
    await h.addMember(orgB.id, userId);
    await h.addSession(userId);

    await h.provision(orgA, email);
    const inB = await h.provision(orgB, email);
    expect((await h.patch(orgB, inB, deactivate)).status).toBe(200);

    expect(await h.isMember(orgB.id, userId)).toBe(false);
    expect(await h.isMember(orgA.id, userId)).toBe(true);
    expect(await h.sessionCount(userId)).toBe(1);
  });
});
