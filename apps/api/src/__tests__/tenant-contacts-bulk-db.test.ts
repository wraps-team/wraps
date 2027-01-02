/**
 * `?tenant=<name>` on the contact import, export and validate routes, through
 * the real app (src/index.ts): real auth (seeded API keys), the real rollout
 * gate, the real DB (the worktree's wt-* branch). Only SES, the AWS credential
 * lookup and the notification sender are replaced.
 *
 * The first organization is in the `tenants` rollout. Its tenants A and B and
 * its own list each have a contact with the same email and phone, subscribed
 * to the list's topic, and a second contact with values of its own. The second
 * organization is outside the rollout and has the same address in a tenant A
 * of its own.
 *
 * File suffix `-db.test.ts` = real Neon test branch (no `@wraps/db` mocks).
 */
import { notifyUser } from "@wraps/auth/notify";
import { resetRolloutCacheForTests } from "@wraps/auth/rollout";
import {
  apiKey,
  auditLog,
  awsAccount,
  contact,
  contactTopic,
  db,
  eq,
  hashContactValue,
  hashPhone,
  listChangeMarkerRows,
  softDeleteTenant,
  subscription,
  tenant,
  topic,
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
} from "../(ee)/__tests__/fixtures/real-db";
import {
  BODY_REFUSALS,
  type Call,
  changedIds,
  DELETED_MEANWHILE,
  FORBIDDEN,
  insertKey,
  join,
  OUTSIDE_THE_ROLLOUT,
  queryRefusals,
  request,
  TENANT_IN_BODY,
  TENANT_IN_ROW,
  tenantQuery,
  whileTenantIsDeleted,
} from "./fixtures/tenant-requests";

const ses = vi.hoisted(() => ({
  calls: [] as string[],
  /** Runs before SES answers for an address. */
  before: async (_address: string) => {},
  verdict: "HIGH",
}));

vi.mock("@aws-sdk/client-sesv2", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@aws-sdk/client-sesv2")>();
  class FakeSESv2Client {
    async send(command: { input: { EmailAddress: string } }) {
      const address = command.input.EmailAddress;
      ses.calls.push(address);
      await ses.before(address);
      return {
        MailboxValidation: { IsValid: { ConfidenceVerdict: ses.verdict } },
      };
    }
  }
  return { ...actual, SESv2Client: FakeSESv2Client };
});

vi.mock("../services/credentials", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/credentials")>()),
  getCredentials: vi.fn(async () => ({
    accessKeyId: "AKIATESTFAKE",
    secretAccessKey: "fake-secret",
    sessionToken: "fake-session",
    expiration: new Date(Date.now() + 60 * 60 * 1000),
    region: "us-east-1",
  })),
}));

vi.mock("@wraps/auth/notify", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@wraps/auth/notify")>()),
  notifyUser: vi.fn(async () => undefined),
}));

// index.ts starts a local server unless it thinks it runs on Lambda.
vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "tenant-contacts-bulk-db-test");
const { app } = await import("../index");

const PREFIX = `tcb-${crypto.randomUUID().slice(0, 8)}`;
/** What the first contact of every list has. */
const SAME = { email: `same@${PREFIX}.example`, phone: "+15550000000" };
/** What no contact has. */
const NEW = { email: `new@${PREFIX}.example`, phone: "+15550009999" };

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
  },
  topic: crypto.randomUUID(),
});
type List = ReturnType<typeof listOf>;

const A = listOf("a", "tenant-a", 1);
const B = listOf("b", "tenant-b", 2);
const OWN = listOf("own", null, 3);
/** In the second organization: the same name as A, one only it has, its own. */
const THEIR_A = listOf("their-a", "tenant-a", 4);
const THEIR_C = listOf("their-c", "tenant-c", 5);
const THEIR_OWN = listOf("their-own", null, 6);
const DELETED = "tenant-deleted";

const LISTS = [
  { whose: "tenant A", list: A },
  { whose: "the organization", list: OWN },
];

let ids: Awaited<ReturnType<typeof seedBaseOrg>>["ids"];
let orgIds: string[] = [];
let key = "";
let outsideKey = "";
let noAccessKey = "";

async function clear() {
  await db.delete(contact).where(inArray(contact.organizationId, orgIds));
  await db.delete(topic).where(inArray(topic.organizationId, orgIds));
  await db.delete(tenant).where(inArray(tenant.organizationId, orgIds));
  await db.delete(auditLog).where(inArray(auditLog.organizationId, orgIds));
}

async function seed() {
  const all = [
    ...[A, B, OWN].map((list) => ({ ...list, organizationId: ids.org })),
    ...[THEIR_A, THEIR_C, THEIR_OWN].map((list) => ({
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
      { organizationId: ids.org, name: DELETED, deletedAt: new Date() },
    ]);
  await db.insert(topic).values(
    all.map(({ organizationId, tenantId, label, topic: id }) => ({
      id,
      organizationId,
      tenantId,
      name: `News ${label}`,
      slug: "news",
    }))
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
  await db
    .update(awsAccount)
    .set({ healthDetail: { sesPricingPlan: { current: "PRO" } } } as never)
    .where(inArray(awsAccount.organizationId, orgIds));
  const inOrg = { organizationId: ids.org, createdBy: ids.user, name: PREFIX };
  key = await insertKey(inOrg);
  outsideKey = await insertKey({ ...inOrg, organizationId: ids.otherOrg });
  noAccessKey = await insertKey(inOrg, ["campaigns:read"]);
  vi.stubEnv("WRAPS_ROLLOUT_TENANTS_ORGS", ids.org);
  resetRolloutCacheForTests();
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  resetRolloutCacheForTests();
  await clear();
  await db.delete(apiKey).where(inArray(apiKey.organizationId, orgIds));
  await cleanupBaseOrg(PREFIX);
}, 120_000);

beforeEach(async () => {
  await clear();
  await seed();
  ses.calls = [];
  ses.before = async () => {};
  ses.verdict = "HIGH";
  vi.mocked(notifyUser).mockClear();
}, 60_000);

const send = (call: Call, bearer = key) => request(app, call, bearer);
/** `call` for one list. */
const sendFor = (list: { name: string | null }, call: Call) =>
  send({ ...call, query: join(call.query, tenantQuery(list.name)) });

const importOf = (
  contacts: unknown[],
  extra: Record<string, unknown> = {}
): Call => ({
  method: "POST",
  path: "/v1/contacts/import",
  body: { contacts, ...extra },
});
const validateOf = (emails: string[]): Call => ({
  method: "POST",
  path: "/v1/contacts/validate",
  body: { awsAccountId: ids.awsAccount, emails },
});
const EXPORT: Call = { method: "GET", path: "/v1/contacts/export" };

/** The export with its headers; the shared helper reads only JSON. */
async function download(list: List, query = "") {
  const res = await app.handle(
    new Request(
      `http://localhost${EXPORT.path}?${join(query, tenantQuery(list.name))}`,
      { headers: { authorization: `Bearer ${key}` } }
    )
  );
  return { status: res.status, headers: res.headers, text: await res.text() };
}

/**
 * Every stored contact of both organizations and its subscriptions, each under
 * a key that starts with the contact's id.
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
  return new Map<string, Record<string, unknown>>([
    ...contacts.map((row) => [row.id, row] as const),
    ...subscriptions.map(
      (row) => [`${row.contactId} ${row.topicId}`, row] as const
    ),
  ]);
}
type Rows = Awaited<ReturnType<typeof stored>>;
/** The contacts with a row that was added, changed or removed. */
const changedContacts = (before: Rows, after: Rows) => [
  ...new Set(changedIds(before, after).map((id) => id.split(" ")[0])),
];
/** The contacts that weren't there, without their id. */
const addedContacts = (before: Rows, after: Rows) =>
  [...after].filter(([id]) => !(before.has(id) || id.includes(" ")));

const audits = () =>
  db.select().from(auditLog).where(inArray(auditLog.organizationId, orgIds));

/** No contact, subscription, audit row, notification or SES call. */
async function expectNothingDone(before: Rows) {
  expect(changedIds(before, await stored())).toEqual([]);
  expect(await audits()).toEqual([]);
  expect(notifyUser).not.toHaveBeenCalled();
  expect(ses.calls).toEqual([]);
}

describe("import works on one list", () => {
  it("adds the same file to A, B and the own list as separate contacts", async () => {
    const file = importOf([
      { ...NEW, firstName: "New" },
      { email: `new-2@${PREFIX}.example` },
    ]);
    for (const list of [A, B, OWN]) {
      const before = await stored();
      const res = await sendFor(list, file);
      expect(res).toMatchObject({ status: 200, body: { created: 2 } });
      const after = await stored();
      const added = addedContacts(before, after);
      expect(added.map(([, row]) => row.email).sort()).toEqual(
        [NEW.email, `new-2@${PREFIX}.example`].sort()
      );
      for (const [, row] of added) {
        expect(row).toMatchObject({
          organizationId: ids.org,
          tenantId: list.tenantId,
        });
      }
      expect(changedContacts(before, after).sort()).toEqual(
        added.map(([id]) => id).sort()
      );
    }
  });

  it.each(LISTS)(
    "update changes only the contact of $whose, matched by email",
    async ({ list }) => {
      const before = await stored();
      const res = await sendFor(
        list,
        importOf([{ email: SAME.email, firstName: "Changed" }], {
          duplicateStrategy: "update",
        })
      );
      expect(res).toMatchObject({
        status: 200,
        body: { created: 0, updated: 1 },
      });
      const after = await stored();
      expect(changedContacts(before, after)).toEqual([list.contact]);
      expect(after.get(list.contact)).toMatchObject({ firstName: "Changed" });
    }
  );

  it.each(LISTS)(
    "update changes only the contact of $whose, matched by phone alone",
    async ({ list }) => {
      const before = await stored();
      const res = await sendFor(
        list,
        importOf([{ ...NEW, phone: SAME.phone, firstName: "Changed" }], {
          duplicateStrategy: "update",
        })
      );
      expect(res).toMatchObject({
        status: 200,
        body: { created: 0, updated: 1 },
      });
      const after = await stored();
      expect(changedContacts(before, after)).toEqual([list.contact]);
      expect(after.get(list.contact)).toMatchObject({
        email: SAME.email,
        firstName: "Changed",
      });
    }
  );

  it.each(LISTS)(
    "skip leaves the contact of $whose as it is",
    async ({ list }) => {
      const before = await stored();
      expect(
        await sendFor(
          list,
          importOf([{ email: SAME.email, firstName: "Changed" }])
        )
      ).toMatchObject({ status: 200, body: { created: 0, skipped: 1 } });
      expect(changedIds(before, await stored())).toEqual([]);
    }
  );
});

describe("an address that is unsubscribed in A", () => {
  beforeEach(async () => {
    await db
      .update(contact)
      .set({ emailStatus: "unsubscribed", emailUnsubscribedAt: new Date() })
      .where(inArray(contact.id, [A.contact, A.second.id]));
  });

  it.each([
    { given: "no status", emailStatus: undefined, becomes: "active" },
    { given: "active", emailStatus: "active", becomes: "active" },
    { given: "bounced", emailStatus: "bounced", becomes: "bounced" },
  ])(
    "is a new contact in B with the row's status: $given",
    async ({ emailStatus, becomes }) => {
      const before = await stored();
      const res = await sendFor(
        B,
        importOf([{ email: A.second.email, emailStatus }], {
          duplicateStrategy: "update",
        })
      );
      expect(res).toMatchObject({ status: 200, body: { created: 1 } });
      const after = await stored();
      const [[id, row] = []] = addedContacts(before, after);
      expect(row).toMatchObject({
        tenantId: B.tenantId,
        emailStatus: becomes,
        emailUnsubscribedAt: null,
      });
      expect(changedContacts(before, after)).toEqual([id]);
    }
  );

  it("can't be made active again by an import into A", async () => {
    const before = await stored();
    await sendFor(
      A,
      importOf([{ email: SAME.email, emailStatus: "active" }], {
        duplicateStrategy: "update",
      })
    );
    expect((await stored()).get(A.contact)).toMatchObject({
      emailStatus: "unsubscribed",
      emailUnsubscribedAt: before.get(A.contact)?.emailUnsubscribedAt,
    });
  });

  it("an import into B blocks the address only in B", async () => {
    const before = await stored();
    await sendFor(
      B,
      importOf([{ email: SAME.email, emailStatus: "complained" }], {
        duplicateStrategy: "update",
      })
    );
    const after = await stored();
    expect(changedContacts(before, after)).toEqual([B.contact]);
    expect(after.get(B.contact)).toMatchObject({ emailStatus: "complained" });
  });
});

describe("import subscribes only to the named list's topics", () => {
  it.each(LISTS)("into the list of $whose", async ({ list }) => {
    const before = await stored();
    const res = await sendFor(
      list,
      importOf([{ email: NEW.email }, { email: list.second.email }], {
        duplicateStrategy: "update",
        topicIds: [A.topic, B.topic, OWN.topic, THEIR_A.topic],
      })
    );
    expect(res).toMatchObject({
      status: 200,
      body: { created: 1, updated: 1 },
    });
    const after = await stored();
    const [[id] = []] = addedContacts(before, after);
    expect(
      changedIds(before, after)
        .filter((changed) => changed.includes(" "))
        .sort()
    ).toEqual(
      [`${id} ${list.topic}`, `${list.second.id} ${list.topic}`].sort()
    );
    expect(after.get(`${id} ${list.topic}`)).toMatchObject({
      status: "subscribed",
    });
  });
});

describe("export has one list", () => {
  it.each(LISTS)(
    "the contacts and topics of $whose, as JSON",
    async ({ list }) => {
      const before = await stored();
      const { status, headers, text } = await download(list);
      expect(status).toBe(200);
      expect(headers.get("x-export-total")).toBe("2");
      const body = JSON.parse(text);
      expect(body).toMatchObject({ total: 2, truncated: false });
      expect(
        body.contacts
          .map((c: { id: string; topics: { topicId: string }[] }) => [
            c.id,
            c.topics.map((t) => t.topicId),
          ])
          .sort()
      ).toEqual(
        [
          [list.contact, [list.topic]],
          [list.second.id, []],
        ].sort()
      );
      await expectNothingDone(before);
    }
  );

  it.each([
    { ...LISTS[0], list: A, file: "contacts-tenant-a-" },
    { ...LISTS[1], list: OWN, file: "contacts-" },
  ])(
    "the contacts and topics of $whose, as CSV, named after the list",
    async ({ list, file }) => {
      const { status, headers, text } = await download(list, "format=csv");
      expect(status).toBe(200);
      expect(headers.get("x-export-total")).toBe("2");
      expect(headers.get("content-disposition")).toMatch(
        new RegExp(`^attachment; filename="${file}\\d{4}-\\d{2}-\\d{2}\\.csv"$`)
      );
      const [header = "", ...lines] = text.split("\n");
      const columns = header.split(",");
      const cell = (line: string, column: string) =>
        line.split(",")[columns.indexOf(column)];
      expect(
        lines.map((line) => [cell(line, "Email"), cell(line, "Topics")]).sort()
      ).toEqual(
        [
          [SAME.email, `News ${list.label}`],
          [list.second.email, ""],
        ].sort()
      );
    }
  );

  it.each(LISTS)("the contacts of $whose, filtered", async ({ list }) => {
    await db
      .update(contact)
      .set({ emailStatus: "bounced" })
      .where(
        inArray(
          contact.id,
          [A, B, OWN].map((each) => each.contact)
        )
      );
    const found = async (query: string) => {
      const { headers, text } = await download(list, query);
      const rows: { id: string }[] = JSON.parse(text).contacts;
      expect(headers.get("x-export-total")).toBe(String(rows.length));
      return rows.map((row) => row.id);
    };
    const search = encodeURIComponent(SAME.email);
    expect(await found(`search=${search}`)).toEqual([list.contact]);
    expect(await found("emailStatus=bounced")).toEqual([list.contact]);
    expect(await found(`topicId=${list.topic}`)).toEqual([list.contact]);
    expect(await found(`topicId=${B.topic}`)).toEqual([]);
  });
});

describe("validate", () => {
  it("answers the same with and without a tenant", async () => {
    const before = await stored();
    const call = validateOf([NEW.email, "not an address"]);
    const without = await sendFor(OWN, call);
    expect(without).toEqual({
      status: 200,
      body: {
        verdicts: { [NEW.email]: "HIGH" },
        validatedCount: 1,
        stoppedEarly: false,
        invalid: ["not an address"],
      },
    });
    expect(ses.calls).toEqual([NEW.email]);
    expect(await sendFor(A, call)).toEqual(without);
    expect(ses.calls).toEqual([NEW.email, NEW.email]);
    expect(changedIds(before, await stored())).toEqual([]);
  });

  it("refuses an unknown tenant before it counts the addresses", async () => {
    const tooMany = validateOf(
      Array.from({ length: 101 }, (_, n) => `many-${n}@${PREFIX}.example`)
    );
    expect(await sendFor({ name: "nobody" }, tooMany)).toMatchObject({
      status: 404,
      body: { error: expect.stringContaining('Tenant "nobody" not found') },
    });
    expect(await sendFor(A, tooMany)).toMatchObject({
      status: 400,
      body: { error: expect.stringContaining("at most 100 addresses") },
    });
    expect(ses.calls).toEqual([]);
  });
});

const ROUTES: Record<string, () => Call> = {
  "GET /v1/contacts/export": () => EXPORT,
  "POST /v1/contacts/import": () => importOf([NEW]),
  "POST /v1/contacts/validate": () => validateOf([NEW.email]),
};
const routeFor = (name: string): Call => {
  const build = ROUTES[name];
  if (!build) throw new Error(`no route ${name}`);
  return build();
};
const ROUTE_NAMES = Object.keys(ROUTES);

describe("a tenant that can't be used is refused, never ignored", () => {
  it.each(ROUTE_NAMES)("%s, in the query string", async (name) => {
    const before = await stored();
    const call = routeFor(name);
    for (const [query, answer] of queryRefusals({
      deleted: DELETED,
      elsewhere: "tenant-c",
    })) {
      expect(await send({ ...call, query })).toEqual(answer);
    }
    expect(
      await send({ ...call, query: "tenant=tenant-a" }, outsideKey)
    ).toEqual(OUTSIDE_THE_ROLLOUT);
    await expectNothingDone(before);
  });

  it.each(ROUTE_NAMES.filter((name) => !name.startsWith("GET")))(
    "%s, in the body",
    async (name) => {
      const before = await stored();
      const call = routeFor(name);
      const withField = (field: Record<string, unknown>, query?: string) => ({
        ...call,
        query,
        body: { ...call.body, ...field },
      });
      for (const field of BODY_REFUSALS) {
        expect(await send(withField(field))).toEqual(TENANT_IN_BODY);
      }
      const named = { tenant: "tenant-a" };
      expect(await send(withField(named, "tenant=tenant-a"))).toEqual(
        TENANT_IN_BODY
      );
      expect(await send(withField(named), outsideKey)).toEqual(
        OUTSIDE_THE_ROLLOUT
      );
      await expectNothingDone(before);
    }
  );

  it.each(ROUTE_NAMES)(
    "%s doesn't tell a caller without the permission whether a tenant exists",
    async (name) => {
      const before = await stored();
      for (const tenantName of ["tenant-a", "nobody"]) {
        expect(
          await send(
            { ...routeFor(name), query: tenantQuery(tenantName) },
            noAccessKey
          )
        ).toEqual(FORBIDDEN);
      }
      await expectNothingDone(before);
    }
  );
});

describe("a tenant in a row", () => {
  const SPELLINGS = ["tenant", "Tenant", "tenant[]"];
  /** Three rows, and only the one in the middle has the field. */
  const fileWith = (field: Record<string, unknown>) =>
    importOf([
      { email: `row-1@${PREFIX}.example` },
      { email: `row-2@${PREFIX}.example`, ...field },
      { email: `row-3@${PREFIX}.example` },
    ]);

  it.each(SPELLINGS)("%s is refused and nothing is written", async (name) => {
    const before = await stored();
    for (const value of ["tenant-a", null]) {
      const file = fileWith({ [name]: value });
      expect(await send(file)).toEqual(TENANT_IN_ROW);
      // Also with a tenant named, and before that one is looked up.
      for (const query of ["tenant=tenant-a", "tenant=nobody"]) {
        expect(await send({ ...file, query })).toEqual(TENANT_IN_ROW);
      }
    }
    await expectNothingDone(before);
  });

  it("is refused with the body's own answer when the body has one too", async () => {
    const file = fileWith({ tenant: "tenant-a" });
    expect(
      await send({ ...file, body: { ...file.body, tenant: "tenant-a" } })
    ).toEqual(TENANT_IN_BODY);
  });

  it.each(SPELLINGS)("%s is ignored outside the rollout", async (name) => {
    const before = await stored();
    const res = await send(fileWith({ [name]: "tenant-a" }), outsideKey);
    expect(res).toEqual({
      status: 200,
      body: {
        created: 3,
        updated: 0,
        skipped: 0,
        invalid: 0,
        errors: [],
        duplicates: [],
      },
    });
    const added = addedContacts(before, await stored());
    expect(added).toHaveLength(3);
    for (const [, row] of added) {
      expect(row).toMatchObject({
        organizationId: ids.otherOrg,
        tenantId: null,
        properties: {},
      });
    }
  });

  it.each(LISTS)(
    "a property with that name is stored, for $whose",
    async ({ list }) => {
      const before = await stored();
      const res = await sendFor(
        list,
        importOf([{ email: NEW.email, properties: { tenant: "acme" } }])
      );
      expect(res).toMatchObject({ status: 200, body: { created: 1 } });
      const added = addedContacts(before, await stored());
      expect(added.map(([, row]) => row)).toEqual([
        expect.objectContaining({
          tenantId: list.tenantId,
          properties: { tenant: "acme" },
        }),
      ]);
    }
  );

  it("a row that is null is still a 422", async () => {
    expect((await send(importOf([null]))).status).toBe(422);
  });
});

describe("a tenant that is deleted while an import runs", () => {
  it("waits for the delete, then is a 404 and leaves nothing", async () => {
    const before = await stored();
    expect(
      await whileTenantIsDeleted(ids.org, "tenant-a", () =>
        sendFor(A, importOf([NEW], { topicIds: [A.topic] }))
      )
    ).toEqual(DELETED_MEANWHILE);
    await expectNothingDone(before);
  }, 60_000);

  it.each([
    ["the next row is fine", "HIGH"],
    ["no row is left to write", "LOW"],
  ])(
    "is a 404 when it goes after the first 100 rows and %s",
    async (_, verdict) => {
      const emails = Array.from(
        { length: 101 },
        (_, n) => `many-${n}@${PREFIX}.example`
      );
      // SES is asked about a batch before the batch is written.
      ses.before = async (address) => {
        if (address !== emails[100]) return;
        const gone = await db
          .delete(contact)
          .where(eq(contact.tenantId, A.tenantId as string))
          .returning({ id: contact.id });
        // The first batch is stored by now: 100 rows and the two seeded ones.
        expect(gone).toHaveLength(102);
        await softDeleteTenant(ids.org, A.tenantId as string, db);
        ses.verdict = verdict;
      };
      const res = await sendFor(
        A,
        importOf(
          emails.map((email) => ({ email })),
          { sesValidation: { awsAccountId: ids.awsAccount } }
        )
      );
      expect(res).toEqual({
        status: DELETED_MEANWHILE.status,
        body: DELETED_MEANWHILE.body,
      });
      const left = [...(await stored()).values()].filter(
        (row) => row.tenantId === A.tenantId
      );
      expect(left).toEqual([]);
      expect(await audits()).toEqual([]);
      expect(notifyUser).not.toHaveBeenCalled();
    },
    60_000
  );
});

describe("what an import leaves for the organization", () => {
  /** Two rows: one new contact and one update. */
  const run = (list: List) =>
    sendFor(
      list,
      importOf([NEW, { email: SAME.email, firstName: "Changed" }], {
        duplicateStrategy: "update",
      })
    );
  const markers = async () => {
    const { auditRows } = await listChangeMarkerRows({
      organizationId: ids.org,
      startTime: new Date(Date.now() - 60 * 60 * 1000),
      endTime: new Date(Date.now() + 60 * 60 * 1000),
      auditFloor: new Date(0),
    });
    return auditRows.map((row) => [row.action, row.importCount]);
  };

  it("names the tenant in the audit row and the notification, without a link or a chart marker", async () => {
    expect((await run(A)).status).toBe(200);
    expect(await audits()).toEqual([
      expect.objectContaining({
        organizationId: ids.org,
        action: "contact.imported",
        metadata: { count: 1, updated: 1, tenant: "tenant-a" },
      }),
    ]);
    expect(vi.mocked(notifyUser).mock.calls).toEqual([
      [
        {
          userId: ids.user,
          organizationId: ids.org,
          type: "contact.imported",
          title: "Contact import for tenant-a finished: 1 created, 1 updated",
          data: {
            created: 1,
            updated: 1,
            skipped: 0,
            errorCount: 0,
            tenant: "tenant-a",
          },
        },
      ],
    ]);
    expect(await markers()).toEqual([]);
  });

  it("is what it was for the own list", async () => {
    expect((await run(OWN)).status).toBe(200);
    expect(await audits()).toEqual([
      expect.objectContaining({
        organizationId: ids.org,
        action: "contact.imported",
        metadata: { count: 1, updated: 1 },
      }),
    ]);
    expect(vi.mocked(notifyUser).mock.calls).toEqual([
      [
        {
          userId: ids.user,
          organizationId: ids.org,
          type: "contact.imported",
          title: "Contact import finished: 1 created, 1 updated",
          href: `/${PREFIX}-org/contacts`,
          data: { created: 1, updated: 1, skipped: 0, errorCount: 0 },
        },
      ],
    ]);
    expect(await markers()).toEqual([["contact.imported", "1"]]);
  });
});
