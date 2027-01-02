/**
 * `?tenant=<name>` on the contact routes, through the real app (src/index.ts):
 * real auth (seeded API keys and sessions), the real rollout gate, the real DB
 * (the worktree's wt-* branch). Only the workflow queue and AWS are replaced.
 *
 * The first organization is in the `tenants` rollout. Its tenants A and B and
 * its own list each have a contact with the same email, phone and external id,
 * subscribed to a topic with the same slug, and a second contact with values
 * of its own. A third tenant is empty. The second organization is outside the
 * rollout and has the same address in a tenant A of its own.
 *
 * File suffix `-db.test.ts` = real Neon test branch (no `@wraps/db` mocks).
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { STSClient } from "@aws-sdk/client-sts";
import { resetRolloutCacheForTests } from "@wraps/auth/rollout";
import {
  apiKey,
  contact,
  contactEvent,
  contactTopic,
  db,
  eq,
  hashContactValue,
  hashPhone,
  member,
  segment,
  session,
  subscription,
  tenant,
  topic,
  workflow,
} from "@wraps/db";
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
  workflowRow,
} from "../(ee)/__tests__/fixtures/real-db";
import {
  BODY_REFUSALS,
  badRequest,
  type Call,
  changedIds,
  DELETED_MEANWHILE,
  FORBIDDEN,
  HINT,
  insertKey,
  join,
  OUTSIDE_THE_ROLLOUT,
  queryRefusals,
  request,
  TENANT_IN_BODY,
  tenantQuery,
  whileTenantIsDeleted,
} from "./fixtures/tenant-requests";

vi.mock("../services/workflow-queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/workflow-queue")>()),
  enqueueWorkflowStep: vi.fn().mockResolvedValue(undefined),
  enqueueWorkflowStepBatch: vi.fn().mockResolvedValue(undefined),
  deleteScheduledStep: vi.fn().mockResolvedValue(undefined),
}));

// index.ts starts a local server unless it thinks it runs on Lambda.
vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "tenant-contacts-db-test");
// A confirmation email signs a link and reads the app URL before it asks for
// the organization's role.
vi.stubEnv("UNSUBSCRIBE_SECRET", "test-secret");
vi.stubEnv("NEXT_PUBLIC_APP_URL", "http://localhost:3000");
const { app } = await import("../index");
const { enqueueWorkflowStepBatch } = await import("../services/workflow-queue");

const dynamoSpy = vi
  .spyOn(DynamoDBClient.prototype, "send")
  .mockImplementation((() =>
    Promise.resolve({ Attributes: { count: { N: "1" } } })) as never);
/** A confirmation email asks for the role once, before it sends. */
const roleSpy = vi
  .spyOn(STSClient.prototype, "send")
  .mockImplementation((() =>
    Promise.reject(new Error("AWS is offline in this test"))) as never);

const PREFIX = `tc-${crypto.randomUUID().slice(0, 8)}`;
const SLUG = "news";
const CONFIRMED_SLUG = "confirmed";
/** What the first contact of every list has. */
const SAME = {
  email: `same@${PREFIX}.example`,
  phone: "+15550000000",
  externalId: "customer-0",
};
/** What no contact has. */
const NEW = {
  email: `new@${PREFIX}.example`,
  phone: "+15550009999",
  externalId: "customer-new",
};

const listOf = (label: string, name: string | null, n: number) => ({
  label,
  /** What a request passes as `?tenant=`, or null for the own list. */
  name,
  tenantId: name && crypto.randomUUID(),
  contact: crypto.randomUUID(),
  second: {
    id: crypto.randomUUID(),
    email: `second-${label}@${PREFIX}.example`,
    phone: `+1555000100${n}`,
    externalId: `second-${label}`,
  },
  topic: crypto.randomUUID(),
  /** A topic with double opt-in. */
  confirmed: crypto.randomUUID(),
  segment: crypto.randomUUID(),
});
type List = ReturnType<typeof listOf>;

const A = listOf("a", "tenant-a", 1);
const B = listOf("b", "tenant-b", 2);
const OWN = listOf("own", null, 3);
/** In the second organization: the same name as A, and one only it has. */
const THEIR_A = listOf("their-a", "tenant-a", 4);
const THEIR_C = listOf("their-c", "tenant-c", 5);
const EMPTY = { name: "tenant-empty", tenantId: crypto.randomUUID() };
const DELETED = "tenant-deleted";

let ids: Awaited<ReturnType<typeof seedBaseOrg>>["ids"];
let orgIds: string[] = [];
let key = "";
let outsideKey = "";
let noAccessKey = "";
const SESSION = `${PREFIX}-session`;
const OUTSIDE_SESSION = `${PREFIX}-session-2`;

async function clear() {
  await db.delete(workflow).where(inArray(workflow.organizationId, orgIds));
  await db.delete(segment).where(inArray(segment.organizationId, orgIds));
  await db.delete(contact).where(inArray(contact.organizationId, orgIds));
  await db.delete(topic).where(inArray(topic.organizationId, orgIds));
  await db.delete(tenant).where(inArray(tenant.organizationId, orgIds));
}

async function seed() {
  const all = [
    ...[A, B, OWN].map((list) => ({ ...list, organizationId: ids.org })),
    ...[THEIR_A, THEIR_C].map((list) => ({
      ...list,
      organizationId: ids.otherOrg,
    })),
  ];
  await db
    .insert(tenant)
    .values([
      ...all.flatMap(({ organizationId, tenantId, name }) =>
        tenantId && name ? [{ id: tenantId, organizationId, name }] : []
      ),
      { id: EMPTY.tenantId, organizationId: ids.org, name: EMPTY.name },
      { organizationId: ids.org, name: DELETED, deletedAt: new Date() },
    ]);
  await db.insert(topic).values(
    all.flatMap(({ organizationId, tenantId, topic: id, confirmed }) => [
      { id, organizationId, tenantId, name: "News", slug: SLUG },
      {
        id: confirmed,
        organizationId,
        tenantId,
        name: "Confirmed",
        slug: CONFIRMED_SLUG,
        doubleOptIn: true,
      },
    ])
  );
  await db.insert(contact).values(
    all.flatMap(({ organizationId, tenantId, label, contact: id, second }) =>
      [
        { id, ...SAME, firstName: label },
        { ...second, firstName: `second ${label}` },
      ].map((values) => ({
        organizationId,
        tenantId,
        ...values,
        emailHash: hashContactValue(values.email),
        phoneHash: hashPhone(values.phone),
        emailStatus: "active" as const,
      }))
    )
  );
  await db.insert(contactTopic).values(
    all.map(({ contact: contactId, topic: topicId }) => ({
      contactId,
      topicId,
    }))
  );
}

beforeAll(async () => {
  ids = (await seedBaseOrg(PREFIX)).ids;
  orgIds = [ids.org, ids.otherOrg];
  await db
    .update(subscription)
    .set({ plan: "business" })
    .where(inArray(subscription.referenceId, orgIds));
  const inOrg = { organizationId: ids.org, createdBy: ids.user, name: PREFIX };
  key = await insertKey(inOrg);
  outsideKey = await insertKey({ ...inOrg, organizationId: ids.otherOrg });
  noAccessKey = await insertKey(inOrg, ["campaigns:read"]);
  const now = new Date();
  await db.insert(member).values({
    id: `${PREFIX}-member-2`,
    organizationId: ids.otherOrg,
    userId: ids.user,
    role: "owner",
    createdAt: now,
  });
  await db.insert(session).values(
    [
      { id: SESSION, activeOrganizationId: ids.org },
      { id: OUTSIDE_SESSION, activeOrganizationId: ids.otherOrg },
    ].map((values) => ({
      ...values,
      token: values.id,
      userId: ids.user,
      expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
      createdAt: now,
      updatedAt: now,
    }))
  );
  vi.stubEnv("WRAPS_ROLLOUT_TENANTS_ORGS", ids.org);
  resetRolloutCacheForTests();
}, 120_000);

afterAll(async () => {
  dynamoSpy.mockRestore();
  roleSpy.mockRestore();
  vi.unstubAllEnvs();
  resetRolloutCacheForTests();
  await clear();
  await db.delete(apiKey).where(inArray(apiKey.organizationId, orgIds));
  await db.delete(session).where(eq(session.userId, ids.user));
  await db.delete(member).where(eq(member.userId, ids.user));
  await cleanupBaseOrg(PREFIX);
}, 120_000);

beforeEach(async () => {
  await clear();
  await seed();
  vi.mocked(enqueueWorkflowStepBatch).mockClear();
  roleSpy.mockClear();
}, 60_000);

const send = (call: Call, bearer = key) => request(app, call, bearer);
/** `call` for one list. */
const sendFor = (list: { name: string | null }, call: Call) =>
  send({ ...call, query: join(call.query, tenantQuery(list.name)) });

/**
 * Every stored contact of both organizations, with its subscriptions and its
 * events, each under a key that starts with the contact's id.
 */
async function stored() {
  const contacts = await db
    .select()
    .from(contact)
    .where(inArray(contact.organizationId, orgIds));
  const subscriptions = await db
    .select()
    .from(contactTopic)
    .where(
      inArray(
        contactTopic.contactId,
        contacts.map((row) => row.id)
      )
    );
  const events = await db
    .select()
    .from(contactEvent)
    .where(inArray(contactEvent.organizationId, orgIds));
  return new Map<string, Record<string, unknown>>([
    ...contacts.map((row) => [row.id, row] as const),
    ...subscriptions.map(
      (row) => [`${row.contactId} ${row.topicId}`, row] as const
    ),
    ...events.map((row) => [`${row.contactId} ${row.id}`, row] as const),
  ]);
}
type Rows = Awaited<ReturnType<typeof stored>>;
/** The contacts with a row that was added, changed or removed. */
const changedContacts = (before: Rows, after: Rows) => [
  ...new Set(changedIds(before, after).map((id) => id.split(" ")[0])),
];
const subscriptionRow = (rows: Rows, contactId: string, topicId: string) =>
  rows.get(`${contactId} ${topicId}`);

const contactPath = (id: string) => `/v1/contacts/${encodeURIComponent(id)}`;

type RouteCase = Call & {
  /** The answer, and what the call left when it writes. */
  // biome-ignore lint/suspicious/noExplicitAny: test reads of JSON bodies
  shows: (body: any, after: Rows) => void;
  /** The contact that a write changes; null for a new one. */
  writes?: string | null;
  status?: number;
};

const ROUTES: Record<string, (list: List) => RouteCase> = {
  "GET /v1/contacts": (list) => ({
    method: "GET",
    path: "/v1/contacts",
    shows: (body) => {
      expect(body.total).toBe(2);
      expect(body.contacts.map((c: { id: string }) => c.id).sort()).toEqual(
        [list.contact, list.second.id].sort()
      );
    },
  }),
  "GET /v1/contacts/:id": (list) => ({
    method: "GET",
    path: contactPath(list.contact),
    shows: (body) =>
      expect(body).toMatchObject({
        id: list.contact,
        firstName: list.label,
        topics: [{ topicId: list.topic, status: "subscribed" }],
      }),
  }),
  "POST /v1/contacts": (list) => ({
    method: "POST",
    path: "/v1/contacts",
    body: { ...NEW, topicSlugs: [SLUG] },
    status: 201,
    writes: null,
    shows: (body, after) => {
      expect(after.get(body.id)).toMatchObject({
        ...NEW,
        organizationId: ids.org,
        tenantId: list.tenantId,
      });
      expect(subscriptionRow(after, body.id, list.topic)).toMatchObject({
        status: "subscribed",
      });
    },
  }),
  "PATCH /v1/contacts/:id": (list) => ({
    method: "PATCH",
    path: contactPath(list.contact),
    body: { firstName: "Changed" },
    writes: list.contact,
    shows: (body, after) => {
      expect(body).toMatchObject({ id: list.contact, firstName: "Changed" });
      expect(after.get(list.contact)).toMatchObject({
        firstName: "Changed",
        tenantId: list.tenantId,
      });
    },
  }),
  "DELETE /v1/contacts/:id": (list) => ({
    method: "DELETE",
    path: contactPath(list.contact),
    writes: list.contact,
    shows: (_body, after) => expect(after.has(list.contact)).toBe(false),
  }),
  "PUT /v1/contacts/:id/topics": (list) => ({
    method: "PUT",
    path: `${contactPath(list.contact)}/topics`,
    body: { topicIds: [] },
    writes: list.contact,
    shows: (body, after) => {
      expect(body.topics).toEqual([
        expect.objectContaining({
          topicId: list.topic,
          status: "unsubscribed",
        }),
      ]);
      expect(subscriptionRow(after, list.contact, list.topic)).toMatchObject({
        status: "unsubscribed",
      });
    },
  }),
  "DELETE /v1/contacts": (list) => ({
    method: "DELETE",
    path: "/v1/contacts",
    body: { ids: [list.contact] },
    writes: list.contact,
    shows: (body, after) => {
      expect(body.deleted).toBe(1);
      expect(after.has(list.contact)).toBe(false);
    },
  }),
};
const ROUTE_NAMES = Object.keys(ROUTES);

const EVENTS_UPDATED = "POST /v1/contacts/events/updated";
const eventsUpdated = (...contactIds: string[]): Call => ({
  method: "POST",
  path: "/v1/contacts/events/updated",
  body: {
    contacts: contactIds.map((contactId) => ({
      contactId,
      updatedFields: ["email"],
    })),
  },
});

const routeFor = (name: string, list: List): RouteCase => {
  const build = ROUTES[name];
  if (!build) throw new Error(`no route ${name}`);
  return build(list);
};
/** The eight routes of the group. The dashboard's own one takes a session. */
const callFor = (
  name: string,
  list: List
): { call: Call; bearer: string; outsideBearer: string } =>
  name === EVENTS_UPDATED
    ? {
        call: eventsUpdated(list.contact),
        bearer: SESSION,
        outsideBearer: OUTSIDE_SESSION,
      }
    : {
        call: routeFor(name, list),
        bearer: key,
        outsideBearer: outsideKey,
      };
const ALL_NAMES = [...ROUTE_NAMES, EVENTS_UPDATED];

/** `route` with the contact named by email or external id instead. */
const byOther = (route: RouteCase, id: string) => ({
  ...route,
  path: contactPath(id),
});

describe("each route works on one list", () => {
  /** Only these three take another id than the contact's own. */
  const otherIds = (name: string): { how: string; as: string | null }[] =>
    /^(GET|PATCH|DELETE) .*\/:id$/.test(name)
      ? [
          { how: ", by email", as: SAME.email },
          { how: ", by external id", as: SAME.externalId },
        ]
      : [];

  it.each(
    ROUTE_NAMES.flatMap((name) =>
      [{ how: "", as: null }, ...otherIds(name)].flatMap((id) => [
        { ...id, name, owner: "tenant A's", list: A },
        { ...id, name, owner: "the own", list: OWN },
      ])
    )
  )("$name on $owner list$how", async ({ name, list, as }) => {
    const ownId = routeFor(name, list);
    const route = as ? byOther(ownId, as) : ownId;
    const before = await stored();
    const res = await sendFor(list, route);
    expect(res.status, JSON.stringify(res.body)).toBe(route.status ?? 200);
    const after = await stored();
    const changed = changedContacts(before, after);
    if (route.writes === undefined) {
      expect(changed).toEqual([]);
    } else {
      expect(changed).toEqual([route.writes ?? res.body.id]);
    }
    route.shows(res.body, after);
  });

  it("finds one contact when the address is searched in A", async () => {
    const res = await sendFor(A, {
      method: "GET",
      path: "/v1/contacts",
      query: `search=${encodeURIComponent(SAME.email)}`,
    });
    expect(res.body).toMatchObject({
      total: 1,
      contacts: [{ id: A.contact, firstName: A.label }],
    });
  });

  it("deletes only A's contact when the ids of all three are sent for A", async () => {
    const before = await stored();
    expect(
      await sendFor(A, {
        method: "DELETE",
        path: "/v1/contacts",
        body: { ids: [OWN.contact, A.contact, B.contact] },
      })
    ).toEqual({ status: 200, body: { success: true, deleted: 1 } });
    expect(changedContacts(before, await stored())).toEqual([A.contact]);
  });

  it("reports an update only for the own contact", async () => {
    const before = await stored();
    expect(
      await send(eventsUpdated(A.contact, OWN.contact, B.contact), SESSION)
    ).toEqual({ status: 200, body: { accepted: 1 } });
    expect(changedContacts(before, await stored())).toEqual([OWN.contact]);
  });
});

describe("a contact that isn't in the list", () => {
  const notFound = (hint = "") => ({
    status: 404,
    body: { error: `Contact not found${hint}`, code: "NOT_FOUND" },
  });

  it.each(ROUTE_NAMES.filter((name) => name.includes("/:id")))(
    "%s is a 404 and changes nothing",
    async (name) => {
      const before = await stored();
      const route = routeFor(name, A);
      // The same answer for A's contact and for one that exists nowhere.
      const calls = [
        route,
        routeFor(name, { ...A, contact: crypto.randomUUID() }),
        ...(name.endsWith("/topics")
          ? []
          : [A.second.email, A.second.externalId].map((id) =>
              byOther(route, id)
            )),
      ];
      for (const call of calls) {
        expect(await sendFor(B, call)).toEqual(notFound());
        expect(await sendFor(OWN, call)).toEqual(notFound(`.${HINT}`));
        // Outside the rollout, no word about tenants.
        expect(await send(call, outsideKey)).toEqual(notFound());
      }
      expect(changedIds(before, await stored())).toEqual([]);
    }
  );

  it("DELETE /v1/contacts counts nothing and changes nothing", async () => {
    const before = await stored();
    for (const list of [B, OWN]) {
      expect(await sendFor(list, routeFor("DELETE /v1/contacts", A))).toEqual({
        status: 200,
        body: { success: true, deleted: 0 },
      });
    }
    expect(changedIds(before, await stored())).toEqual([]);
  });
});

describe("an address is taken only in its own list", () => {
  const conflict = (field: string) => ({
    status: 409,
    body: {
      error: `Contact with this ${field} already exists`,
      code: "CONFLICT",
    },
  });
  const FIELDS = ["email", "phone", "externalId"] as const;

  it.each(FIELDS)("creating the same %s", async (field) => {
    const create: Call = {
      method: "POST",
      path: "/v1/contacts",
      body: {
        // A contact needs an email or a phone.
        ...(field === "externalId" ? { email: NEW.email } : {}),
        [field]: SAME[field],
      },
    };
    const before = await stored();
    expect(await sendFor(A, create)).toEqual(conflict(field));
    expect(await sendFor(OWN, create)).toEqual(conflict(field));
    expect(changedIds(before, await stored())).toEqual([]);

    const created = await sendFor(EMPTY, create);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await stored()).get(created.body.id)).toMatchObject({
      tenantId: EMPTY.tenantId,
      [field]: SAME[field],
    });
  });

  it.each(FIELDS)("changing to another contact's %s", async (field) => {
    const patch = (list: List): Call => ({
      method: "PATCH",
      path: contactPath(A.contact),
      body: { [field]: list.second[field] },
    });
    const before = await stored();
    expect(await sendFor(A, patch(A))).toEqual(conflict(field));
    expect(changedIds(before, await stored())).toEqual([]);
    for (const other of [B, OWN]) {
      const res = await sendFor(A, patch(other));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body[field]).toBe(other.second[field]);
    }
    expect(changedContacts(before, await stored())).toEqual([A.contact]);
  });
});

describe("a contact joins only its own list's topics", () => {
  const WRITES: [string, (list: List, body: Call["body"]) => Call][] = [
    [
      "POST /v1/contacts",
      (_list, body) => ({
        method: "POST",
        path: "/v1/contacts",
        body: { ...NEW, ...body },
      }),
    ],
    [
      "PATCH /v1/contacts/:id",
      (list, body) => ({
        method: "PATCH",
        path: contactPath(list.second.id),
        body,
      }),
    ],
    [
      "PUT /v1/contacts/:id/topics",
      (list, body) => ({
        method: "PUT",
        path: `${contactPath(list.second.id)}/topics`,
        body,
      }),
    ],
  ];
  /** The subscriptions a call changed, as `[contactId, topicId, status]`. */
  const changedSubscriptions = (before: Rows, after: Rows) =>
    changedIds(before, after)
      .map((id) => after.get(id))
      .filter((row) => row?.topicId)
      .map((row) => [row?.contactId, row?.topicId, row?.status]);

  it.each(WRITES)("%s: a slug picks its own topic", async (_name, call) => {
    for (const list of [A, OWN]) {
      const before = await stored();
      const res = await sendFor(list, call(list, { topicSlugs: [SLUG] }));
      expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
      expect(changedSubscriptions(before, await stored())).toEqual([
        [res.body.id ?? list.second.id, list.topic, "subscribed"],
      ]);
    }
  });

  it.each(WRITES)("%s: another list's topic ids", async (_name, call) => {
    const before = await stored();
    const res = await sendFor(
      A,
      call(A, { topicIds: [B.topic, OWN.topic, B.confirmed, OWN.confirmed] })
    );
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect(res.body.pendingTopics).toBeUndefined();
    expect(changedSubscriptions(before, await stored())).toEqual([]);
  });

  it.each(["topicSlugs", "topicIds"])(
    "PATCH with %s subscribes a contact again that had left",
    async (field) => {
      for (const list of [A, OWN]) {
        await setSubscription(list, "unsubscribed");
      }
      const before = await stored();
      const res = await sendFor(A, {
        method: "PATCH",
        path: contactPath(A.contact),
        body: { [field]: [field === "topicIds" ? A.topic : SLUG] },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const after = await stored();
      expect(changedSubscriptions(before, after)).toEqual([
        [A.contact, A.topic, "subscribed"],
      ]);
      expect(changedContacts(before, after)).toEqual([A.contact]);
    }
  );
});

/** Writes the first contact's subscription to `topicId`; null removes it. */
async function setSubscription(
  list: List,
  status: "subscribed" | "unsubscribed" | null,
  topicId = list.topic
) {
  await db.delete(contactTopic).where(eq(contactTopic.contactId, list.contact));
  if (status) {
    await db
      .insert(contactTopic)
      .values({ contactId: list.contact, topicId, status });
  }
}

describe("a change starts only its own list's workflows", () => {
  const KINDS = {
    created: "contact_created",
    updated: "contact_updated",
    subscribed: "topic_subscribed",
    unsubscribed: "topic_unsubscribed",
    entry: "segment_entry",
    exit: "segment_exit",
  } as const;
  type Kind = keyof typeof KINDS;
  const workflowId = (list: List, kind: Kind) =>
    `${PREFIX}-${list.label}-${kind}`;

  beforeEach(async () => {
    for (const list of [A, OWN]) {
      await db.insert(segment).values({
        id: list.segment,
        organizationId: ids.org,
        tenantId: list.tenantId,
        name: "Active readers",
        condition: {
          logic: "AND",
          groups: [
            {
              filters: [
                { field: "status", operator: "equals", value: "active" },
                { field: "topics", operator: "hasTopic", value: list.topic },
              ],
            },
          ],
        },
      });
      await db.insert(workflow).values(
        (Object.keys(KINDS) as Kind[]).map((kind) =>
          workflowRow(ids, {
            id: workflowId(list, kind),
            tenantId: list.tenantId,
            triggerType: KINDS[kind],
            triggerConfig: { topicId: list.topic, segmentId: list.segment },
          })
        )
      );
    }
  });

  /** Every queued trigger, as `[workflowId, contactId]`. */
  const queued = () =>
    vi
      .mocked(enqueueWorkflowStepBatch)
      .mock.calls.flatMap(([jobs]) => jobs)
      .map((job) => {
        if (job.type !== "trigger") {
          throw new Error(`Unexpected ${job.type} job`);
        }
        return [job.workflowId, job.contactId];
      })
      .sort();

  type Before = {
    emailStatus: "active" | "bounced";
    topic: "subscribed" | "unsubscribed" | null;
  };
  const create = () => ({ method: "POST", path: "/v1/contacts" });
  const patch = (list: List) => ({
    method: "PATCH",
    path: contactPath(list.contact),
  });
  const put = (list: List) => ({
    method: "PUT",
    path: `${contactPath(list.contact)}/topics`,
  });
  const CASES: {
    what: string;
    call: (list: List) => Call;
    body: Record<string, unknown>;
    before: Before | null;
    starts: Kind[];
  }[] = [
    {
      what: "POST with a topic",
      call: create,
      body: { email: NEW.email, topicSlugs: [SLUG] },
      before: null,
      starts: ["created", "entry", "subscribed"],
    },
    {
      what: "PATCH to bounced",
      call: patch,
      body: { emailStatus: "bounced" },
      before: { emailStatus: "active", topic: "subscribed" },
      starts: ["updated", "exit"],
    },
    {
      what: "PATCH to active",
      call: patch,
      body: { emailStatus: "active" },
      before: { emailStatus: "bounced", topic: "subscribed" },
      starts: ["updated", "entry"],
    },
    {
      what: "PATCH with a new topic",
      call: patch,
      body: { topicSlugs: [SLUG] },
      before: { emailStatus: "active", topic: null },
      starts: ["updated", "subscribed", "entry"],
    },
    {
      what: "PATCH with a topic the contact had left",
      call: patch,
      body: { topicSlugs: [SLUG] },
      before: { emailStatus: "active", topic: "unsubscribed" },
      starts: ["updated", "subscribed", "entry"],
    },
    {
      what: "PUT with a new topic",
      call: put,
      body: { topicSlugs: [SLUG] },
      before: { emailStatus: "active", topic: null },
      starts: ["subscribed", "entry"],
    },
    {
      what: "PUT without the topic",
      call: put,
      body: { topicIds: [] },
      before: { emailStatus: "active", topic: "subscribed" },
      starts: ["unsubscribed", "exit"],
    },
  ];

  it.each(
    CASES.flatMap((row) => [
      { ...row, owner: "tenant A", list: A },
      { ...row, owner: "the own list", list: OWN },
    ])
  )("$what, in $owner", async ({ call, body, before, starts, list }) => {
    if (before) {
      // Both lists, so the other one's workflows could start as well.
      for (const each of [A, OWN]) {
        await db
          .update(contact)
          .set({ emailStatus: before.emailStatus })
          .where(eq(contact.id, each.contact));
        await setSubscription(each, before.topic);
      }
    }
    const res = await sendFor(list, { ...call(list), body });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    const contactId = before ? list.contact : res.body.id;
    expect(queued()).toEqual(
      starts.map((kind) => [workflowId(list, kind), contactId]).sort()
    );
  });
});

describe("a tenant that can't be used is refused, never ignored", () => {
  it.each(ALL_NAMES)("%s, in the query string", async (name) => {
    const before = await stored();
    const own = callFor(name, OWN);
    for (const [query, answer] of queryRefusals({
      deleted: DELETED,
      elsewhere: "tenant-c",
    })) {
      expect(await send({ ...own.call, query }, own.bearer)).toEqual(answer);
    }
    const theirs = callFor(name, THEIR_A);
    expect(
      await send(
        { ...theirs.call, query: "tenant=tenant-a" },
        theirs.outsideBearer
      )
    ).toEqual(OUTSIDE_THE_ROLLOUT);
    expect(changedIds(before, await stored())).toEqual([]);
  });

  it.each(ALL_NAMES.filter((name) => !name.startsWith("GET")))(
    "%s, in the body",
    async (name) => {
      const before = await stored();
      const { call, bearer, outsideBearer } = callFor(name, OWN);
      const withField = (field: Record<string, unknown>, query?: string) => ({
        ...call,
        query,
        body: { ...call.body, ...field },
      });
      for (const field of BODY_REFUSALS) {
        expect(await send(withField(field), bearer)).toEqual(TENANT_IN_BODY);
      }
      const named = { tenant: "tenant-a" };
      expect(await send(withField(named, "tenant=tenant-a"), bearer)).toEqual(
        TENANT_IN_BODY
      );
      expect(await send(withField(named), outsideBearer)).toEqual(
        OUTSIDE_THE_ROLLOUT
      );
      expect(changedIds(before, await stored())).toEqual([]);
    }
  );

  it(`${EVENTS_UPDATED} takes no tenant at all`, async () => {
    const before = await stored();
    for (const contactId of [A.contact, OWN.contact]) {
      expect(
        await send(
          { ...eventsUpdated(contactId), query: "tenant=tenant-a" },
          SESSION
        )
      ).toEqual(badRequest(`This route doesn't take "tenant".`));
    }
    expect(changedIds(before, await stored())).toEqual([]);
  });
});

describe("a caller without the permission", () => {
  it.each(ROUTE_NAMES)(
    "%s doesn't tell whether a tenant exists",
    async (name) => {
      const own = routeFor(name, OWN);
      for (const tenantName of ["tenant-a", "nobody"]) {
        expect(
          await send({ ...own, query: tenantQuery(tenantName) }, noAccessKey)
        ).toEqual(FORBIDDEN);
      }
    }
  );
});

describe("a tenant that is deleted while a contact is being added", () => {
  it("POST /v1/contacts waits for the delete, then is a 404", async () => {
    const before = await stored();
    expect(
      await whileTenantIsDeleted(ids.org, "tenant-a", () =>
        sendFor(A, routeFor("POST /v1/contacts", A))
      )
    ).toEqual(DELETED_MEANWHILE);
    expect(changedIds(before, await stored())).toEqual([]);
  }, 60_000);
});

describe("a topic with double opt-in", () => {
  const body = { topicSlugs: [CONFIRMED_SLUG] };
  const CASES: {
    what: string;
    call: (list: List) => Call;
    hadLeft?: boolean;
  }[] = [
    {
      what: "POST",
      call: () => ({
        method: "POST",
        path: "/v1/contacts",
        body: { email: NEW.email, ...body },
      }),
    },
    {
      what: "PATCH",
      call: (list) => ({
        method: "PATCH",
        path: contactPath(list.contact),
        body,
      }),
    },
    {
      what: "PATCH after an unsubscribe",
      call: (list) => ({
        method: "PATCH",
        path: contactPath(list.contact),
        body,
      }),
      hadLeft: true,
    },
    {
      what: "PUT",
      call: (list) => ({
        method: "PUT",
        path: `${contactPath(list.contact)}/topics`,
        body,
      }),
    },
  ];

  it.each(
    CASES.flatMap((row) => [
      { ...row, list: A, whose: "a tenant's contact, without", emails: 0 },
      { ...row, list: OWN, whose: "an own contact, with", emails: 1 },
    ])
  )(
    "$what stays pending for $whose an email",
    async ({ call, hadLeft, list, emails }) => {
      if (hadLeft) {
        await setSubscription(list, "unsubscribed", list.confirmed);
      }
      const res = await sendFor(list, call(list));
      expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
      expect(res.body.pendingTopics).toEqual([list.confirmed]);
      expect(
        subscriptionRow(
          await stored(),
          res.body.id ?? list.contact,
          list.confirmed
        )
      ).toMatchObject({
        status: "pending",
        subscribedAt: null,
        confirmedAt: null,
      });
      expect(roleSpy).toHaveBeenCalledTimes(emails);
    }
  );
});
