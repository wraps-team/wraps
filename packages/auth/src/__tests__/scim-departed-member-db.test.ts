/**
 * An org's SCIM directory can't act on a linked user who is no longer a
 * member of the org, isn't on its verified domain, and belongs to another
 * org. Driven as an IdP would, through the real auth handler, SCIM plugin
 * and database.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mintScimToken } from "../scim-token";
import {
  changeEmail,
  deactivate,
  SCIM_ERROR_SCHEMA,
  scimHarness,
} from "./scim-harness";

vi.mock("@wraps/email", () => ({ getWrapsClient: vi.fn() }));
vi.mock("posthog-node", () => ({ PostHog: vi.fn() }));

const h = scimHarness("scim-departed-test");

beforeAll(h.setup, 60_000);
afterAll(h.cleanup);

describe("an org's directory can't act on a user who left it for another org", () => {
  it("answers 404 and changes nothing for a user who left the org and belongs to another", async () => {
    const orgA = await h.createOrg("left-a");
    const orgB = await h.createOrg("left-b");
    const email = `${h.nextId("contractor")}@elsewhere.test`;
    const userId = await h.createUser(email);
    await h.addMember(orgB.id, userId, "owner");
    await h.addMember(orgA.id, userId);

    const scimId = await h.provision(orgA, email);
    await h.removeMember(orgA.id, userId);
    await h.addSession(userId);

    const patched = await h.patch(orgA, scimId, [
      ...deactivate,
      ...changeEmail(`${h.nextId("rewritten")}@elsewhere.test`),
    ]);
    expect(patched.status).toBe(404);
    expect(patched.headers.get("content-type")).toContain(
      "application/scim+json"
    );
    expect(await patched.json()).toMatchObject({
      schemas: [SCIM_ERROR_SCHEMA],
      status: "404",
    });

    const deleted = await h.scim(orgA, `/Users/${scimId}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(404);

    expect((await h.userRow(userId))?.email).toBe(email);
    expect(await h.sessionCount(userId)).toBe(1);
    expect(await h.isMember(orgB.id, userId)).toBe(true);
    const read = await h.scim(orgA, `/Users/${scimId}`);
    expect((await read.json()).active).toBe(true);
  });

  it("still deprovisions a user who left the org and belongs to no other", async () => {
    const org = await h.createOrg("left-only");
    const email = `${h.nextId("leaver")}@elsewhere.test`;
    const userId = await h.createUser(email);
    await h.addMember(org.id, userId);

    const scimId = await h.provision(org, email);
    await h.removeMember(org.id, userId);

    expect((await h.patch(org, scimId, deactivate)).status).toBe(200);
  });

  it("answers an unknown token with 401, not 404", async () => {
    const res = await h.scim(
      { id: "none", token: mintScimToken() },
      "/Users/does-not-exist",
      { method: "DELETE" }
    );
    expect(res.status).toBe(401);
  });
});
