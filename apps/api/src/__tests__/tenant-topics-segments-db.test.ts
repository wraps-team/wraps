/**
 * `?tenant=<name>` on the topic and segment routes, through the real app
 * (src/index.ts): real auth (seeded API keys), the real rollout gate, the real
 * DB (the worktree's wt-* branch).
 *
 * The first organization is in the `tenants` rollout. Its tenants A and B and
 * its own list each have a topic with one slug, a segment with one name, and a
 * different number of contacts. The second organization is outside the rollout
 * and has a tenant A of its own, and a tenant C.
 *
 * File suffix `-db.test.ts` = real Neon test branch (no `@wraps/db` mocks).
 */
import { createHash, randomBytes } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { resetRolloutCacheForTests } from "@wraps/auth/rollout";
import {
  apiKey,
  auditLog,
  batchSend,
  contact,
  contactTopic,
  db,
  eq,
  type FilterCondition,
  hashContactValue,
  holdLiveTenant,
  lockTenantByName,
  segment,
  softDeleteTenant,
  subscription,
  tenant,
  topic,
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
} from "../(ee)/__tests__/fixtures/real-db";
import { FULL_ACCESS_PERMISSIONS } from "../services/api-keys";

// index.ts starts a local server unless it thinks it runs on Lambda.
vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "tenant-topics-segments-db-test");
const { app } = await import("../index");

const sendSpy = vi
  .spyOn(DynamoDBClient.prototype, "send")
  .mockImplementation((() =>
    Promise.resolve({ Attributes: { count: { N: "1" } } })) as never);

const PREFIX = `tts-${crypto.randomUUID().slice(0, 8)}`;
const SLUG = "news";
const SEGMENT_NAME = "Everyone";

const filters = (
  ...list: FilterCondition["groups"][number]["filters"]
): FilterCondition => ({ logic: "AND", groups: [{ filters: list }] });
const EVERYONE = filters({ field: "email", operator: "exists", value: null });
const hasTopic = (value: unknown) =>
  filters({ field: "topics", operator: "hasTopic", value });
const notHasTopic = (value: unknown) =>
  filters({ field: "topics", operator: "notHasTopic", value });
const nested = (inner: FilterCondition): FilterCondition => ({
  logic: "AND",
  groups: [{ filters: EVERYONE.groups[0]?.filters ?? [], nested: inner }],
});

type Owner = {
  /** What a request passes as `?tenant=`, or null for the own list. */
  name: string | null;
  tenantId: string | null;
  topic: string;
  segment: string;
  /** Sorted. */
  emails: string[];
};

const ownerOf = (label: string, name: string | null, contacts: number) => ({
  name,
  tenantId: name && crypto.randomUUID(),
  topic: crypto.randomUUID(),
  segment: crypto.randomUUID(),
  emails: Array.from(
    { length: contacts },
    (_, i) => `${label}-${i}@${PREFIX}.example`
  ),
});

const A: Owner = ownerOf("a", "tenant-a", 2);
const B: Owner = ownerOf("b", "tenant-b", 3);
const OWN: Owner = ownerOf("own", null, 4);
const OWNERS = [A, B, OWN];
/** In the second organization: the same name as A, and one only it has. */
const THEIR_A: Owner = ownerOf("their-a", "tenant-a", 1);
const THEIR_C: Owner = ownerOf("their-c", "tenant-c", 1);
const DELETED = "tenant-deleted";

let ids: Awaited<ReturnType<typeof seedBaseOrg>>["ids"];
let orgIds: string[] = [];
let key = "";
let outsideKey = "";
let noAccessKey = "";

async function insertKey(
  organizationId: string,
  permissions: readonly string[] = FULL_ACCESS_PERMISSIONS
): Promise<string> {
  const secret = `wraps_live_${randomBytes(20).toString("hex")}`;
  await db.insert(apiKey).values({
    organizationId,
    name: PREFIX,
    keyHash: createHash("sha256").update(secret).digest("hex"),
    prefix: secret.slice(0, 14),
    permissions: [...permissions],
    createdBy: ids.user,
  });
  return secret;
}

async function clear() {
  await db.delete(batchSend).where(inArray(batchSend.organizationId, orgIds));
  await db.delete(segment).where(inArray(segment.organizationId, orgIds));
  await db.delete(contact).where(inArray(contact.organizationId, orgIds));
  await db.delete(topic).where(inArray(topic.organizationId, orgIds));
  await db.delete(tenant).where(inArray(tenant.organizationId, orgIds));
  await db.delete(auditLog).where(inArray(auditLog.organizationId, orgIds));
}

async function seed() {
  const all = [
    ...OWNERS.map((owner) => ({ ...owner, organizationId: ids.org })),
    ...[THEIR_A, THEIR_C].map((owner) => ({
      ...owner,
      organizationId: ids.otherOrg,
    })),
  ];
  await db
    .insert(tenant)
    .values([
      ...all.flatMap(({ organizationId, tenantId, name }) =>
        tenantId && name ? [{ id: tenantId, organizationId, name }] : []
      ),
      { organizationId: ids.org, name: DELETED, deletedAt: new Date() },
    ]);
  await db.insert(topic).values(
    all.map(({ organizationId, tenantId, topic: id }) => ({
      id,
      organizationId,
      tenantId,
      name: "News",
      slug: SLUG,
    }))
  );
  await db.insert(segment).values(
    all.map(({ organizationId, tenantId, segment: id }) => ({
      id,
      organizationId,
      tenantId,
      name: SEGMENT_NAME,
      condition: EVERYONE,
    }))
  );
  const contacts = all.flatMap(
    ({ organizationId, tenantId, topic: topicId, emails }) =>
      emails.map((email) => ({
        id: crypto.randomUUID(),
        organizationId,
        tenantId,
        email,
        emailHash: hashContactValue(email),
        topicId,
      }))
  );
  await db
    .insert(contact)
    .values(contacts.map(({ topicId: _, ...row }) => row));
  await db
    .insert(contactTopic)
    .values(contacts.map(({ id, topicId }) => ({ contactId: id, topicId })));
}

beforeAll(async () => {
  ids = (await seedBaseOrg(PREFIX)).ids;
  orgIds = [ids.org, ids.otherOrg];
  await db
    .update(subscription)
    .set({ plan: "pro" })
    .where(inArray(subscription.referenceId, orgIds));
  key = await insertKey(ids.org);
  outsideKey = await insertKey(ids.otherOrg);
  noAccessKey = await insertKey(ids.org, ["campaigns:read"]);
  vi.stubEnv("WRAPS_ROLLOUT_TENANTS_ORGS", ids.org);
  resetRolloutCacheForTests();
}, 120_000);

afterAll(async () => {
  sendSpy.mockRestore();
  vi.unstubAllEnvs();
  resetRolloutCacheForTests();
  await clear();
  await db.delete(apiKey).where(inArray(apiKey.organizationId, orgIds));
  await cleanupBaseOrg(PREFIX);
}, 120_000);

beforeEach(async () => {
  await clear();
  await seed();
}, 60_000);

type Call = {
  method: string;
  path: string;
  query?: string;
  body?: Record<string, unknown>;
};

async function send({ method, path, query, body }: Call, bearer = key) {
  const res = await app.handle(
    new Request(`http://localhost${path}${query ? `?${query}` : ""}`, {
      method,
      headers: {
        authorization: `Bearer ${bearer}`,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body && JSON.stringify(body),
    })
  );
  const text = await res.text();
  // biome-ignore lint/suspicious/noExplicitAny: test reads of JSON bodies
  return { status: res.status, body: (text ? JSON.parse(text) : null) as any };
}

const tenantQuery = (name: string | null) => (name ? `tenant=${name}` : "");
const join = (...queries: (string | undefined)[]) =>
  queries.filter(Boolean).join("&");
/** `call` for one owner's list. */
const sendFor = (owner: Pick<Owner, "name">, call: Call) =>
  send({ ...call, query: join(call.query, tenantQuery(owner.name)) });

/** Every stored topic and segment of both organizations, by id. */
async function stored() {
  const topics = await db
    .select()
    .from(topic)
    .where(inArray(topic.organizationId, orgIds));
  const segments = await db
    .select()
    .from(segment)
    .where(inArray(segment.organizationId, orgIds));
  return new Map<string, Record<string, unknown>>(
    [...topics, ...segments].map((row) => [row.id, row])
  );
}

type Rows = Awaited<ReturnType<typeof stored>>;
/** The rows that are not in `before`, or are different there, or are gone. */
function changedIds(before: Rows, after: Rows): string[] {
  return [...new Set([...before.keys(), ...after.keys()])].filter(
    (id) => JSON.stringify(before.get(id)) !== JSON.stringify(after.get(id))
  );
}

type RouteCase = Call & {
  /** The answer, and the row that the call left when it writes. */
  // biome-ignore lint/suspicious/noExplicitAny: test reads of JSON bodies
  shows: (body: any, row: Record<string, unknown> | undefined) => void;
  /** Which row a write changes; null for a new one. */
  writes?: "topic" | "segment" | null;
  status?: number;
};

const topicPath = (owner: Owner) => `/v1/topics/${owner.topic}`;
const segmentPath = (owner: Owner) => `/v1/segments/${owner.segment}`;
const DELETE_TOPIC = { method: "DELETE", query: "confirm=true" };

const ROUTES: Record<string, (owner: Owner) => RouteCase> = {
  "GET /v1/topics": (o) => ({
    method: "GET",
    path: "/v1/topics",
    shows: (body) =>
      expect(body.topics).toEqual([
        expect.objectContaining({
          id: o.topic,
          subscriberCount: o.emails.length,
          sendableCount: o.emails.length,
        }),
      ]),
  }),
  "GET /v1/topics/:id": (o) => ({
    method: "GET",
    path: topicPath(o),
    shows: (body) =>
      expect(body).toMatchObject({
        id: o.topic,
        subscriberCount: o.emails.length,
        sendableCount: o.emails.length,
      }),
  }),
  "GET /v1/topics/:id/subscribers": (o) => ({
    method: "GET",
    path: `${topicPath(o)}/subscribers`,
    shows: (body) => {
      expect(body.total).toBe(o.emails.length);
      expect(
        body.subscribers.map((s: { email: string }) => s.email).sort()
      ).toEqual(o.emails);
    },
  }),
  "POST /v1/topics": (o) => ({
    method: "POST",
    path: "/v1/topics",
    body: { name: "New" },
    status: 201,
    writes: null,
    shows: (body, row) => {
      expect(row).toMatchObject({
        id: body.id,
        organizationId: ids.org,
        tenantId: o.tenantId,
        slug: "new",
      });
    },
  }),
  "PATCH /v1/topics/:id": (o) => ({
    method: "PATCH",
    path: topicPath(o),
    body: { name: "Changed" },
    writes: "topic",
    shows: (body, row) => {
      expect(body).toMatchObject({
        id: o.topic,
        name: "Changed",
        subscriberCount: o.emails.length,
      });
      expect(row).toMatchObject({ name: "Changed", tenantId: o.tenantId });
    },
  }),
  "DELETE /v1/topics/:id": (o) => ({
    ...DELETE_TOPIC,
    path: topicPath(o),
    writes: "topic",
    shows: (_body, row) => expect(row).toBeUndefined(),
  }),
  "GET /v1/segments": (o) => ({
    method: "GET",
    path: "/v1/segments",
    shows: (body) => {
      expect(body.total).toBe(1);
      expect(body.segments).toEqual([
        expect.objectContaining({
          id: o.segment,
          memberCount: o.emails.length,
        }),
      ]);
    },
  }),
  "GET /v1/segments/:id": (o) => ({
    method: "GET",
    path: segmentPath(o),
    shows: (body) =>
      expect(body).toMatchObject({
        id: o.segment,
        memberCount: o.emails.length,
      }),
  }),
  "POST /v1/segments": (o) => ({
    method: "POST",
    path: "/v1/segments",
    body: { name: "New", condition: EVERYONE },
    status: 201,
    writes: null,
    shows: (body, row) => {
      expect(body.memberCount).toBe(o.emails.length);
      expect(row).toMatchObject({
        id: body.id,
        organizationId: ids.org,
        tenantId: o.tenantId,
        memberCount: o.emails.length,
      });
    },
  }),
  "PATCH /v1/segments/:id": (o) => ({
    method: "PATCH",
    path: segmentPath(o),
    body: { name: "Changed", condition: EVERYONE },
    writes: "segment",
    shows: (body, row) => {
      expect(body).toMatchObject({
        id: o.segment,
        name: "Changed",
        memberCount: o.emails.length,
      });
      expect(row).toMatchObject({
        name: "Changed",
        tenantId: o.tenantId,
        memberCount: o.emails.length,
      });
    },
  }),
  "DELETE /v1/segments/:id": (o) => ({
    method: "DELETE",
    path: segmentPath(o),
    writes: "segment",
    shows: (_body, row) => expect(row).toBeUndefined(),
  }),
  "POST /v1/segments/preview": (o) => ({
    method: "POST",
    path: "/v1/segments/preview",
    body: { condition: EVERYONE, limit: 100 },
    shows: (body) => {
      expect(body.count).toBe(o.emails.length);
      expect(body.sample.toSorted()).toEqual(o.emails);
    },
  }),
};
const ROUTE_NAMES = Object.keys(ROUTES);
const routeFor = (name: string, owner: Owner): RouteCase => {
  const build = ROUTES[name];
  if (!build) throw new Error(`no route ${name}`);
  return build(owner);
};
const ID_ROUTES = ROUTE_NAMES.filter((name) => name.includes("/:id"));
const BODY_ROUTES = ROUTE_NAMES.filter((name) => !name.startsWith("GET"));

const HINT = ' If it belongs to a tenant, pass "tenant".';
const badRequest = (error: string) => ({
  status: 400,
  body: { error, code: "BAD_REQUEST" },
});

describe("each route works on one list", () => {
  it.each(
    ROUTE_NAMES.flatMap((name) => [
      { name, list: "tenant A's", owner: A },
      { name, list: "the own", owner: OWN },
    ])
  )("$name on $list list", async ({ name, owner }) => {
    const route = routeFor(name, owner);
    const before = await stored();
    const res = await sendFor(owner, route);
    expect(res.status, JSON.stringify(res.body)).toBe(route.status ?? 200);
    const after = await stored();
    const changed = changedIds(before, after);
    if (route.writes === undefined) {
      expect(changed).toEqual([]);
    } else {
      expect(changed).toEqual([
        route.writes ? owner[route.writes] : res.body.id,
      ]);
    }
    route.shows(res.body, after.get(changed[0] ?? ""));
  });
});

describe("an id that isn't in the list", () => {
  it.each(ID_ROUTES)("%s is a 404 and changes nothing", async (name) => {
    const text = name.includes("topics")
      ? "Topic not found"
      : "Segment not found";
    const nowhere: Owner = {
      ...A,
      topic: crypto.randomUUID(),
      segment: crypto.randomUUID(),
    };
    const before = await stored();
    // The same answer for A's id and for one that exists nowhere.
    for (const owner of [A, nowhere]) {
      const route = routeFor(name, owner);
      expect(await sendFor(B, route)).toEqual({
        status: 404,
        body: { error: text, code: "NOT_FOUND" },
      });
      expect(await sendFor(OWN, route)).toEqual({
        status: 404,
        body: { error: `${text}.${HINT}`, code: "NOT_FOUND" },
      });
    }
    // Outside the rollout, no word about tenants.
    for (const owner of [THEIR_A, nowhere]) {
      expect(await send(routeFor(name, owner), outsideKey)).toEqual({
        status: 404,
        body: { error: text, code: "NOT_FOUND" },
      });
    }
    expect(changedIds(before, await stored())).toEqual([]);
  });
});

describe("deleting a segment that a tenant's broadcast targets", () => {
  it("is refused", async () => {
    await db.insert(batchSend).values({
      organizationId: ids.org,
      tenantId: A.tenantId,
      segmentId: A.segment,
      audienceType: "segment",
      status: "scheduled",
    });
    const res = await sendFor(A, routeFor("DELETE /v1/segments/:id", A));
    expect(res.status).toBe(409);
    expect((await stored()).has(A.segment)).toBe(true);
  });
});

describe("a tenant that can't be used is refused, never ignored", () => {
  const ONE_NAME = badRequest(
    '"tenant" must be one tenant\'s name: 1 to 64 letters, digits, hyphens or underscores.'
  );
  const unknown = (name: string) => ({
    status: 404,
    body: {
      error: `Tenant "${name}" not found. Register it with POST /v1/tenants.`,
      code: "NOT_FOUND",
    },
  });
  const OUTSIDE = badRequest(
    "Tenants aren't enabled for this organization, so \"tenant\" can't be used."
  );

  it.each(ROUTE_NAMES)("%s, in the query string", async (name) => {
    const before = await stored();
    const own = routeFor(name, OWN);
    for (const [query, answer] of [
      ["tenant=nobody", unknown("nobody")],
      [`tenant=${DELETED}`, unknown(DELETED)],
      ["tenant=tenant-c", unknown("tenant-c")],
      ["tenant=tenant-a&tenant=tenant-a", ONE_NAME],
      ["tenant=tenant-a&tenant=tenant-b", ONE_NAME],
      ["tenant=", ONE_NAME],
      ["tenant", ONE_NAME],
      ["tenant=not%20a%20name", ONE_NAME],
      ["Tenant=tenant-a", ONE_NAME],
      ["tenant[]=tenant-a", ONE_NAME],
      ["%74enant=nobody", unknown("nobody")],
      [`tenant=${"a".repeat(65)}`, ONE_NAME],
    ] as const) {
      expect(await send({ ...own, query: join(own.query, query) })).toEqual(
        answer
      );
    }
    const theirs = routeFor(name, THEIR_A);
    expect(
      await send(
        { ...theirs, query: join(theirs.query, "tenant=tenant-a") },
        outsideKey
      )
    ).toEqual(OUTSIDE);
    expect(changedIds(before, await stored())).toEqual([]);
  });

  it.each(BODY_ROUTES)("%s, in the body", async (name) => {
    const before = await stored();
    const own = routeFor(name, OWN);
    const inBody = { ...own, body: { ...own.body, tenant: "tenant-a" } };
    const refused = badRequest(
      'Pass "tenant" in the query string, not in the body.'
    );
    expect(await send(inBody)).toEqual(refused);
    expect(await sendFor(A, inBody)).toEqual(refused);
    for (const other of [
      { tenant: null },
      { Tenant: "tenant-a" },
      { "tenant[]": "tenant-a" },
    ]) {
      expect(await send({ ...own, body: { ...own.body, ...other } })).toEqual(
        refused
      );
    }
    expect(await send(inBody, outsideKey)).toEqual(OUTSIDE);
    expect(changedIds(before, await stored())).toEqual([]);
  });
});

describe("a caller without the permission", () => {
  it.each(ROUTE_NAMES)(
    "%s doesn't tell whether a tenant exists",
    async (name) => {
      const own = routeFor(name, OWN);
      for (const tenantName of ["tenant-a", "nobody"]) {
        const res = await send(
          { ...own, query: join(own.query, tenantQuery(tenantName)) },
          noAccessKey
        );
        expect(res).toEqual({
          status: 403,
          body: {
            error: "You don't have permission to perform this action",
            code: "FORBIDDEN",
          },
        });
      }
    }
  );
});

describe("the audit log", () => {
  it("names the tenant of a tenant's topic, and adds nothing for an own one", async () => {
    for (const owner of [A, OWN]) {
      const created = await sendFor(owner, routeFor("POST /v1/topics", owner));
      const updated = await sendFor(
        owner,
        routeFor("PATCH /v1/topics/:id", owner)
      );
      const deleted = await sendFor(
        owner,
        routeFor("DELETE /v1/topics/:id", owner)
      );
      expect([created.status, updated.status, deleted.status]).toEqual([
        201, 200, 200,
      ]);
      const rows = await db
        .select({ action: auditLog.action, metadata: auditLog.metadata })
        .from(auditLog)
        .where(eq(auditLog.organizationId, ids.org))
        .orderBy(auditLog.createdAt);
      const whose = owner.name ? { tenant: owner.name } : {};
      expect(rows).toEqual([
        {
          action: "topic.created",
          metadata: {
            topicId: created.body.id,
            name: "New",
            slug: "new",
            ...whose,
          },
        },
        {
          action: "topic.updated",
          metadata: { topicId: owner.topic, name: "Changed", ...whose },
        },
        {
          action: "topic.deleted",
          metadata: { topicId: owner.topic, ...whose },
        },
      ]);
      await db.delete(auditLog).where(eq(auditLog.organizationId, ids.org));
    }
  });
});

describe("holdLiveTenant", () => {
  it("is false for another organization's tenant", async () => {
    const hold = (tenantId: string | null) =>
      db.transaction((tx) =>
        holdLiveTenant({ organizationId: ids.org, tenantId }, tx)
      );
    expect(await hold(THEIR_A.tenantId)).toBe(false);
    expect(await hold(A.tenantId)).toBe(true);
  });
});

describe("a tenant that is deleted while a row is being added", () => {
  it.each([["POST /v1/topics"], ["POST /v1/segments"]])(
    "%s waits for the delete, then is a 404",
    async (name) => {
      const before = await stored();
      const watcher = new Client({
        connectionString: process.env.DATABASE_URL,
      });
      await watcher.connect();
      let release = () => {};
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started = (_pid: number) => {};
      const holding = new Promise<number>((resolve) => {
        started = resolve;
      });
      const deleting = db.transaction(async (tx) => {
        const locked = await lockTenantByName(ids.org, "tenant-a", tx);
        if (!locked) throw new Error("no tenant to delete");
        await softDeleteTenant(ids.org, locked.id, tx);
        const { rows } = await tx.execute<{ pid: number }>(
          sql`select pg_backend_pid() as pid`
        );
        started(rows[0]?.pid ?? 0);
        await released;
      });
      try {
        const pid = await Promise.race([holding, deleting.then(() => 0)]);
        let answered = false;
        const creating = sendFor(A, routeFor(name, A)).finally(() => {
          answered = true;
        });
        let waiting = 0;
        const deadline = Date.now() + 20_000;
        while (waiting === 0 && !answered && Date.now() < deadline) {
          const { rows } = await watcher.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
            [pid]
          );
          waiting = rows[0]?.n ?? 0;
        }
        release();
        await deleting;
        expect({ waiting, ...(await creating) }).toEqual({
          waiting: 1,
          status: 404,
          body: {
            error: "The tenant was deleted while this request was running.",
            code: "NOT_FOUND",
          },
        });
      } finally {
        release();
        await watcher.end();
      }
      expect(changedIds(before, await stored())).toEqual([]);
      expect(
        await db.$count(auditLog, eq(auditLog.organizationId, ids.org))
      ).toBe(0);
    },
    60_000
  );
});

describe("the topics in a segment's condition", () => {
  const missingTopic = (id: string) =>
    badRequest(`This filter names a topic that doesn't exist: ${id}`);
  const GONE = "no-such-topic";
  const creating = (owner: Owner, condition: unknown) =>
    sendFor(owner, {
      method: "POST",
      path: "/v1/segments",
      body: { name: "New", condition },
    });
  const updating = (owner: Owner, condition: unknown) =>
    sendFor(owner, {
      method: "PATCH",
      path: segmentPath(owner),
      body: { condition },
    });
  const store = (owner: Owner, condition: FilterCondition) =>
    db.update(segment).set({ condition }).where(eq(segment.id, owner.segment));

  it.each<[string, Owner, unknown, string]>([
    ["tenant B's topic in A's segment", A, hasTopic(B.topic), B.topic],
    ["an own topic in A's segment", A, notHasTopic(OWN.topic), OWN.topic],
    ["A's topic in an own segment", OWN, hasTopic(A.topic), A.topic],
    [
      "another organization's topic",
      OWN,
      hasTopic(THEIR_A.topic),
      THEIR_A.topic,
    ],
    ["one in a nested group", A, nested(notHasTopic(B.topic)), B.topic],
    ["one two levels down", A, nested(nested(notHasTopic(B.topic))), B.topic],
    ["a missing one", A, hasTopic(GONE), GONE],
    [
      "a missing one next to a real one",
      A,
      {
        logic: "OR",
        groups: [...hasTopic(A.topic).groups, ...notHasTopic(GONE).groups],
      },
      GONE,
    ],
  ])("refuses %s", async (_what, owner, condition, id) => {
    const before = await stored();
    expect(await creating(owner, condition)).toEqual(missingTopic(id));
    expect(await updating(owner, condition)).toEqual(missingTopic(id));
    expect(changedIds(before, await stored())).toEqual([]);
  });

  it.each([[1], [null], [["x"]], [{ id: "x" }]])(
    "refuses %j as a topic",
    async (value) => {
      const before = await stored();
      const refused = badRequest("A topic filter needs the id of a topic");
      expect(await creating(A, hasTopic(value))).toEqual(refused);
      expect(await updating(A, hasTopic(value))).toEqual(refused);
      expect(changedIds(before, await stored())).toEqual([]);
    }
  );

  it.each([A, OWN])("accepts the list's own topic", async (owner) => {
    const created = await creating(owner, nested(hasTopic(owner.topic)));
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.memberCount).toBe(owner.emails.length);
    expect((await updating(owner, notHasTopic(owner.topic))).status).toBe(200);
  });

  it("keeps a deleted topic where the stored condition had it, with its operator", async () => {
    await store(A, hasTopic(GONE));
    // Anywhere in the condition, next to new filters.
    for (const condition of [hasTopic(GONE), nested(hasTopic(GONE))]) {
      expect((await updating(A, condition)).status).toBe(200);
    }
    const before = await stored();
    for (const condition of [
      notHasTopic(GONE),
      nested(notHasTopic(GONE)),
      {
        logic: "OR",
        groups: [...hasTopic(GONE).groups, ...notHasTopic(GONE).groups],
      },
    ]) {
      expect(await updating(A, condition)).toEqual(missingTopic(GONE));
    }
    expect(await updating(A, hasTopic("another"))).toEqual(
      missingTopic("another")
    );
    expect(changedIds(before, await stored())).toEqual([]);
  });

  it("isn't checked for an organization outside the rollout", async () => {
    const { body, status } = await send(
      {
        method: "POST",
        path: "/v1/segments",
        body: { name: "New", condition: hasTopic(GONE) },
      },
      outsideKey
    );
    expect(status, JSON.stringify(body)).toBe(201);
    const updated = await send(
      {
        method: "PATCH",
        path: `/v1/segments/${body.id}`,
        body: { condition: notHasTopic(GONE) },
      },
      outsideKey
    );
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
  });
});

describe("double opt-in for a tenant's topic", () => {
  const FROM = { defaultFrom: "hello@acme.example" };
  const account = () => ({ defaultAwsAccountId: ids.awsAccount });
  const setTenant = (fields: Partial<typeof tenant.$inferInsert>) =>
    db
      .update(tenant)
      .set(fields)
      .where(eq(tenant.id, A.tenantId ?? ""));
  const create = (owner: Owner) =>
    sendFor(owner, {
      method: "POST",
      path: "/v1/topics",
      body: { name: "Confirmed", doubleOptIn: true },
    });
  const update = (owner: Owner) =>
    sendFor(owner, {
      method: "PATCH",
      path: topicPath(owner),
      body: { doubleOptIn: true },
    });
  const needs = (fields: string) =>
    badRequest(
      `"doubleOptIn" needs a sender for the confirmation email. Set ${fields} on the tenant first.`
    );

  it.each<[string, () => Partial<typeof tenant.$inferInsert>, string]>([
    [
      "a sender and an account",
      () => ({}),
      "defaultFrom and defaultAwsAccountId",
    ],
    ["a sender", account, "defaultFrom"],
    ["an account", () => FROM, "defaultAwsAccountId"],
  ])("is refused without %s", async (_what, fields, missing) => {
    const set = fields();
    if (Object.keys(set).length > 0) {
      await setTenant(set);
    }
    const before = await stored();
    expect(await create(A)).toEqual(needs(missing));
    expect(await update(A)).toEqual(needs(missing));
    expect(changedIds(before, await stored())).toEqual([]);
  });

  it("is accepted with both, and in the own list as before", async () => {
    await setTenant({ ...FROM, ...account() });
    for (const owner of [A, OWN]) {
      expect(await create(owner)).toMatchObject({
        status: 201,
        body: { doubleOptIn: true },
      });
      expect(await update(owner)).toMatchObject({
        status: 200,
        body: { doubleOptIn: true },
      });
    }
  });
});
