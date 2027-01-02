/**
 * POST /v1/contacts/import with `emailStatus` — real DB.
 *
 * The rule above the rest: an import can block somebody and can never make
 * anybody mailable again. The full stored-status by row-status table is in
 * packages/db (import-email-status-db.test.ts); these tests run the rule
 * through the route: new contacts, `update` against `skip`, a row matched by
 * phone, a repeated address, SES validation and topics.
 *
 * Mocked: SES (the client), the AWS credential lookup and the notification
 * sender. Everything else is the real route, service and database.
 */

import { notifyUser } from "@wraps/auth/notify";
import {
  auditLog,
  awsAccount,
  contact,
  contactTopic,
  countBroadcastRecipients,
  db,
  type EmailStatus,
  hashContactValue,
  hashPhone,
  topic,
} from "@wraps/db";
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
import {
  cleanupBaseOrg,
  seedBaseOrg,
} from "../(ee)/__tests__/fixtures/real-db";
import { contactsBulkRoutes } from "../routes/contacts-bulk";
import { contactsToCsv } from "../services/contacts-bulk";
import { createErrorHarness } from "./error-handler-harness";

const sesState = vi.hoisted(() => ({
  calls: [] as string[],
  verdicts: {} as Record<string, string>,
}));

vi.mock("@aws-sdk/client-sesv2", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@aws-sdk/client-sesv2")>();
  class FakeSESv2Client {
    async send(command: { input: { EmailAddress: string } }) {
      const address = command.input.EmailAddress;
      sesState.calls.push(address);
      return {
        MailboxValidation: {
          IsValid: {
            ConfidenceVerdict: sesState.verdicts[address] ?? "HIGH",
          },
        },
      };
    }
  }
  return { ...actual, SESv2Client: FakeSESv2Client };
});

vi.mock("../services/credentials", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../services/credentials")>();
  return {
    ...actual,
    getCredentials: vi.fn(async () => ({
      accessKeyId: "AKIATESTFAKE",
      secretAccessKey: "fake-secret",
      sessionToken: "fake-session",
      expiration: new Date(Date.now() + 60 * 60 * 1000),
      region: "us-east-1",
    })),
  };
});

vi.mock("@wraps/auth/notify", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@wraps/auth/notify")>();
  return { ...actual, notifyUser: vi.fn(async () => undefined) };
});

const PREFIX = `t4a-${crypto.randomUUID().slice(0, 8)}`;
const TOPIC_ID = `${PREFIX}-topic`;
let ids: Awaited<ReturnType<typeof seedBaseOrg>>["ids"];

const STATUSES: EmailStatus[] = [
  "active",
  "unsubscribed",
  "bounced",
  "soft_bounced",
  "complained",
  "suppressed",
];
const BLOCKING: EmailStatus[] = [
  "unsubscribed",
  "bounced",
  "complained",
  "suppressed",
];
const OLD = new Date("2020-01-02T03:04:05.000Z");

const addr = (name: string) => `${name}-${PREFIX}@example.com`;

function app() {
  const { app: harness } = createErrorHarness();
  return harness
    .derive(() => ({
      auth: {
        apiKeyId: null,
        organizationId: ids.org,
        userId: ids.user,
        planId: "pro" as string | null,
      },
    }))
    .use(contactsBulkRoutes);
}

async function importRows(
  contacts: unknown[],
  extra: Record<string, unknown> = {}
) {
  const res = await app().handle(
    new Request("http://localhost/v1/contacts/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contacts, ...extra }),
    })
  );
  return { status: res.status, body: await res.json() };
}

async function byEmail(email: string) {
  const [row] = await db
    .select()
    .from(contact)
    .where(eq(contact.emailHash, hashContactValue(email)));
  return row;
}

async function seedContact(
  email: string,
  status: EmailStatus | null,
  extra: Partial<typeof contact.$inferInsert> = {}
) {
  await db.insert(contact).values({
    id: crypto.randomUUID(),
    organizationId: ids.org,
    email,
    emailHash: hashContactValue(email),
    emailStatus: status,
    emailVerifiedAt: OLD,
    emailLastSoftBouncedAt: OLD,
    emailSoftBounceCount: 2,
    ...extra,
  });
}

const STAMP: Partial<Record<EmailStatus, keyof typeof contact.$inferSelect>> = {
  unsubscribed: "emailUnsubscribedAt",
  bounced: "emailBouncedAt",
  complained: "emailComplainedAt",
  suppressed: "emailSuppressedAt",
};

beforeAll(async () => {
  ids = (await seedBaseOrg(PREFIX)).ids;
  await db
    .insert(topic)
    .values({
      id: TOPIC_ID,
      organizationId: ids.org,
      name: "Status topic",
      slug: `${PREFIX}-topic`,
    })
    .onConflictDoNothing();
});

beforeEach(async () => {
  sesState.calls = [];
  sesState.verdicts = {};
  vi.mocked(notifyUser).mockClear();
  vi.stubEnv("WRAPS_LICENSE_KEY", "");
  await db
    .update(awsAccount)
    .set({ healthDetail: { sesPricingPlan: { current: "PRO" } } } as never)
    .where(eq(awsAccount.id, ids.awsAccount));
  await db.delete(auditLog).where(eq(auditLog.organizationId, ids.org));
  await db.delete(contactTopic).where(eq(contactTopic.topicId, TOPIC_ID));
  await db.delete(contact).where(eq(contact.organizationId, ids.org));
});

afterAll(async () => {
  await db.delete(contactTopic).where(eq(contactTopic.topicId, TOPIC_ID));
  await db.delete(contact).where(eq(contact.organizationId, ids.org));
  await db.delete(topic).where(inArray(topic.id, [TOPIC_ID]));
  await cleanupBaseOrg(PREFIX);
});

describe("a new contact", () => {
  for (const status of STATUSES) {
    it(`takes the row's status: ${status}`, async () => {
      const email = addr(status);
      const { body } = await importRows([{ email, emailStatus: status }]);
      expect(body.created).toBe(1);

      const row = await byEmail(email);
      expect(row?.emailStatus).toBe(status);
      // Only `active` is verified, and only the status's own stamp is set.
      expect(row?.emailVerifiedAt !== null).toBe(status === "active");
      for (const [stampOf, column] of Object.entries(STAMP)) {
        expect(row?.[column] !== null, `${column} for ${status}`).toBe(
          stampOf === status
        );
      }
      // Wraps did not see a soft bounce, so none is counted.
      expect(row?.emailSoftBounceCount).toBe(0);
      expect(row?.emailLastSoftBouncedAt).toBeNull();
    });
  }

  it("is active and verified without a status", async () => {
    await importRows([{ email: addr("none") }]);
    const row = await byEmail(addr("none"));
    expect(row?.emailStatus).toBe("active");
    expect(row?.emailVerifiedAt).not.toBeNull();
  });

  it("reads the status trimmed and in any case", async () => {
    await importRows([{ email: addr("case"), emailStatus: "  UnSubscribed " }]);
    expect((await byEmail(addr("case")))?.emailStatus).toBe("unsubscribed");
  });

  it("takes null and a blank value as no status, without refusing the request", async () => {
    const { status, body } = await importRows([
      { email: addr("null"), emailStatus: null },
      { email: addr("blank"), emailStatus: "   " },
    ]);
    expect(status).toBe(200);
    expect(body.created).toBe(2);
    expect((await byEmail(addr("null")))?.emailStatus).toBe("active");
    expect((await byEmail(addr("blank")))?.emailStatus).toBe("active");
  });

  it("refuses the whole request for a status that is not a string, as for the other fields", async () => {
    for (const emailStatus of [true, 1]) {
      const { status } = await importRows([
        { email: addr("not-a-string"), emailStatus },
        { email: addr("fine") },
      ]);
      expect(status).toBe(422);
    }
    expect(await byEmail(addr("fine"))).toBeUndefined();
    expect(await byEmail(addr("not-a-string"))).toBeUndefined();
  });

  it("makes a wrong value one row error, creates nothing for it and imports the other rows", async () => {
    const { status, body } = await importRows([
      { email: addr("good-1") },
      { email: addr("wrong"), emailStatus: "subscribed" },
      { email: addr("good-2"), emailStatus: "bounced" },
    ]);
    expect(status).toBe(200);
    expect(body.created).toBe(2);
    expect(body.errors).toEqual([
      {
        row: 2,
        error:
          "Invalid email status: subscribed. Use one of active, unsubscribed, bounced, soft_bounced, complained, suppressed.",
      },
    ]);
    expect(await byEmail(addr("wrong"))).toBeUndefined();
  });

  it("ignores a status on a row without an email, and still refuses a wrong one", async () => {
    const { body } = await importRows([
      { phone: "+15550001001", emailStatus: "unsubscribed" },
      { phone: "+15550001002", emailStatus: "nonsense" },
    ]);
    expect(body.created).toBe(1);
    expect(body.errors).toHaveLength(1);
    const rows = await db
      .select()
      .from(contact)
      .where(eq(contact.organizationId, ids.org));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.emailStatus).toBeNull();
  });

  it("imported unsubscribed with a topic, is not in that topic's broadcast audience", async () => {
    await importRows(
      [
        { email: addr("in") },
        { email: addr("out"), emailStatus: "unsubscribed" },
      ],
      { topicIds: [TOPIC_ID] }
    );
    // Both are written as subscribed to the topic, as before; the contact's
    // own status is what stops the mail.
    const subscriptions = await db
      .select()
      .from(contactTopic)
      .where(eq(contactTopic.topicId, TOPIC_ID));
    expect(subscriptions).toHaveLength(2);
    const audience = await countBroadcastRecipients(
      { organizationId: ids.org, tenantId: null },
      "email",
      { audienceType: "topic", topicId: TOPIC_ID }
    );
    expect(audience).toBe(1);
  });
});

describe("an existing contact", () => {
  it("with update, goes from active to the row's blocking status with its timestamp", async () => {
    await seedContact(addr("ada"), "active");
    const { body } = await importRows(
      [{ email: addr("ada"), emailStatus: "unsubscribed" }],
      { duplicateStrategy: "update" }
    );
    expect(body.updated).toBe(1);
    const row = await byEmail(addr("ada"));
    expect(row?.emailStatus).toBe("unsubscribed");
    expect(row?.emailUnsubscribedAt).not.toBeNull();
    // Nothing else about its mail record is touched.
    expect(row?.emailVerifiedAt).toEqual(OLD);
    expect(row?.emailSoftBounceCount).toBe(2);
    expect(row?.emailLastSoftBouncedAt).toEqual(OLD);
  });

  for (const current of BLOCKING) {
    it(`with update, is not brought back from ${current} by active`, async () => {
      await seedContact(addr("stay"), current);
      await importRows([{ email: addr("stay"), emailStatus: "active" }], {
        duplicateStrategy: "update",
      });
      const row = await byEmail(addr("stay"));
      expect(row?.emailStatus).toBe(current);
      expect(row?.emailVerifiedAt).toEqual(OLD);
      expect(row?.emailSoftBounceCount).toBe(2);
    });
  }

  it("with update, soft_bounced changes nothing", async () => {
    await seedContact(addr("soft"), "active");
    await importRows([{ email: addr("soft"), emailStatus: "soft_bounced" }], {
      duplicateStrategy: "update",
    });
    const row = await byEmail(addr("soft"));
    expect(row?.emailStatus).toBe("active");
    expect(row?.emailSoftBounceCount).toBe(2);
  });

  it("with update, a complained contact does not become unsubscribed", async () => {
    await seedContact(addr("complained"), "complained");
    await importRows(
      [{ email: addr("complained"), emailStatus: "unsubscribed" }],
      { duplicateStrategy: "update" }
    );
    expect((await byEmail(addr("complained")))?.emailStatus).toBe("complained");
  });

  it("with update, an opt-out is written over suppressed and a bounce is not", async () => {
    await seedContact(addr("sup-opt"), "suppressed");
    await seedContact(addr("sup-bounce"), "suppressed");
    await importRows(
      [
        { email: addr("sup-opt"), emailStatus: "unsubscribed" },
        { email: addr("sup-bounce"), emailStatus: "bounced" },
      ],
      { duplicateStrategy: "update" }
    );
    expect((await byEmail(addr("sup-opt")))?.emailStatus).toBe("unsubscribed");
    expect((await byEmail(addr("sup-bounce")))?.emailStatus).toBe("suppressed");
  });

  it("with skip, stays unchanged even when the file says unsubscribed", async () => {
    await seedContact(addr("skip"), "active");
    const { body } = await importRows(
      [{ email: addr("skip"), emailStatus: "unsubscribed" }],
      { duplicateStrategy: "skip" }
    );
    expect(body.skipped).toBe(1);
    const row = await byEmail(addr("skip"));
    expect(row?.emailStatus).toBe("active");
    expect(row?.emailUnsubscribedAt).toBeNull();
  });

  it("matched by phone with another address, keeps its status: the row's status is about the other address", async () => {
    await seedContact(addr("phone"), "active", {
      phone: "+15550002001",
      phoneHash: hashPhone("+15550002001"),
    });
    const { body } = await importRows(
      [
        {
          email: addr("other-address"),
          phone: "+15550002001",
          emailStatus: "unsubscribed",
        },
      ],
      { duplicateStrategy: "update" }
    );
    expect(body.updated).toBe(1);
    const row = await byEmail(addr("phone"));
    expect(row?.emailStatus).toBe("active");
    expect(row?.emailUnsubscribedAt).toBeNull();
    expect(await byEmail(addr("other-address"))).toBeUndefined();
  });
});

describe("an address the file lists twice", () => {
  const filler = (count: number, label: string) =>
    Array.from({ length: count }, (_, i) => ({
      email: addr(`${label}-${i}`),
    }));

  it("is unsubscribed when a row 150 rows later says so, and keeps the first row's other fields", async () => {
    const rows = [
      { email: addr("dup"), emailStatus: "active", firstName: "First" },
      ...filler(149, "fill"),
      { email: addr("DUP"), emailStatus: "unsubscribed", firstName: "Later" },
    ];
    const { body } = await importRows(rows);
    expect(body.created).toBe(150);
    expect(body.skipped).toBe(1);
    expect(body.duplicates).toEqual([
      { row: 151, firstRow: 1, field: "email", value: addr("dup") },
    ]);
    const row = await byEmail(addr("dup"));
    expect(row?.emailStatus).toBe("unsubscribed");
    expect(row?.firstName).toBe("First");
  });

  it("is unsubscribed when the blocking row comes first and a later one says active", async () => {
    const { body } = await importRows([
      { email: addr("dup2"), emailStatus: "unsubscribed" },
      ...filler(149, "fill"),
      { email: addr("dup2"), emailStatus: "active" },
    ]);
    expect(body.skipped).toBe(1);
    expect((await byEmail(addr("dup2")))?.emailStatus).toBe("unsubscribed");
  });

  it("is bounced when the first row has no status and a later one says bounced", async () => {
    await importRows([
      { email: addr("dup3") },
      ...filler(120, "fill"),
      { email: addr("dup3"), emailStatus: "bounced" },
    ]);
    expect((await byEmail(addr("dup3")))?.emailStatus).toBe("bounced");
  });

  it("takes the first blocking status when several rows block", async () => {
    await importRows([
      { email: addr("dup4") },
      { email: addr("dup4"), emailStatus: "complained" },
      { email: addr("dup4"), emailStatus: "bounced" },
    ]);
    expect((await byEmail(addr("dup4")))?.emailStatus).toBe("complained");
  });

  it("keeps an existing contact unsubscribed when the first row blocks and a row 120 rows later says active, with update", async () => {
    await seedContact(addr("dup7"), "active");
    await importRows(
      [
        { email: addr("dup7"), emailStatus: "unsubscribed" },
        ...filler(120, "fill"),
        { email: addr("dup7"), emailStatus: "active" },
      ],
      { duplicateStrategy: "update" }
    );
    expect((await byEmail(addr("dup7")))?.emailStatus).toBe("unsubscribed");
  });

  it("takes an existing contact to bounced when the first row has no status and a row 120 rows later says bounced, with update", async () => {
    await seedContact(addr("dup8"), "active");
    await importRows(
      [
        { email: addr("dup8") },
        ...filler(120, "fill"),
        { email: addr("dup8"), emailStatus: "bounced" },
      ],
      { duplicateStrategy: "update" }
    );
    expect((await byEmail(addr("dup8")))?.emailStatus).toBe("bounced");
  });

  it("reports a wrong value in a later row, and an existing contact with update takes the later block", async () => {
    await seedContact(addr("dup5"), "active");
    await seedContact(addr("dup6"), "active");
    const { body } = await importRows(
      [
        { email: addr("dup5"), emailStatus: "active" },
        { email: addr("dup6"), emailStatus: "active" },
        ...filler(120, "fill"),
        { email: addr("dup5"), emailStatus: "unsubscribed" },
        { email: addr("dup6"), emailStatus: "nonsense" },
      ],
      { duplicateStrategy: "update" }
    );
    expect(body.updated).toBe(2);
    expect(body.errors).toEqual([
      {
        row: 124,
        error:
          "Invalid email status: nonsense. Use one of active, unsubscribed, bounced, soft_bounced, complained, suppressed.",
      },
    ]);
    expect((await byEmail(addr("dup5")))?.emailStatus).toBe("unsubscribed");
    expect((await byEmail(addr("dup6")))?.emailStatus).toBe("active");
  });
});

describe("with SES validation", () => {
  it("records a bounced or unsubscribed row without sending it to SES, and still drops an active one", async () => {
    await seedContact(addr("existing"), "active");
    for (const name of ["new-bounced", "existing", "plain"]) {
      sesState.verdicts[addr(name)] = "LOW";
    }
    const { body } = await importRows(
      [
        { email: addr("new-bounced"), emailStatus: "bounced" },
        { email: addr("existing"), emailStatus: "unsubscribed" },
        { email: addr("plain"), emailStatus: "active" },
      ],
      {
        duplicateStrategy: "update",
        sesValidation: { awsAccountId: ids.awsAccount },
      }
    );
    expect(body.created).toBe(1);
    expect(body.updated).toBe(1);
    expect(body.errors).toEqual([{ row: 3, error: "Failed SES validation" }]);
    expect((await byEmail(addr("new-bounced")))?.emailStatus).toBe("bounced");
    expect((await byEmail(addr("existing")))?.emailStatus).toBe("unsubscribed");
    expect(await byEmail(addr("plain"))).toBeUndefined();
    // Neither blocked address was sent to SES, which bills per address.
    expect(sesState.calls).toEqual([addr("plain")]);
  });
});

describe("the export", () => {
  it("writes the Email Status column the import now reads", () => {
    const [header] = contactsToCsv([]).split("\n");
    expect(header?.split(",")).toContain("Email Status");
  });
});
