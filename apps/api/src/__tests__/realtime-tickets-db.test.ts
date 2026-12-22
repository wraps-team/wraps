/**
 * POST /v1/realtime/tickets through the real app (src/index.ts), real auth
 * (API keys and Better Auth sessions), the real rollout gate and the real DB.
 * The DynamoDB rate limiter is the one controlled boundary: a counting fake.
 *
 * File suffix `-db.test.ts` = real Neon test branch (no `@wraps/db` mocks).
 */
import { createHash, randomBytes } from "node:crypto";
import {
  DynamoDBClient,
  type UpdateItemCommand,
} from "@aws-sdk/client-dynamodb";
import { resetRolloutCacheForTests } from "@wraps/auth/rollout";
import { apiKey, db, eq, member, session, template } from "@wraps/db";
import { inArray } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  cleanupBaseOrg,
  seedBaseOrg,
} from "../(ee)/__tests__/fixtures/real-db";
import { ticketSecret, verifyTicket } from "../realtime/ticket";

vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "realtime-tickets-db-test");
const { app } = await import("../index");
vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "");

const PREFIX = `rtix-${crypto.randomUUID().slice(0, 8)}`;
const SESSION_TOKEN = `${PREFIX}-session-token`;
const SECRET = "s".repeat(48);
const URL_ = "wss://realtime.example.test";

let ids: Awaited<ReturnType<typeof seedBaseOrg>>["ids"];
const keys: Record<string, { secret: string; id: string }> = {};
const keyIds: string[] = [];

const counters = new Map<string, number>();
const sendSpy = vi
  .spyOn(DynamoDBClient.prototype, "send")
  .mockImplementation((async (command: UpdateItemCommand) => {
    const sk = command.input.Key?.sk?.S ?? "";
    const next = (counters.get(sk) ?? 0) + 1;
    counters.set(sk, next);
    return { Attributes: { count: { N: String(next) } } };
  }) as never);

async function insertKey(
  organizationId: string,
  name: string,
  permissions: string[]
) {
  const secret = `wraps_live_${randomBytes(20).toString("hex")}`;
  const id = `${PREFIX}-key-${name}`;
  await db.insert(apiKey).values({
    id,
    organizationId,
    name,
    keyHash: createHash("sha256").update(secret).digest("hex"),
    prefix: secret.slice(0, 14),
    permissions,
    createdBy: ids.user,
  });
  keyIds.push(id);
  keys[name] = { secret, id };
}

let templateSeq = 0;
async function seedTemplate(organizationId = ids.org) {
  templateSeq += 1;
  const id = `${PREFIX}-t${templateSeq}`;
  await db.insert(template).values({
    id,
    organizationId,
    name: `Template ${templateSeq}`,
    slug: id,
    content: {},
    channel: "email",
  } as typeof template.$inferInsert);
  return id;
}

function mint(body: unknown, token = SESSION_TOKEN) {
  return app.handle(
    new Request("http://localhost/v1/realtime/tickets", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    })
  );
}

function unknownRoute(token: string) {
  return app.handle(
    new Request("http://localhost/v1/realtime/nope", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: "{}",
    })
  );
}

/** Run `fn` with the session user's member role set to `role`, then restore it. */
async function withRole(role: string, fn: () => Promise<void>) {
  await db.update(member).set({ role }).where(eq(member.id, ids.member));
  try {
    await fn();
  } finally {
    await db
      .update(member)
      .set({ role: "owner" })
      .where(eq(member.id, ids.member));
  }
}

beforeAll(async () => {
  ids = (await seedBaseOrg(PREFIX)).ids;
  await insertKey(ids.org, "read", ["campaigns:read"]);
  await insertKey(ids.org, "contacts", ["contacts:read"]);
  await insertKey(ids.otherOrg, "outside", ["campaigns:read"]);
  await db.insert(session).values({
    id: `${PREFIX}-session`,
    token: SESSION_TOKEN,
    userId: ids.user,
    activeOrganizationId: ids.org,
    expiresAt: new Date(Date.now() + 3_600_000),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  vi.stubEnv("WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS", ids.org);
  resetRolloutCacheForTests();
});

afterAll(async () => {
  sendSpy.mockRestore();
  vi.unstubAllEnvs();
  resetRolloutCacheForTests();
  await db.delete(session).where(eq(session.id, `${PREFIX}-session`));
  await db
    .delete(template)
    .where(inArray(template.organizationId, [ids.org, ids.otherOrg]));
  await db.delete(apiKey).where(inArray(apiKey.id, keyIds));
  await cleanupBaseOrg(PREFIX);
});

beforeEach(() => {
  counters.clear();
  vi.stubEnv("REALTIME_TICKET_SECRET", SECRET);
  vi.stubEnv("REALTIME_URL", URL_);
});

describe("POST /v1/realtime/tickets", () => {
  it("mints a ticket for a session whose claims match the caller and template", async () => {
    const id = await seedTemplate();
    const before = Math.floor(Date.now() / 1000);
    const res = await mint({ templateId: id });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.url).toBe(URL_);
    const verified = await verifyTicket(
      body.ticket,
      ticketSecret(SECRET) as Uint8Array,
      before
    );
    expect(verified).toMatchObject({
      ok: true,
      claims: { org: ids.org, user: ids.user, tpl: id },
    });
    const exp = (verified as { exp: number }).exp;
    expect(exp - before).toBeGreaterThanOrEqual(60);
    expect(exp - before).toBeLessThanOrEqual(62);
    expect(Date.parse(body.expiresAt)).toBe(exp * 1000);
  });

  it("mints a key:<apiKeyId> ticket for an API key with campaigns:read", async () => {
    const id = await seedTemplate();
    const res = await mint({ templateId: id }, keys.read?.secret);
    expect(res.status).toBe(200);
    const body = await res.json();
    const verified = await verifyTicket(
      body.ticket,
      ticketSecret(SECRET) as Uint8Array,
      Math.floor(Date.now() / 1000)
    );
    expect(verified).toMatchObject({
      ok: true,
      claims: { org: ids.org, user: `key:${keys.read?.id}`, tpl: id },
    });
  });

  it("is the unknown-route 404 for an org outside the rollout", async () => {
    const theirs = await seedTemplate(ids.otherOrg);
    const gated = await mint({ templateId: theirs }, keys.outside?.secret);
    const unknown = await unknownRoute(keys.outside?.secret as string);
    expect(gated.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await gated.text()).toBe(await unknown.text());
  });

  it("is 403 for a session whose role lacks templates:read", async () => {
    const id = await seedTemplate();
    await withRole("no-such-role", async () => {
      const res = await mint({ templateId: id });
      expect(res.status).toBe(403);
      // The app adds `code` from the status to every error body.
      expect(await res.json()).toEqual({
        error: "You don't have permission to perform this action",
        code: "FORBIDDEN",
      });
    });
  });

  it("is 403 for an API key without campaigns:read", async () => {
    const id = await seedTemplate();
    const res = await mint({ templateId: id }, keys.contacts?.secret);
    expect(res.status).toBe(403);
  });

  it("is 404 with the not_found body for another org's template and an unknown id", async () => {
    const theirs = await seedTemplate(ids.otherOrg);
    for (const templateId of [theirs, `${PREFIX}-nope`]) {
      const res = await mint({ templateId });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({
        error: "not_found",
        message: "Template not found",
        code: "NOT_FOUND",
      });
    }
  });

  it("is 422 invalid_request without a templateId", async () => {
    const res = await mint({});
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: "invalid_request" });
  });

  it("is 503 realtime_unavailable when the secret is unset or short, or the URL is unset", async () => {
    const id = await seedTemplate();
    for (const [name, value] of [
      ["REALTIME_TICKET_SECRET", ""],
      ["REALTIME_TICKET_SECRET", "x".repeat(31)],
      ["REALTIME_URL", ""],
    ] as const) {
      vi.stubEnv("REALTIME_TICKET_SECRET", SECRET);
      vi.stubEnv("REALTIME_URL", URL_);
      vi.stubEnv(name, value);
      const res = await mint({ templateId: id });
      expect({ name, value, status: res.status }).toEqual({
        name,
        value,
        status: 503,
      });
      expect(await res.json()).toMatchObject({ error: "realtime_unavailable" });
    }
  });

  describe("with the secret unset, the gates still answer first", () => {
    beforeEach(() => {
      vi.stubEnv("REALTIME_TICKET_SECRET", "");
    });

    it("an org outside the rollout gets the unknown-route 404, not 503", async () => {
      const theirs = await seedTemplate(ids.otherOrg);
      const gated = await mint({ templateId: theirs }, keys.outside?.secret);
      expect(gated.status).toBe(404);
      expect(await gated.text()).toBe(
        await (await unknownRoute(keys.outside?.secret as string)).text()
      );
    });

    it("a caller without read permission gets 403, not 503", async () => {
      const id = await seedTemplate();
      expect(
        (await mint({ templateId: id }, keys.contacts?.secret)).status
      ).toBe(403);
      await withRole("no-such-role", async () => {
        expect((await mint({ templateId: id })).status).toBe(403);
      });
    });

    it("an unknown template gets 404, not 503", async () => {
      const res = await mint({ templateId: `${PREFIX}-nope` });
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ error: "not_found" });
    });
  });

  it("is 401 without credentials", async () => {
    const res = await app.handle(
      new Request("http://localhost/v1/realtime/tickets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ templateId: "x" }),
      })
    );
    expect(res.status).toBe(401);
  });
});
