/**
 * Deactivating or deleting a user in an org's SCIM directory removes them
 * from that org, and never removes the org's last owner. Driven as an IdP
 * would, through the real auth handler, SCIM plugin and database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { deactivate, scimHarness } from "./scim-harness";

vi.mock("@wraps/email", () => ({ getWrapsClient: vi.fn() }));
vi.mock("posthog-node", () => ({ PostHog: vi.fn() }));

const { captureException } = vi.hoisted(() => ({
  captureException: vi.fn(),
}));
vi.mock("@sentry/nextjs", () => ({ captureException }));

const h = scimHarness("scim-deprovision-test");

beforeAll(h.setup, 60_000);
afterAll(h.cleanup);

describe("deprovisioning in an org's directory removes the user from that org", () => {
  it("deactivation removes the org membership and signs the user out", async () => {
    const org = await h.createOrg("deactivate");
    const email = `${h.nextId("leaver")}@elsewhere.test`;
    const userId = await h.createUser(email);
    await h.addMember(org.id, userId);
    await h.addSession(userId);

    const scimId = await h.provision(org, email);
    expect((await h.patch(org, scimId, deactivate)).status).toBe(200);

    expect(await h.isMember(org.id, userId)).toBe(false);
    expect(await h.sessionCount(userId)).toBe(0);
  });

  it("deletion removes the org membership", async () => {
    const org = await h.createOrg("delete");
    const email = `${h.nextId("leaver")}@elsewhere.test`;
    const userId = await h.createUser(email);
    await h.addMember(org.id, userId);

    const scimId = await h.provision(org, email);
    const res = await h.scim(org, `/Users/${scimId}`, { method: "DELETE" });
    expect(res.status).toBe(204);

    expect(await h.isMember(org.id, userId)).toBe(false);
  });

  it("deactivation keeps the org's last owner", async () => {
    const org = await h.createOrg("last-owner-kept");
    const email = `${h.nextId("owner")}@elsewhere.test`;
    const userId = await h.createUser(email);
    await h.addMember(org.id, userId, "owner");

    const scimId = await h.provision(org, email);
    expect((await h.patch(org, scimId, deactivate)).status).toBe(200);

    expect(await h.isMember(org.id, userId)).toBe(true);
  });

  it("reports a kept last owner with the org and user ids only", async () => {
    const org = await h.createOrg("last-owner-reported");
    const email = `${h.nextId("owner")}@elsewhere.test`;
    const userId = await h.createUser(email);
    await h.addMember(org.id, userId, "admin,owner");
    captureException.mockClear();

    const scimId = await h.provision(org, email);
    expect((await h.patch(org, scimId, deactivate)).status).toBe(200);

    const reports = captureException.mock.calls.filter(
      ([, hint]) => hint?.tags?.operation === "scim-last-owner"
    );
    expect(reports).toHaveLength(1);
    const reported = String(reports[0]?.[0]);
    expect(reported).toContain(org.id);
    expect(reported).toContain(userId);
    expect(reported).not.toContain(email);
  });
});
