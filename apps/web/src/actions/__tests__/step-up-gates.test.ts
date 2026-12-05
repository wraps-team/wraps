/**
 * Step-up gates on the dashboard actions that grant lasting access or take
 * over the account. Real database and the real `requireRecentAuth`: the
 * caller's session row has a `verified_at` 1 minute old (fresh) or 11 minutes
 * old (stale). A stale call returns REAUTH_REQUIRED and writes nothing.
 */

import {
  apiKey,
  auditLog,
  db,
  invitation,
  member,
  organization,
  scimProvider,
  session,
  ssoProvider,
  user,
} from "@wraps/db";
import { APIError } from "better-auth/api";
import { eq, inArray } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { updateAccountAction } from "../account";
import { createApiKey } from "../api-keys";
import { inviteMember } from "../members";
import { REAUTH_REQUIRED } from "../shared/org-action";
import { generateScimToken, saveSsoProvider } from "../sso";

const P = "step-up-gates-test";
const MINUTE = 60 * 1000;

const testUser = {
  id: `${P}-user`,
  email: `${P}-user@example.com`,
  name: "Step Up",
  emailVerified: true,
  createdAt: new Date(),
  updatedAt: new Date(),
  image: null,
};
const org = {
  id: `${P}-org`,
  name: "Step-up Gates Org",
  slug: `${P}-org`,
  createdAt: new Date(),
};
const provider = {
  id: `${P}-provider`,
  providerId: `${P}.example.com`,
  issuer: "https://sso.example.com",
  domain: `${P}.example.com`,
  organizationId: org.id,
  domainVerified: false,
};
const SESSIONS = { fresh: `${P}-fresh`, stale: `${P}-stale` } as const;

const { current, authApi, sendInvitationEmail } = vi.hoisted(() => ({
  current: { sessionId: "" },
  authApi: {
    updateUser: vi.fn(async () => ({})),
    changeEmail: vi.fn(async () => ({})),
    registerSSOProvider: vi.fn(async () => ({})),
  },
  sendInvitationEmail: vi.fn(async () => ({ success: true })),
}));

vi.mock("@wraps/auth", () => ({
  auth: {
    api: {
      getSession: vi.fn(async () => ({
        user: { id: testUser.id, email: testUser.email, name: testUser.name },
        session: { id: current.sessionId, userId: testUser.id },
      })),
      ...authApi,
    },
  },
}));
vi.mock("@wraps/auth/notify", () => ({ notifyOrg: vi.fn(async () => {}) }));
vi.mock("@/lib/activation-tracking", () => ({
  trackApiKeyCreated: vi.fn(async () => {}),
  trackTeammateInvited: vi.fn(async () => {}),
}));
vi.mock("@/lib/plan-limits", () => ({
  checkFeatureAccess: vi.fn(async () => ({ allowed: true })),
}));
vi.mock("@wraps/email/emails/invitation", () => ({ sendInvitationEmail }));
vi.mock("next/headers", () => ({ headers: () => new Headers() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", () => ({ after: (fn: () => unknown) => fn() }));

function as(which: keyof typeof SESSIONS) {
  current.sessionId = SESSIONS[which];
}

async function auditRows() {
  return db.select().from(auditLog).where(eq(auditLog.organizationId, org.id));
}

function accountForm(fields: {
  firstName: string;
  lastName: string;
  email: string;
}) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    form.set(k, v);
  }
  return form;
}

beforeAll(async () => {
  await db.insert(user).values(testUser).onConflictDoNothing();
  await db.insert(organization).values(org).onConflictDoNothing();
  await db
    .insert(member)
    .values({
      id: `${P}-member`,
      organizationId: org.id,
      userId: testUser.id,
      role: "owner",
      createdAt: new Date(),
    })
    .onConflictDoNothing();
  await db.insert(ssoProvider).values(provider).onConflictDoNothing();
  // Re-created each run: a leftover row from an aborted run would keep its
  // old verified_at and turn the fresh session stale.
  await db.delete(session).where(inArray(session.id, Object.values(SESSIONS)));
  const now = Date.now();
  for (const [which, id] of Object.entries(SESSIONS)) {
    await db.insert(session).values({
      id,
      token: `${id}-token`,
      userId: testUser.id,
      expiresAt: new Date(now + 60 * MINUTE),
      createdAt: new Date(now - 2 * 24 * 60 * MINUTE),
      updatedAt: new Date(now),
      verifiedAt: new Date(now - (which === "fresh" ? 1 : 11) * MINUTE),
    });
  }
});

async function clearWrites() {
  await db.delete(auditLog).where(eq(auditLog.organizationId, org.id));
  await db.delete(apiKey).where(eq(apiKey.organizationId, org.id));
  await db.delete(invitation).where(eq(invitation.organizationId, org.id));
  await db.delete(scimProvider).where(eq(scimProvider.organizationId, org.id));
}

beforeEach(async () => {
  vi.clearAllMocks();
  await clearWrites();
});

afterAll(async () => {
  await clearWrites();
  await db.delete(session).where(inArray(session.id, Object.values(SESSIONS)));
  await db.delete(ssoProvider).where(eq(ssoProvider.organizationId, org.id));
  await db.delete(member).where(eq(member.organizationId, org.id));
  await db.delete(organization).where(eq(organization.id, org.id));
  await db.delete(user).where(eq(user.id, testUser.id));
});

const reauth = { success: false, error: REAUTH_REQUIRED };

describe("inviteMember", () => {
  const email = `${P}-invitee@example.com`;
  const invitations = () =>
    db.select().from(invitation).where(eq(invitation.organizationId, org.id));

  it("stale: REAUTH_REQUIRED, no invitation, no email, no audit row", async () => {
    as("stale");
    expect(await inviteMember(email, "member", org.id)).toEqual(reauth);
    expect(await invitations()).toHaveLength(0);
    expect(sendInvitationEmail).not.toHaveBeenCalled();
    expect(await auditRows()).toHaveLength(0);
  });

  it("fresh: invites", async () => {
    as("fresh");
    const result = await inviteMember(email, "member", org.id);
    expect(result.success).toBe(true);
    expect(await invitations()).toHaveLength(1);
  });
});

describe("createApiKey", () => {
  const keys = () =>
    db.select().from(apiKey).where(eq(apiKey.organizationId, org.id));

  it("stale: REAUTH_REQUIRED, no key, no audit row", async () => {
    as("stale");
    expect(await createApiKey(org.id, { name: "stale key" })).toEqual(reauth);
    expect(await keys()).toHaveLength(0);
    expect(await auditRows()).toHaveLength(0);
  });

  it("fresh: creates the key", async () => {
    as("fresh");
    const result = await createApiKey(org.id, { name: "fresh key" });
    expect(result.success).toBe(true);
    expect(await keys()).toHaveLength(1);
  });
});

describe("generateScimToken", () => {
  const tokens = () =>
    db
      .select()
      .from(scimProvider)
      .where(eq(scimProvider.organizationId, org.id));

  it("stale: REAUTH_REQUIRED, no token row, no audit row", async () => {
    as("stale");
    expect(await generateScimToken(org.id, provider.providerId)).toEqual(
      reauth
    );
    expect(await tokens()).toHaveLength(0);
    expect(await auditRows()).toHaveLength(0);
  });

  it("fresh: mints a token", async () => {
    as("fresh");
    const result = await generateScimToken(org.id, provider.providerId);
    expect(result).toMatchObject({ success: true, token: expect.any(String) });
    expect(await tokens()).toHaveLength(1);
  });
});

describe("saveSsoProvider", () => {
  const input = {
    domain: `${P}-new.example.com`,
    issuer: "https://idp.example.com",
    clientId: "client",
    clientSecret: "secret",
  };

  it("stale: REAUTH_REQUIRED, the provider is never registered, no audit row", async () => {
    as("stale");
    expect(await saveSsoProvider(org.id, input)).toEqual(reauth);
    expect(authApi.registerSSOProvider).not.toHaveBeenCalled();
    expect(await auditRows()).toHaveLength(0);
  });

  it("fresh: registers the provider", async () => {
    as("fresh");
    expect(await saveSsoProvider(org.id, input)).toEqual({ success: true });
    expect(authApi.registerSSOProvider).toHaveBeenCalledTimes(1);
  });
});

describe("updateAccountAction", () => {
  const newEmail = `${P}-new@example.com`;

  it("stale with an email change: REAUTH_REQUIRED, and neither the name nor the email changes", async () => {
    as("stale");
    const result = await updateAccountAction(
      null,
      accountForm({ firstName: "Renamed", lastName: "User", email: newEmail })
    );
    expect(result).toEqual(reauth);
    expect(authApi.updateUser).not.toHaveBeenCalled();
    expect(authApi.changeEmail).not.toHaveBeenCalled();
  });

  it("stale with a name-only change: not gated, the name is saved", async () => {
    as("stale");
    const result = await updateAccountAction(
      null,
      accountForm({
        firstName: "Renamed",
        lastName: "User",
        email: testUser.email,
      })
    );
    expect(result).toMatchObject({ success: true });
    expect(authApi.updateUser).toHaveBeenCalledWith(
      expect.objectContaining({ body: { name: "Renamed User" } })
    );
    expect(authApi.changeEmail).not.toHaveBeenCalled();
  });

  it("the hook refusing changeEmail at the window boundary maps to REAUTH_REQUIRED", async () => {
    as("fresh");
    authApi.changeEmail.mockRejectedValueOnce(
      APIError.from("FORBIDDEN", {
        code: "REAUTH_REQUIRED",
        message: "This action needs a sign-in from the last 10 minutes.",
      })
    );
    const result = await updateAccountAction(
      null,
      accountForm({ firstName: "Step", lastName: "Up", email: newEmail })
    );
    expect(result).toEqual(reauth);
  });

  it("fresh with an email change: starts the email change", async () => {
    as("fresh");
    const result = await updateAccountAction(
      null,
      accountForm({ firstName: "Step", lastName: "Up", email: newEmail })
    );
    expect(result).toMatchObject({ success: true });
    expect(authApi.changeEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({ newEmail }),
      })
    );
  });
});
