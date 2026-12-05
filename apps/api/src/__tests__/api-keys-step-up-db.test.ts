/**
 * POST /v1/api-keys needs a sign-in from the last 10 minutes. Real Neon test
 * branch, real `authenticate()` (the session token decides who calls, and sets
 * `sessionId`) and the real `requireRecentAuth`.
 *
 * Mocked: `@wraps/auth/notify` (sends email and SMS to org admins).
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { apiKey, auditLog, db, member, session, user } from "@wraps/db";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  cleanupBaseOrg,
  seedBaseOrg,
} from "../(ee)/__tests__/fixtures/real-db";
import { errorContract } from "../middleware/error-contract";
import { createErrorHarness } from "./error-handler-harness";

vi.mock("@wraps/auth/notify", () => ({ notifyOrg: vi.fn(async () => {}) }));

const { apiKeysRoutes } = await import("../routes/api-keys");

const PREFIX = `t106-su-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
const MINUTE = 60 * 1000;
const hex = (bytes: number) => randomBytes(bytes).toString("hex");

const TOKENS = {
  fresh: `t106fresh${hex(12)}`,
  stale: `t106stale${hex(12)}`,
  never: `t106never${hex(12)}`,
  roStale: `t106rostale${hex(12)}`,
  roFresh: `t106rofresh${hex(12)}`,
};
const RAW_KEY = `wraps_live_${hex(16)}`;
const KEY_ID = `${PREFIX}-key`;
const RO_USER = `${PREFIX}-ro`;

let base: Awaited<ReturnType<typeof seedBaseOrg>>;

const app = () =>
  createErrorHarness().app.use(errorContract).use(apiKeysRoutes);

function post(token: string, name: string) {
  return app().handle(
    new Request("http://localhost/v1/api-keys", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ name }),
    })
  );
}

async function keysNamed(name: string) {
  return db.query.apiKey.findMany({
    where: (k, { and, eq: eqOp }) =>
      and(eqOp(k.organizationId, base.ids.org), eqOp(k.name, name)),
  });
}

async function insertSession(
  token: string,
  userId: string,
  verifiedAt: Date | null
) {
  const now = new Date();
  await db.insert(session).values({
    id: `${PREFIX}-${token}`,
    token,
    userId,
    activeOrganizationId: base.ids.org,
    expiresAt: new Date(now.getTime() + 60 * MINUTE),
    createdAt: new Date(now.getTime() - 2 * 24 * 60 * MINUTE),
    updatedAt: now,
    verifiedAt,
  });
}

beforeAll(async () => {
  base = await seedBaseOrg(PREFIX);
  const now = Date.now();
  await db.insert(user).values({
    id: RO_USER,
    email: `${PREFIX}-ro@example.com`,
    name: "Read Only",
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
    image: null,
  } as typeof user.$inferInsert);
  await db.insert(member).values({
    id: `${RO_USER}-m`,
    organizationId: base.ids.org,
    userId: RO_USER,
    role: "read-only",
    createdAt: new Date(),
  } as typeof member.$inferInsert);
  await insertSession(TOKENS.fresh, base.ids.user, new Date(now - MINUTE));
  await insertSession(TOKENS.stale, base.ids.user, new Date(now - 11 * MINUTE));
  await insertSession(TOKENS.never, base.ids.user, null);
  await insertSession(TOKENS.roStale, RO_USER, new Date(now - 11 * MINUTE));
  await insertSession(TOKENS.roFresh, RO_USER, new Date(now - MINUTE));
  await db.insert(apiKey).values({
    id: KEY_ID,
    organizationId: base.ids.org,
    name: KEY_ID,
    keyHash: createHash("sha256").update(RAW_KEY).digest("hex"),
    prefix: `${RAW_KEY.slice(0, 19)}...`,
    permissions: [],
    createdBy: base.ids.user,
  });
});

afterAll(async () => {
  await db.delete(auditLog).where(eq(auditLog.organizationId, base.ids.org));
  await db.delete(apiKey).where(eq(apiKey.organizationId, base.ids.org));
  await db.delete(session).where(
    inArray(
      session.id,
      Object.values(TOKENS).map((t) => `${PREFIX}-${t}`)
    )
  );
  await db.delete(member).where(eq(member.id, `${RO_USER}-m`));
  await db.delete(user).where(eq(user.id, RO_USER));
  await cleanupBaseOrg(PREFIX);
});

const REAUTH_BODY = {
  error: "REAUTH_REQUIRED",
  message:
    "This action needs a sign-in from the last 10 minutes. Run wraps auth login, then retry.",
};

describe("POST /v1/api-keys step-up", () => {
  it("a session verified 11 minutes ago gets 403 REAUTH_REQUIRED with the message, and no key", async () => {
    const name = `${PREFIX}-stale`;
    const res = await post(TOKENS.stale, name);

    expect(res.status).toBe(403);
    const body = await res.json();
    console.info("REAUTH 403 wire body:", JSON.stringify(body));
    // errorContract adds the HTTP-level `code` to every error body.
    expect(body).toEqual({ ...REAUTH_BODY, code: "FORBIDDEN" });
    expect(await keysNamed(name)).toHaveLength(0);
  });

  it("a session that was never verified gets 403 REAUTH_REQUIRED", async () => {
    const res = await post(TOKENS.never, `${PREFIX}-never`);
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject(REAUTH_BODY);
  });

  it("a session verified 1 minute ago creates the key (201)", async () => {
    const name = `${PREFIX}-fresh`;
    const res = await post(TOKENS.fresh, name);

    expect(res.status).toBe(201);
    const body = (await res.json()) as { secretKey: string };
    expect(body.secretKey).toMatch(/^wraps_live_/);
    expect(await keysNamed(name)).toHaveLength(1);
  });

  it("an API key caller gets the session-only refusal first, not REAUTH_REQUIRED", async () => {
    const res = await post(RAW_KEY, `${PREFIX}-by-key`);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error:
        "API keys cannot manage API keys. Sign in with `wraps auth login` and retry.",
      code: "FORBIDDEN",
    });
  });

  it("a read-only member gets the permission refusal before the step-up check", async () => {
    for (const token of [TOKENS.roStale, TOKENS.roFresh]) {
      const res = await post(token, `${PREFIX}-ro`);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: "You don't have permission to perform this action",
        code: "FORBIDDEN",
      });
    }
  });

  it("GET and DELETE are not gated: a stale session lists and revokes", async () => {
    const list = await app().handle(
      new Request("http://localhost/v1/api-keys", {
        headers: { authorization: `Bearer ${TOKENS.stale}` },
      })
    );
    expect(list.status).toBe(200);

    const revoke = await app().handle(
      new Request(`http://localhost/v1/api-keys/${KEY_ID}?confirm=true`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${TOKENS.stale}` },
      })
    );
    expect(revoke.status).toBe(200);
    expect(await keysNamed(KEY_ID)).toHaveLength(0);
  });
});
