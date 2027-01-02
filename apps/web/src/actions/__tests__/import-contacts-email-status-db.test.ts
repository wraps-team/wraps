/**
 * Import Contacts — the email status a file carries (real DB)
 *
 * An import can block somebody and can never make anybody mailable again.
 * The same cases as the API's (apps/api contacts-bulk-email-status-db.test.ts),
 * run through the dashboard's importer, plus the round trip that started it:
 * our own CSV export, imported into another organization, must not turn the
 * people who unsubscribed into mailable contacts.
 */

import {
  awsAccount,
  contact,
  contactTopic,
  countBroadcastRecipients,
  db,
  type EmailStatus,
  hashContactValue,
  hashPhone,
  member,
  organization,
  subscription,
  topic,
  user,
} from "@wraps/db";
import { and, eq } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { ContactWithMeta } from "@/lib/contacts";
import { autoMapColumns } from "@/lib/csv-column-mapping";
import { contactCSVColumns } from "@/lib/csv-columns";
import { toCSV } from "@/lib/csv-export";
import { parseCSV } from "@/lib/csv-parse";
import { splitRepeats } from "@/lib/import-dedupe";
import { type ImportContactInput, importContacts } from "../import-contacts";

// Every id, email, slug and the user are namespaced per run, so a run that
// dies before afterAll, or two runs at once, cannot collide.
const PREFIX = `import-status-${crypto.randomUUID().slice(0, 8)}`;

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
          IsValid: { ConfidenceVerdict: sesState.verdicts[address] ?? "HIGH" },
        },
      };
    }
  }
  return { ...actual, SESv2Client: FakeSESv2Client };
});

vi.mock("@/lib/aws/credential-cache", () => ({
  getOrAssumeRole: vi.fn(async () => ({
    accessKeyId: "AKIATESTFAKE",
    secretAccessKey: "fake-secret",
    sessionToken: "fake-session",
  })),
}));

vi.mock("next/headers", () => ({ headers: () => new Headers() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/activation-tracking", () => ({
  trackContactsImported: vi.fn(),
}));

const testUser = {
  id: `${PREFIX}-user`,
  email: `${PREFIX}@example.com`,
  name: "Import Status User",
  emailVerified: true,
  createdAt: new Date(),
  updatedAt: new Date(),
  image: null,
  twoFactorEnabled: false,
  stripeCustomerId: null,
};

const orgOf = (key: string) => ({
  id: `${PREFIX}-org-${key}`,
  name: `Import Status Org ${key}`,
  slug: `${PREFIX}-org-${key}`,
  createdAt: new Date(),
  logo: null,
  metadata: null,
});
const orgA = orgOf("a");
const orgB = orgOf("b");
const TOPIC_ID = `${PREFIX}-topic`;
const AWS_ID = `${PREFIX}-aws`;

vi.mock("@wraps/auth", () => ({
  auth: {
    api: {
      getSession: vi.fn(async () => ({
        user: {
          id: `${PREFIX}-user`,
          email: `${PREFIX}@example.com`,
          name: "Import Status User",
        },
      })),
    },
  },
}));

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

const STAMP: Partial<Record<EmailStatus, keyof typeof contact.$inferSelect>> = {
  unsubscribed: "emailUnsubscribedAt",
  bounced: "emailBouncedAt",
  complained: "emailComplainedAt",
  suppressed: "emailSuppressedAt",
};

async function byEmail(email: string, organizationId = orgA.id) {
  const [row] = await db
    .select()
    .from(contact)
    .where(
      and(
        eq(contact.organizationId, organizationId),
        eq(contact.emailHash, hashContactValue(email))
      )
    );
  return row;
}

async function seedContact(
  email: string,
  status: EmailStatus | null,
  extra: Partial<typeof contact.$inferInsert> = {}
) {
  await db.insert(contact).values({
    id: crypto.randomUUID(),
    organizationId: orgA.id,
    email,
    emailHash: hashContactValue(email),
    emailStatus: status,
    emailVerifiedAt: OLD,
    emailLastSoftBouncedAt: OLD,
    emailSoftBounceCount: 2,
    ...extra,
  });
}

function run(
  contacts: ImportContactInput[],
  extra: {
    duplicateStrategy?: "skip" | "update";
    topicIds?: string[];
    sesValidation?: { awsAccountId: string };
  } = {}
) {
  return importContacts(orgA.id, {
    contacts,
    duplicateStrategy: extra.duplicateStrategy ?? "skip",
    topicIds: extra.topicIds,
    sesValidation: extra.sesValidation,
  });
}

/** What the dialog does: the whole file is folded for repeats, then sent. */
function runFile(
  contacts: ImportContactInput[],
  duplicateStrategy: "skip" | "update" = "skip"
) {
  const { kept } = splitRepeats(contacts);
  return run(
    kept.map((k) => k.contact),
    { duplicateStrategy }
  );
}

beforeAll(async () => {
  await db
    .insert(user)
    .values(testUser)
    .onConflictDoUpdate({ target: user.id, set: { updatedAt: new Date() } });
  for (const org of [orgA, orgB]) {
    await db
      .insert(organization)
      .values(org)
      .onConflictDoUpdate({ target: organization.id, set: { name: org.name } });
    await db
      .insert(member)
      .values({
        id: `${org.id}-member`,
        organizationId: org.id,
        userId: testUser.id,
        role: "owner" as const,
        createdAt: new Date(),
      })
      .onConflictDoUpdate({
        target: member.id,
        set: { role: "owner" as const },
      });
    await db.delete(subscription).where(eq(subscription.referenceId, org.id));
    await db.insert(subscription).values({
      id: `${org.id}-sub`,
      plan: "scale",
      referenceId: org.id,
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
  await db
    .insert(topic)
    .values({
      id: TOPIC_ID,
      organizationId: orgA.id,
      name: "Status topic",
      slug: `${PREFIX}-topic`,
    })
    .onConflictDoNothing();
  await db
    .insert(awsAccount)
    .values({
      id: AWS_ID,
      organizationId: orgA.id,
      name: "Status AWS",
      accountId: "123456789012",
      region: "us-east-1",
      roleArn: "arn:aws:iam::123456789012:role/wraps",
      externalId: `${PREFIX}-ext`,
      webhookSecret: "secret",
      isVerified: true,
      healthDetail: { sesPricingPlan: { current: "PRO" } },
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as typeof awsAccount.$inferInsert)
    .onConflictDoNothing();
});

beforeEach(async () => {
  sesState.calls = [];
  sesState.verdicts = {};
  await db.delete(contactTopic).where(eq(contactTopic.topicId, TOPIC_ID));
  for (const org of [orgA, orgB]) {
    await db.delete(contact).where(eq(contact.organizationId, org.id));
  }
});

afterAll(async () => {
  await db.delete(contactTopic).where(eq(contactTopic.topicId, TOPIC_ID));
  for (const org of [orgA, orgB]) {
    await db.delete(contact).where(eq(contact.organizationId, org.id));
  }
  await db.delete(awsAccount).where(eq(awsAccount.id, AWS_ID));
  await db.delete(topic).where(eq(topic.id, TOPIC_ID));
  for (const org of [orgA, orgB]) {
    await db.delete(subscription).where(eq(subscription.referenceId, org.id));
    await db.delete(member).where(eq(member.id, `${org.id}-member`));
    await db.delete(organization).where(eq(organization.id, org.id));
  }
  await db.delete(user).where(eq(user.id, testUser.id));
});

describe("importContacts — a new contact's email status", () => {
  for (const status of STATUSES) {
    it(`takes the row's status: ${status}`, async () => {
      const email = addr(status);
      const result = await run([{ email, emailStatus: status }]);
      expect(result.success && result.created).toBe(1);

      const row = await byEmail(email);
      expect(row?.emailStatus).toBe(status);
      expect(row?.emailVerifiedAt !== null).toBe(status === "active");
      for (const [stampOf, column] of Object.entries(STAMP)) {
        expect(row?.[column] !== null, `${column} for ${status}`).toBe(
          stampOf === status
        );
      }
      expect(row?.emailSoftBounceCount).toBe(0);
      expect(row?.emailLastSoftBouncedAt).toBeNull();
    });
  }

  it("is active and verified without a status", async () => {
    await run([{ email: addr("none") }]);
    const row = await byEmail(addr("none"));
    expect(row?.emailStatus).toBe("active");
    expect(row?.emailVerifiedAt).not.toBeNull();
  });

  it("reads the status trimmed and in any case", async () => {
    await run([{ email: addr("case"), emailStatus: "  UnSubscribed " }]);
    expect((await byEmail(addr("case")))?.emailStatus).toBe("unsubscribed");
  });

  it("makes a wrong value one row error, creates nothing for it and imports the other rows", async () => {
    const result = await run([
      { email: addr("good-1") },
      { email: addr("wrong"), emailStatus: "subscribed" },
      { email: addr("good-2"), emailStatus: "bounced" },
    ]);
    expect(result.success && result.created).toBe(2);
    expect(result.success && result.errors).toEqual([
      {
        row: 2,
        error:
          "Invalid email status: subscribed. Use one of active, unsubscribed, bounced, soft_bounced, complained, suppressed.",
      },
    ]);
    expect(await byEmail(addr("wrong"))).toBeUndefined();
  });

  it("ignores a status on a row without an email, and still refuses a wrong one", async () => {
    const result = await run([
      { phone: "+15550101001", emailStatus: "unsubscribed" },
      { phone: "+15550101002", emailStatus: "nonsense" },
    ]);
    expect(result.success && result.created).toBe(1);
    expect(result.success && result.errors).toHaveLength(1);
    const rows = await db
      .select()
      .from(contact)
      .where(eq(contact.organizationId, orgA.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.emailStatus).toBeNull();
  });

  it("imported unsubscribed with a topic, is not in that topic's broadcast audience", async () => {
    await run(
      [
        { email: addr("in") },
        { email: addr("out"), emailStatus: "unsubscribed" },
      ],
      { topicIds: [TOPIC_ID] }
    );
    const audience = await countBroadcastRecipients(
      { organizationId: orgA.id, tenantId: null },
      "email",
      { audienceType: "topic", topicId: TOPIC_ID }
    );
    expect(audience).toBe(1);
  });
});

describe("importContacts — an existing contact's email status", () => {
  it("with update, goes from active to the row's blocking status with its timestamp", async () => {
    await seedContact(addr("ada"), "active");
    const result = await run(
      [{ email: addr("ada"), emailStatus: "unsubscribed" }],
      { duplicateStrategy: "update" }
    );
    expect(result.success && result.updated).toBe(1);
    const row = await byEmail(addr("ada"));
    expect(row?.emailStatus).toBe("unsubscribed");
    expect(row?.emailUnsubscribedAt).not.toBeNull();
    expect(row?.emailVerifiedAt).toEqual(OLD);
    expect(row?.emailSoftBounceCount).toBe(2);
    expect(row?.emailLastSoftBouncedAt).toEqual(OLD);
  });

  for (const current of BLOCKING) {
    it(`with update, is not brought back from ${current} by active`, async () => {
      await seedContact(addr("stay"), current);
      await run([{ email: addr("stay"), emailStatus: "active" }], {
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
    await run([{ email: addr("soft"), emailStatus: "soft_bounced" }], {
      duplicateStrategy: "update",
    });
    const row = await byEmail(addr("soft"));
    expect(row?.emailStatus).toBe("active");
    expect(row?.emailSoftBounceCount).toBe(2);
  });

  it("with update, an opt-out is written over suppressed and a bounce is not", async () => {
    await seedContact(addr("sup-opt"), "suppressed");
    await seedContact(addr("sup-bounce"), "suppressed");
    await run(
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
    const result = await run(
      [{ email: addr("skip"), emailStatus: "unsubscribed" }],
      { duplicateStrategy: "skip" }
    );
    expect(result.success && result.skipped).toBe(1);
    const row = await byEmail(addr("skip"));
    expect(row?.emailStatus).toBe("active");
    expect(row?.emailUnsubscribedAt).toBeNull();
  });

  it("matched by phone with another address, keeps its status", async () => {
    await seedContact(addr("phone"), "active", {
      phone: "+15550102001",
      phoneHash: hashPhone("+15550102001"),
    });
    const result = await run(
      [
        {
          email: addr("other-address"),
          phone: "+15550102001",
          emailStatus: "unsubscribed",
        },
      ],
      { duplicateStrategy: "update" }
    );
    expect(result.success && result.updated).toBe(1);
    const row = await byEmail(addr("phone"));
    expect(row?.emailStatus).toBe("active");
    expect(row?.emailUnsubscribedAt).toBeNull();
    expect(await byEmail(addr("other-address"))).toBeUndefined();
  });
});

describe("importContacts — an address the file lists twice, as the dialog sends it", () => {
  const filler = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ email: addr(`fill-${i}`) }));

  it("is unsubscribed when a row 150 rows later says so", async () => {
    const result = await runFile([
      { email: addr("dup"), emailStatus: "active", firstName: "First" },
      ...filler(149),
      { email: addr("DUP"), emailStatus: "unsubscribed", firstName: "Later" },
    ]);
    expect(result.success && result.created).toBe(150);
    const row = await byEmail(addr("dup"));
    expect(row?.emailStatus).toBe("unsubscribed");
    expect(row?.firstName).toBe("First");
  });

  it("is bounced when the first row has no status and a later one says bounced", async () => {
    await runFile([
      { email: addr("dup3") },
      ...filler(120),
      { email: addr("dup3"), emailStatus: "bounced" },
    ]);
    expect((await byEmail(addr("dup3")))?.emailStatus).toBe("bounced");
  });

  it("takes an existing contact to unsubscribed with update", async () => {
    await seedContact(addr("dup5"), "active");
    await runFile(
      [
        { email: addr("dup5"), emailStatus: "active" },
        ...filler(120),
        { email: addr("dup5"), emailStatus: "unsubscribed" },
      ],
      "update"
    );
    expect((await byEmail(addr("dup5")))?.emailStatus).toBe("unsubscribed");
  });

  it("reports a status that can't be read in a repeated address's later row, and imports the first row", async () => {
    const result = await runFile([
      { email: addr("dup7"), emailStatus: "active" },
      { email: addr("dup7"), emailStatus: "opted out" },
    ]);
    expect(result.success && result.errors).toEqual([
      {
        row: 2,
        error:
          "Invalid email status: opted out. Use one of active, unsubscribed, bounced, soft_bounced, complained, suppressed.",
      },
    ]);
    expect((await byEmail(addr("dup7")))?.emailStatus).toBe("active");
  });

  it("reports a status that can't be read in the first row, and imports the later row that blocks", async () => {
    const result = await runFile([
      { email: addr("dup8"), emailStatus: "subscribed" },
      { email: addr("dup8"), emailStatus: "unsubscribed" },
    ]);
    expect(result.success && result.errors).toEqual([
      {
        row: 1,
        error:
          "Invalid email status: subscribed. Use one of active, unsubscribed, bounced, soft_bounced, complained, suppressed.",
      },
    ]);
    expect((await byEmail(addr("dup8")))?.emailStatus).toBe("unsubscribed");
  });

  it("holds when the repeat reaches the action itself, in one chunk", async () => {
    await run([
      { email: addr("dup6"), emailStatus: "active" },
      { email: addr("dup6"), emailStatus: "unsubscribed" },
    ]);
    expect((await byEmail(addr("dup6")))?.emailStatus).toBe("unsubscribed");
  });
});

describe("importContacts — with SES validation", () => {
  it("records a bounced or unsubscribed row without sending it to SES, and still drops an active one", async () => {
    await seedContact(addr("existing"), "active");
    for (const name of ["new-bounced", "existing", "plain"]) {
      sesState.verdicts[addr(name)] = "LOW";
    }
    const result = await run(
      [
        { email: addr("new-bounced"), emailStatus: "bounced" },
        { email: addr("existing"), emailStatus: "unsubscribed" },
        { email: addr("plain"), emailStatus: "active" },
      ],
      {
        duplicateStrategy: "update",
        sesValidation: { awsAccountId: AWS_ID },
      }
    );
    expect(result.success && result.created).toBe(1);
    expect(result.success && result.updated).toBe(1);
    expect(result.success && result.errors).toEqual([
      { row: 3, error: "Failed SES validation" },
    ]);
    expect((await byEmail(addr("new-bounced")))?.emailStatus).toBe("bounced");
    expect((await byEmail(addr("existing")))?.emailStatus).toBe("unsubscribed");
    expect(await byEmail(addr("plain"))).toBeUndefined();
    expect(sesState.calls).toEqual([addr("plain")]);
  });
});

describe("our own export, imported into another organization", () => {
  it("keeps an unsubscribed contact unsubscribed and makes no Email Status property", async () => {
    const exported = [
      {
        email: addr("gone"),
        emailStatus: "unsubscribed",
        firstName: "Gone",
        emailsSent: 3,
      },
      { email: addr("kept"), emailStatus: "active", firstName: "Kept" },
    ] as unknown as ContactWithMeta[];
    const csv = toCSV(exported, contactCSVColumns);

    const parsed = parseCSV(csv);
    const mapping = autoMapColumns(parsed.headers);
    expect(mapping["Email Status"]).toBe("emailStatus");

    // What the dialog does with each parsed row.
    const contacts: ImportContactInput[] = parsed.rows.map((row) => {
      const input: Record<string, unknown> = {};
      const properties: Record<string, string> = {};
      for (const [header, field] of Object.entries(mapping)) {
        const value = row[header];
        if (!value || field === "skip") {
          continue;
        }
        if (field === "property") {
          properties[header] = value;
        } else {
          input[field] = value;
        }
      }
      if (Object.keys(properties).length > 0) {
        input.properties = properties;
      }
      return input as ImportContactInput;
    });

    const result = await importContacts(orgB.id, {
      contacts: splitRepeats(contacts).kept.map((k) => k.contact),
      duplicateStrategy: "skip",
    });
    expect(result.success && result.created).toBe(2);

    const gone = await byEmail(addr("gone"), orgB.id);
    expect(gone?.emailStatus).toBe("unsubscribed");
    expect(gone?.properties).not.toHaveProperty("Email Status");
    expect(gone?.properties).toHaveProperty("Emails Sent", "3");
    expect((await byEmail(addr("kept"), orgB.id))?.emailStatus).toBe("active");
  });
});
