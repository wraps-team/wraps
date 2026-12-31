/**
 * The tenant routes through the real app (src/index.ts): real auth (seeded API
 * keys and sessions), the real rollout gate, the real DB (the worktree's wt-*
 * branch).
 *
 * File suffix `-db.test.ts` = real Neon test branch (no `@wraps/db` mocks).
 */
import { createHash, randomBytes } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { ac, roles } from "@wraps/auth/access";
import { resetRolloutCacheForTests } from "@wraps/auth/rollout";
import {
  and,
  apiKey,
  auditLog,
  batchSend,
  contact,
  db,
  eq,
  member,
  restoreTenant,
  segment,
  session,
  tenant,
  topic,
  updateTenantFields,
  user,
  workflow,
} from "@wraps/db";
import { inArray, sql } from "drizzle-orm";
import { Client } from "pg";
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
  workflowRow,
} from "../(ee)/__tests__/fixtures/real-db";
import {
  FULL_ACCESS_PERMISSIONS,
  READ_ONLY_PERMISSIONS,
} from "../services/api-keys";

// index.ts starts a local server unless it thinks it runs on Lambda.
vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "tenants-db-test");
const { app } = await import("../index");

// The limiter answers, so a group that used it would show its headers.
const sendSpy = vi
  .spyOn(DynamoDBClient.prototype, "send")
  .mockImplementation((() =>
    Promise.resolve({ Attributes: { count: { N: "1" } } })) as never);

const PREFIX = `tnt-${crypto.randomUUID().slice(0, 8)}`;
const NO_DELETE = "no-delete";

let ids: Awaited<ReturnType<typeof seedBaseOrg>>["ids"];
let orgIds: string[] = [];
const keys: Record<string, string> = {};
const tokens: Record<string, string> = {};
const extraUsers: string[] = [];

async function insertKey(
  organizationId: string,
  name: string,
  permissions: readonly string[]
): Promise<string> {
  const secret = `wraps_live_${randomBytes(20).toString("hex")}`;
  await db.insert(apiKey).values({
    id: `${PREFIX}-key-${name}`,
    organizationId,
    name,
    keyHash: createHash("sha256").update(secret).digest("hex"),
    prefix: secret.slice(0, 14),
    permissions: [...permissions],
    createdBy: ids.user,
  });
  return secret;
}

/** A session token for a new user who is a `role` member of the org. */
async function insertSession(role: string): Promise<string> {
  const userId = `${PREFIX}-u-${role}`;
  const now = new Date();
  await db.insert(user).values({
    id: userId,
    email: `${userId}@example.com`,
    name: role,
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  extraUsers.push(userId);
  await db.insert(member).values({
    id: `${userId}-m`,
    organizationId: ids.org,
    userId,
    role,
    createdAt: now,
  });
  const token = `${PREFIX}-${role}-${randomBytes(8).toString("hex")}`;
  await db.insert(session).values({
    id: `${PREFIX}-s-${role}`,
    token,
    userId,
    activeOrganizationId: ids.org,
    expiresAt: new Date(now.getTime() + 60 * 60_000),
    createdAt: now,
    updatedAt: now,
  });
  return token;
}

function call(method: string, path: string, key: string, body?: unknown) {
  const headers: Record<string, string> = { authorization: `Bearer ${key}` };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  return app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  );
}

async function json(
  method: string,
  path: string,
  body?: unknown,
  key = keys.full
) {
  const res = await call(method, path, key, body);
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: test reads of JSON bodies
  return { status: res.status, body: (text ? JSON.parse(text) : null) as any };
}

const create = (body: unknown, key?: string) =>
  json("POST", "/v1/tenants", body, key);
const get = (name: string, key?: string) =>
  json("GET", `/v1/tenants/${name}`, undefined, key);
const patch = (name: string, body: unknown, key?: string) =>
  json("PATCH", `/v1/tenants/${name}`, body, key);
const remove = (name: string, key?: string) =>
  json("DELETE", `/v1/tenants/${name}`, undefined, key);

const notFound = (name: string) => ({
  status: 404,
  body: {
    error: `Tenant "${name}" not found. Register it with POST /v1/tenants.`,
    code: "NOT_FOUND",
  },
});

/** The stored rows of `organizationId`, deleted ones too. */
const stored = (organizationId = ids.org) =>
  db
    .select()
    .from(tenant)
    .where(eq(tenant.organizationId, organizationId))
    .orderBy(tenant.name);

async function idOf(name: string): Promise<string> {
  const row = (await stored()).find((t) => t.name === name);
  if (!row) throw new Error(`no tenant ${name}`);
  return row.id;
}

/** What happened to the org's tenants, oldest first. */
async function audits() {
  const rows = await db
    .select()
    .from(auditLog)
    .where(eq(auditLog.organizationId, ids.org))
    .orderBy(auditLog.createdAt);
  return rows.map((r) => [
    r.action,
    r.resource,
    (r.metadata as { name?: string }).name,
  ]);
}

async function clear() {
  await db.delete(contact).where(inArray(contact.organizationId, orgIds));
  await db.delete(topic).where(inArray(topic.organizationId, orgIds));
  await db.delete(segment).where(inArray(segment.organizationId, orgIds));
  await db.delete(batchSend).where(inArray(batchSend.organizationId, orgIds));
  await db.delete(workflow).where(inArray(workflow.organizationId, orgIds));
  await db.delete(tenant).where(inArray(tenant.organizationId, orgIds));
  await db.delete(auditLog).where(inArray(auditLog.organizationId, orgIds));
}

beforeAll(async () => {
  ids = (await seedBaseOrg(PREFIX)).ids;
  orgIds = [ids.org, ids.otherOrg];
  // No role has contacts:write without contacts:delete.
  Object.assign(roles, {
    [NO_DELETE]: ac.newRole({ contacts: ["read", "write"] }),
  });
  keys.full = await insertKey(ids.org, "full", FULL_ACCESS_PERMISSIONS);
  keys.readonly = await insertKey(ids.org, "readonly", READ_ONLY_PERMISSIONS);
  keys.outside = await insertKey(
    ids.otherOrg,
    "outside",
    FULL_ACCESS_PERMISSIONS
  );
  tokens.member = await insertSession("member");
  tokens.noDelete = await insertSession(NO_DELETE);
  // The other org is not in the rollout.
  vi.stubEnv("WRAPS_ROLLOUT_TENANTS_ORGS", ids.org);
  resetRolloutCacheForTests();
}, 120_000);

afterAll(async () => {
  sendSpy.mockRestore();
  vi.unstubAllEnvs();
  resetRolloutCacheForTests();
  Reflect.deleteProperty(roles, NO_DELETE);
  await clear();
  await db.delete(apiKey).where(inArray(apiKey.organizationId, orgIds));
  await db.delete(session).where(inArray(session.userId, extraUsers));
  await db
    .delete(member)
    .where(
      and(
        eq(member.organizationId, ids.org),
        inArray(member.userId, extraUsers)
      )
    );
  await db.delete(user).where(inArray(user.id, extraUsers));
  await cleanupBaseOrg(PREFIX);
}, 120_000);

beforeEach(clear);

describe("an organization outside the rollout", () => {
  const requests: [string, string, unknown?][] = [
    ["GET", "/v1/tenants"],
    ["GET", "/v1/tenants?limit=nope&cursor=nope"],
    ["GET", "/v1/tenants/acme"],
    ["GET", "/v1/tenants/not%20a%20name"],
    ["POST", "/v1/tenants", { name: "acme" }],
    ["POST", "/v1/tenants", { name: "acme", restore: true }],
    ["POST", "/v1/tenants", { name: 1, unknown: true }],
    ["PATCH", "/v1/tenants/acme", { displayName: "Acme" }],
    ["PATCH", "/v1/tenants/acme", { displayName: 1 }],
    ["DELETE", "/v1/tenants/acme"],
  ];

  it("gets the answer of an unknown path on every route, and writes nothing", async () => {
    await db
      .insert(tenant)
      .values({ organizationId: ids.otherOrg, name: "acme" });
    const before = await stored(ids.otherOrg);
    const snapshot = async (method: string, path: string, body?: unknown) => {
      const res = await call(method, path, keys.outside, body);
      return {
        status: res.status,
        headers: [...res.headers.entries()],
        body: await res.text(),
      };
    };
    for (const [method, path, body] of requests) {
      const unknown = await snapshot(method, "/v1/no-such-route-xyz", body);
      expect(unknown.status).toBe(404);
      const gated = await snapshot(method, path, body);
      expect({ method, path, ...gated }).toEqual({ method, path, ...unknown });
    }
    expect(await stored(ids.otherOrg)).toEqual(before);
  });
});

describe("another organization's tenant with the same name", () => {
  beforeEach(async () => {
    await db.insert(tenant).values({
      organizationId: ids.otherOrg,
      name: "acme",
      displayName: "Theirs",
    });
  });

  it("is not found, listed, changed or deleted, and doesn't block the name", async () => {
    const theirs = await stored(ids.otherOrg);
    expect(await get("acme")).toEqual(notFound("acme"));
    expect(await patch("acme", { displayName: "Changed" })).toEqual(
      notFound("acme")
    );
    expect(await remove("acme")).toEqual(notFound("acme"));
    expect((await json("GET", "/v1/tenants")).body.tenants).toEqual([]);

    expect((await create({ name: "acme", displayName: "Ours" })).status).toBe(
      201
    );
    expect((await get("acme")).body.displayName).toBe("Ours");
    expect(
      (await patch("acme", { displayName: "Ours 2" })).body.displayName
    ).toBe("Ours 2");
    expect(
      (await json("GET", "/v1/tenants")).body.tenants.map(
        (t: { displayName: string }) => t.displayName
      )
    ).toEqual(["Ours 2"]);
    expect((await remove("acme")).status).toBe(200);
    expect((await create({ name: "acme", restore: true })).status).toBe(200);
    expect(await stored(ids.otherOrg)).toEqual(theirs);
  });
});

describe("permissions", () => {
  const DENIED = {
    status: 403,
    body: {
      error: "You don't have permission to perform this action",
      code: "FORBIDDEN",
    },
  };

  it("a read-only key can only read", async () => {
    await create({ name: "acme" });
    const before = await stored();
    expect((await get("acme", keys.readonly)).status).toBe(200);
    expect(
      (await json("GET", "/v1/tenants", undefined, keys.readonly)).status
    ).toBe(200);
    expect(await create({ name: "other" }, keys.readonly)).toEqual(DENIED);
    expect(
      await patch("acme", { displayName: "Changed" }, keys.readonly)
    ).toEqual(DENIED);
    expect(await remove("acme", keys.readonly)).toEqual(DENIED);
    expect(await stored()).toEqual(before);
  });

  it("a member can do everything", async () => {
    expect((await create({ name: "acme" }, tokens.member)).status).toBe(201);
    expect((await remove("acme", tokens.member)).status).toBe(200);
    expect(
      (await create({ name: "acme", restore: true }, tokens.member)).status
    ).toBe(200);
  });

  it("without contacts:delete, a member can create and change but not delete or restore", async () => {
    const as = tokens.noDelete;
    expect((await create({ name: "acme" }, as)).status).toBe(201);
    expect((await patch("acme", { displayName: "Acme" }, as)).status).toBe(200);
    await create({ name: "gone" });
    await remove("gone");
    const before = await stored();
    expect(await remove("acme", as)).toEqual(DENIED);
    // The same for a deleted, a live and an unknown name.
    for (const name of ["gone", "acme", "unknown"]) {
      expect(await create({ name, restore: true }, as)).toEqual(DENIED);
    }
    expect(await stored()).toEqual(before);
    expect((await create({ name: "acme", restore: false }, as)).status).toBe(
      200
    );
  });
});

describe("registering a tenant", () => {
  const FIELDS = {
    displayName: "Acme, Inc.",
    logo: "https://acme.example/logo.png",
    brandColor: "#1a2B3c",
    defaultFrom: "hello@acme.example",
    defaultFromName: "Acme, Inc.",
    defaultReplyTo: "help@acme.example",
  };

  it("answers the tenant, without its id", async () => {
    const res = await create({
      name: "acme",
      ...FIELDS,
      defaultAwsAccountId: ids.awsAccount,
    });
    expect(res).toEqual({
      status: 201,
      body: {
        name: "acme",
        ...FIELDS,
        defaultAwsAccountId: ids.awsAccount,
        createdAt: expect.stringMatching(/^\d{4}-.*Z$/),
        updatedAt: expect.stringMatching(/^\d{4}-.*Z$/),
      },
    });
    expect(await get("acme")).toEqual({ status: 200, body: res.body });
    expect(await audits()).toEqual([["tenant.created", "tenant", "acme"]]);
  });

  it("a repeat answers the stored tenant and changes nothing", async () => {
    const first = await create({ name: "acme", ...FIELDS });
    const before = await stored();
    for (const extra of [{}, { restore: true }]) {
      expect(
        await create({ name: "acme", displayName: "Other", ...extra })
      ).toEqual({ status: 200, body: first.body });
    }
    expect(await stored()).toEqual(before);
    expect(await audits()).toEqual([["tenant.created", "tenant", "acme"]]);
  });

  it("restore does nothing for an unknown name", async () => {
    expect((await create({ name: "acme", restore: true })).status).toBe(201);
    expect(await audits()).toEqual([["tenant.created", "tenant", "acme"]]);
  });

  it("a deleted name is refused until restore brings it back with its fields", async () => {
    const first = await create({ name: "acme", ...FIELDS });
    await remove("acme");
    const refused = await create({ name: "acme", displayName: "Other" });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain('"acme" was deleted');
    expect(refused.body.error).toContain('"restore": true');
    expect(refused.body.error).toContain("Earlier opt-outs are gone");
    expect(await get("acme")).toEqual(notFound("acme"));

    expect(
      await create({ name: "acme", displayName: "Other", restore: true })
    ).toEqual({
      status: 200,
      body: { ...first.body, updatedAt: expect.any(String) },
    });
    expect((await get("acme")).body.displayName).toBe(FIELDS.displayName);
    expect(await audits()).toEqual([
      ["tenant.created", "tenant", "acme"],
      ["tenant.deleted", "tenant", "acme"],
      ["tenant.restored", "tenant", "acme"],
    ]);
  });

  it("two at the same time both succeed and make one row", async () => {
    const results = await Promise.all([
      create({ name: "acme" }),
      create({ name: "acme" }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(results[0]?.body).toEqual(results[1]?.body);
    expect(await stored()).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
  });

  it("two restores at the same time both succeed and are recorded once", async () => {
    await create({ name: "acme" });
    await remove("acme");
    const results = await Promise.all([
      create({ name: "acme", restore: true }),
      create({ name: "acme", restore: true }),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect((await audits()).map(([action]) => action)).toEqual([
      "tenant.created",
      "tenant.deleted",
      "tenant.restored",
    ]);
  });
});

describe("changing a tenant", () => {
  it("changes only the fields in the body, and null clears one", async () => {
    await create({
      name: "acme",
      displayName: "Acme",
      brandColor: "#112233",
      defaultAwsAccountId: ids.awsAccount,
    });
    expect(
      (await patch("acme", { displayName: "New", defaultAwsAccountId: null }))
        .body
    ).toMatchObject({
      name: "acme",
      displayName: "New",
      brandColor: "#112233",
      defaultAwsAccountId: null,
    });
    expect((await audits()).map(([action]) => action)).toEqual([
      "tenant.created",
      "tenant.updated",
    ]);
  });

  it("an empty body or the stored values change nothing and are not recorded", async () => {
    const { body } = await create({ name: "acme", displayName: "Acme" });
    const before = await stored();
    for (const same of [{}, { displayName: "Acme", logo: null }]) {
      expect(await patch("acme", same)).toEqual({ status: 200, body });
    }
    expect(await stored()).toEqual(before);
    expect(await audits()).toHaveLength(1);
  });
});

describe("deleting a tenant", () => {
  const NONE = {
    contacts: 0,
    topics: 0,
    segments: 0,
    workflows: 0,
    draftBroadcasts: 0,
    scheduledOrSendingBroadcasts: 0,
  };
  const row = async () => ({
    organizationId: ids.org,
    tenantId: await idOf("acme"),
  });
  type Status = (typeof batchSend.$inferSelect)["status"];
  const broadcast = async (...statuses: Status[]) => {
    const owner = await row();
    await db
      .insert(batchSend)
      .values(statuses.map((status) => ({ ...owner, status })));
  };

  beforeEach(async () => {
    await create({ name: "acme" });
  });

  it.each<[keyof typeof NONE, () => Promise<unknown>]>([
    [
      "contacts",
      async () =>
        db.insert(contact).values({ ...(await row()), email: "a@b.example" }),
    ],
    [
      "topics",
      async () =>
        db.insert(topic).values({ ...(await row()), name: "T", slug: "t" }),
    ],
    [
      "segments",
      async () =>
        db.insert(segment).values({
          ...(await row()),
          name: "S",
          condition: { logic: "AND", groups: [] },
        }),
    ],
    [
      "workflows",
      async () => db.insert(workflow).values(workflowRow(ids, await row())),
    ],
    ["draftBroadcasts", () => broadcast("draft")],
    ["scheduledOrSendingBroadcasts", () => broadcast("scheduled")],
    ["scheduledOrSendingBroadcasts", () => broadcast("queued")],
    ["scheduledOrSendingBroadcasts", () => broadcast("processing")],
  ])("is refused while it has %s", async (count, insert) => {
    await insert();
    const before = await stored();
    const res = await remove("acme");
    expect(res).toEqual({
      status: 409,
      body: {
        error: expect.stringContaining('"acme" can\'t be deleted'),
        code: "CONFLICT",
        counts: { ...NONE, [count]: 1 },
      },
    });
    expect(await stored()).toEqual(before);
    expect((await get("acme")).status).toBe(200);
    expect(await audits()).toHaveLength(1);
  });

  it("isn't stopped by a sent, failed or cancelled broadcast, or by the organization's own and another tenant's rows", async () => {
    await broadcast("completed", "failed", "cancelled");
    await create({ name: "other" });
    await db.insert(contact).values([
      { organizationId: ids.org, email: "own@b.example" },
      {
        organizationId: ids.org,
        tenantId: await idOf("other"),
        email: "a@b.example",
      },
    ]);
    expect(await remove("acme")).toEqual({
      status: 200,
      body: { success: true },
    });
  });

  it("afterwards the tenant is unknown, and keeps its row", async () => {
    await create({ name: "other" });
    expect((await remove("acme")).status).toBe(200);
    expect(await get("acme")).toEqual(notFound("acme"));
    expect(await patch("acme", { displayName: "X" })).toEqual(notFound("acme"));
    expect(await remove("acme")).toEqual(notFound("acme"));
    expect(
      (await json("GET", "/v1/tenants")).body.tenants.map(
        (t: { name: string }) => t.name
      )
    ).toEqual(["other"]);
    expect((await stored()).map((t) => [t.name, t.deletedAt !== null])).toEqual(
      [
        ["acme", true],
        ["other", false],
      ]
    );
    expect(await audits()).toContainEqual(["tenant.deleted", "tenant", "acme"]);
  });

  it("a restore changes only a deleted tenant, and an update only a live one", async () => {
    const id = await idOf("acme");
    const live = await stored();
    expect(await restoreTenant(ids.org, id, db)).toBe(false);
    expect(await stored()).toEqual(live);

    await remove("acme");
    const deleted = await stored();
    expect(
      await updateTenantFields(ids.org, id, { displayName: "X" }, db)
    ).toBeNull();
    expect(await stored()).toEqual(deleted);
  });

  it("waits for a contact that is being added, then is refused", async () => {
    const connectionString = process.env.DATABASE_URL;
    const holder = new Client({ connectionString });
    const watcher = new Client({ connectionString });
    await holder.connect();
    await watcher.connect();
    try {
      await holder.query("BEGIN");
      const {
        rows: [holding],
      } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await holder.query(
        "INSERT INTO contact (id, organization_id, tenant_id, email) VALUES ($1, $2, $3, $4)",
        [crypto.randomUUID(), ids.org, await idOf("acme"), "a@b.example"]
      );
      let answered = false;
      const deleting = remove("acme").finally(() => {
        answered = true;
      });
      let waiting = 0;
      const deadline = Date.now() + 20_000;
      while (waiting === 0 && !answered && Date.now() < deadline) {
        const { rows } = await watcher.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
          [holding?.pid]
        );
        waiting = rows[0]?.n ?? 0;
      }
      await holder.query("COMMIT");
      const res = await deleting;
      expect({ waiting, status: res.status, counts: res.body.counts }).toEqual({
        waiting: 1,
        status: 409,
        counts: { ...NONE, contacts: 1 },
      });
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
      await watcher.end();
    }
    expect((await get("acme")).status).toBe(200);
  }, 60_000);
});

describe("the list", () => {
  it("pages through tenants of one millisecond, each exactly once, newest first", async () => {
    const times: Record<string, string> = {
      newest: "2026-01-02 00:00:00",
      a: "2026-01-01 00:00:00.123456",
      b: "2026-01-01 00:00:00.123001",
      c: "2026-01-01 00:00:00.123456",
      // Last on the first page, so the cursor comes from it: rounding instead
      // of truncating would make it .124.
      d: "2026-01-01 00:00:00.123999",
      e: "2026-01-01 00:00:00.123",
      oldest: "2025-01-01 00:00:00",
    };
    const at = (time: string) => sql`${time}::timestamp`;
    await db.insert(tenant).values([
      ...Object.entries(times).map(([name, time]) => ({
        // Orders the rows of one millisecond.
        id: `${PREFIX}-${name}`,
        organizationId: ids.org,
        name,
        createdAt: at(time),
      })),
      {
        organizationId: ids.org,
        name: "deleted",
        deletedAt: new Date(),
      },
    ]);

    const pages: string[][] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor ? `&cursor=${cursor}` : "";
      const { status, body } = await json("GET", `/v1/tenants?limit=3${query}`);
      expect(status).toBe(200);
      pages.push(body.tenants.map((t: { name: string }) => t.name));
      cursor = body.nextCursor;
    } while (cursor && pages.length < 10);

    expect(pages).toEqual([["newest", "e", "d"], ["c", "b", "a"], ["oldest"]]);
  });

  it("has no next page when the last one is full", async () => {
    await create({ name: "acme" });
    const { body } = await json("GET", "/v1/tenants?limit=1");
    expect(body.tenants).toHaveLength(1);
    expect(body.nextCursor).toBeNull();
  });

  it("refuses a broken cursor and a limit outside 1 to 100", async () => {
    expect((await json("GET", "/v1/tenants?cursor=nope")).status).toBe(400);
    for (const limit of ["0", "101", "1.5", "x"]) {
      expect((await json("GET", `/v1/tenants?limit=${limit}`)).status).toBe(
        422
      );
    }
    expect((await json("GET", "/v1/tenants?limit=100")).status).toBe(200);
  });
});

describe("validation", () => {
  const long = (length: number) => "a".repeat(length);
  const logoOf = (length: number) => `https://a.example/${long(length - 18)}`;
  const domain = `@${long(60)}.${long(60)}.${long(60)}.example`;

  it.each<[string, unknown, unknown?]>([
    ["name", "Acme_Co-1"],
    ["name", long(64)],
    ["displayName", "  Acme (EU) <b> ", "Acme (EU) <b>"],
    ["displayName", long(200)],
    ["displayName", null],
    ["displayName", "شركة \u200Fأكمي"],
    ["displayName", "株式会社アクメ"],
    ["displayName", "🚀"],
    ["defaultFromName", "Acme 🚀"],
    ["defaultFromName", "Acme, Inc."],
    ["defaultFromName", null],
    ["logo", "https://a.example/a b.png", "https://a.example/a%20b.png"],
    ["logo", logoOf(2048)],
    ["brandColor", "#A1b2C3"],
    ["defaultFrom", "hello@acme.example"],
    ["defaultReplyTo", "help+eu@acme.example"],
  ])("accepts %s %j", async (field, value, kept = value) => {
    const res = await create({ name: "acme", [field]: value });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body[field]).toBe(kept);
  });

  it.each<[string, unknown]>([
    ["name", "not a name"],
    ["name", ""],
    ["name", long(65)],
    ["displayName", "   "],
    ["displayName", "\u200B"],
    ["displayName", "\u3164"],
    ["displayName", "\u2800"],
    ["defaultFromName", "\u200B"],
    ["displayName", "a\u0000b"],
    ["displayName", "a\u202Eb"],
    ["displayName", "a\u2028b"],
    ["displayName", long(201)],
    ["defaultFromName", "Acme <a@b.example>"],
    ["defaultFromName", 'Acme "Co"'],
    ["defaultFromName", "Acme\\"],
    ["defaultFromName", "Acme\r\nBcc: a@b.example"],
    ["logo", "http://a.example/x.png"],
    ["logo", "javascript:alert(1)"],
    ["logo", "https://user:pass@example.com/x.png"],
    ["logo", "/x.png"],
    ["logo", logoOf(2049)],
    // Short enough as sent, too long as it would be stored.
    ["logo", `https://a.example/${"é".repeat(1000)}`],
    ["brandColor", "#abc"],
    ["brandColor", "red"],
    ["defaultFrom", "a@b.example\nBcc: c@d.example"],
    ["defaultFrom", "Acme <a@b.example>"],
    ["defaultFrom", `${long(64)}${domain}`],
    ["defaultReplyTo", "nobody"],
    ["defaultAwsAccountId", "a\u0000b"],
    ["restore", "true"],
    ["displayname", "Acme"],
  ])("refuses %s %j", async (field, value) => {
    const res = await create({ name: "acme", [field]: value });
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body.code).toBe("VALIDATION_FAILED");
    expect(res.body.error).toContain(field);
    expect(await stored()).toEqual([]);
  });

  it("refuses another organization's AWS account, also for a name that exists", async () => {
    await create({ name: "acme" });
    const before = await stored();
    const refused = {
      status: 404,
      body: {
        error: "defaultAwsAccountId: AWS account not found",
        code: "NOT_FOUND",
      },
    };
    const theirs = { defaultAwsAccountId: ids.otherAwsAccount };
    expect(await create({ name: "acme", ...theirs })).toEqual(refused);
    expect(await create({ name: "other", ...theirs })).toEqual(refused);
    expect(await patch("acme", theirs)).toEqual(refused);
    expect(await patch("unknown", theirs)).toEqual(refused);
    expect(await stored()).toEqual(before);
  });

  it("refuses name, restore and an unknown field on a change", async () => {
    await create({ name: "acme" });
    for (const body of [{ name: "acme" }, { restore: true }, { colour: "x" }]) {
      expect((await patch("acme", body)).status).toBe(422);
    }
  });

  it("refuses a path that isn't a name, without repeating it", async () => {
    for (const res of [
      await get("not%20a%20name"),
      await patch("not%20a%20name", {}),
      await remove("not%20a%20name"),
    ]) {
      expect(res.status).toBe(422);
      expect(res.body.error).not.toContain("not a name");
      expect(res.body.error).not.toContain("not%20a%20name");
    }
  });
});
