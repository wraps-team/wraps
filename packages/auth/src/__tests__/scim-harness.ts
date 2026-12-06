/**
 * An IdP's view of the SCIM API for the real-DB SCIM tests: orgs with a SCIM
 * token (and optionally a verified SSO domain), users, memberships and
 * sessions, and the HTTP calls an IdP makes, all through the real auth
 * handler, SCIM plugin, drizzle adapter and database.
 *
 * Each test file mocks `@wraps/email` and `posthog-node` itself (vi.mock is
 * hoisted per file) and calls `setup` in `beforeAll` and `cleanup` in
 * `afterAll`. Ids carry the file's prefix and a per-run stamp: `scim_*` rows
 * have no org foreign key, and a retired connection id stays retired.
 */

import {
  db,
  member,
  organization,
  scimConnectionBinding,
  scimIdentityTombstone,
  scimProvider,
  scimSubject,
  session,
  ssoProvider,
  user,
} from "@wraps/db";
import { and, eq, like } from "drizzle-orm";
import { expect } from "vitest";
import { hashScimToken, mintScimToken } from "../scim-token";

type Auth = typeof import("../index").auth;

export type ScimOrg = { id: string; token: string; domain?: string };

export const SCIM_ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";

export const deactivate = [{ op: "replace", path: "active", value: false }];

export function changeEmail(value: string) {
  return [
    {
      op: "replace",
      path: "emails",
      value: [{ value, primary: true, type: "work" }],
    },
  ];
}

export function scimHarness(prefix: string) {
  const stamp = Date.now();
  const BASE = "http://localhost:3000/api/auth/scim/v2";
  let seq = 0;
  let auth: Auth | undefined;

  const nextId = (name: string) => `${prefix}-${name}-${stamp}-${++seq}`;

  function currentAuth(): Auth {
    if (!auth) {
      throw new Error("call setup() in beforeAll first");
    }
    return auth;
  }

  async function cleanup() {
    await db.delete(user).where(like(user.email, `%${prefix}%`));
    await db.delete(organization).where(like(organization.id, `${prefix}-%`));
    await db
      .delete(scimConnectionBinding)
      .where(like(scimConnectionBinding.provisioningDomainId, `${prefix}-%`));
    await db
      .delete(scimIdentityTombstone)
      .where(like(scimIdentityTombstone.provisioningDomainId, `${prefix}-%`));
  }

  async function setup() {
    ({ auth } = await import("../index"));
    await cleanup();
  }

  async function createOrg(
    name: string,
    opts: { verifiedDomain?: boolean } = {}
  ): Promise<ScimOrg> {
    const id = nextId(name);
    const token = mintScimToken();
    await db.insert(organization).values({
      id,
      name: id,
      slug: id,
      createdAt: new Date(),
    });
    await db.insert(scimProvider).values({
      id: `${id}-scim`,
      providerId: `scim-${id}`,
      organizationId: id,
      scimToken: await hashScimToken(token),
    });
    if (!opts.verifiedDomain) {
      return { id, token };
    }
    const domain = `${id}.test`;
    await db.insert(ssoProvider).values({
      id: `${id}-sso`,
      providerId: `${id}-sso`,
      issuer: "https://idp.example.test",
      domain,
      organizationId: id,
      domainVerified: true,
    });
    return { id, token, domain };
  }

  async function createUser(email: string): Promise<string> {
    const id = nextId("user");
    await db.insert(user).values({
      id,
      name: "Before SCIM",
      email,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return id;
  }

  async function addMember(orgId: string, userId: string, role = "member") {
    await db.insert(member).values({
      id: nextId("member"),
      organizationId: orgId,
      userId,
      role,
      createdAt: new Date(),
    });
  }

  async function removeMember(orgId: string, userId: string) {
    await db
      .delete(member)
      .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)));
  }

  async function addSession(userId: string): Promise<string> {
    const id = nextId("session");
    await db.insert(session).values({
      id,
      token: id,
      userId,
      expiresAt: new Date(Date.now() + 86_400_000),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    return id;
  }

  /** Sign up through better-auth; the cookie is a fresh signed-in session. */
  async function signUpOwner(): Promise<{ userId: string; headers: Headers }> {
    const { headers, response } = await currentAuth().api.signUpEmail({
      body: {
        email: `${nextId("owner")}@elsewhere.test`,
        password: "a-long-unbreached-test-passphrase-7d1e",
        name: "SCIM Test Owner",
      },
      returnHeaders: true,
    });
    const cookie = (headers as Headers)
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    return { userId: response.user.id, headers: new Headers({ cookie }) };
  }

  function scim(org: ScimOrg, path: string, init: RequestInit = {}) {
    return currentAuth().handler(
      new Request(`${BASE}${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${org.token}`,
          "content-type": "application/scim+json",
        },
      })
    );
  }

  /** POST /Users for an address; returns the SCIM resource id. */
  async function provision(org: ScimOrg, email: string): Promise<string> {
    const res = await scim(org, "/Users", {
      method: "POST",
      body: JSON.stringify({
        schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
        userName: email,
        name: { givenName: "Scim", familyName: "Provisioned" },
        emails: [{ value: email, primary: true, type: "work" }],
        active: true,
      }),
    });
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(201);
    return body.id;
  }

  function patch(org: ScimOrg, scimId: string, operations: unknown[]) {
    return scim(org, `/Users/${scimId}`, {
      method: "PATCH",
      body: JSON.stringify({
        schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
        Operations: operations,
      }),
    });
  }

  async function userRow(id: string) {
    const [row] = await db.select().from(user).where(eq(user.id, id));
    return row;
  }

  async function isMember(orgId: string, userId: string) {
    const rows = await db
      .select({ id: member.id })
      .from(member)
      .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)));
    return rows.length > 0;
  }

  async function sessionCount(userId: string) {
    const rows = await db
      .select({ id: session.id })
      .from(session)
      .where(eq(session.userId, userId));
    return rows.length;
  }

  async function profileSourceOf(userId: string) {
    const [row] = await db
      .select({ profileSourceId: scimSubject.profileSourceId })
      .from(scimSubject)
      .where(eq(scimSubject.userId, userId));
    return row?.profileSourceId;
  }

  async function connectionStatus(orgId: string) {
    const [row] = await db
      .select({ status: scimConnectionBinding.decommissionStatus })
      .from(scimConnectionBinding)
      .where(eq(scimConnectionBinding.connectionId, `scim-${orgId}`));
    return row?.status;
  }

  return {
    get auth() {
      return currentAuth();
    },
    nextId,
    setup,
    cleanup,
    createOrg,
    createUser,
    addMember,
    removeMember,
    addSession,
    signUpOwner,
    scim,
    provision,
    patch,
    userRow,
    isMember,
    sessionCount,
    profileSourceOf,
    connectionStatus,
  };
}
