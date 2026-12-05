/**
 * Batch Sender — required template variables (real DB, plan 099b)
 *
 * When a broadcast sends through a published, current SES template whose
 * HTML needs a variable a recipient has no value for, that recipient is
 * recorded `skipped` (with the missing names in `error`) and left out of the
 * SES call, instead of being sent "Hi ," with empty padding.
 *
 * Boundary mocks only: the SES SDK client, getCredentials (STS), the SQS
 * client, activation tracking (PostHog) and the inbox notifier. Rows are
 * seeded, the worker runs, rows are read back.
 *
 * TEST_PREFIX: bs-required-vars-db (unique across all *-db.test.ts files)
 */

import {
  and,
  batchSend,
  contact,
  db,
  eq,
  messageSend,
  template,
} from "@wraps/db";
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
  type BaseOrgFixture,
  cleanupBaseOrg,
  clearWorkflowState,
  seedBaseOrg,
} from "../(ee)/__tests__/fixtures/real-db";

const TEST_PREFIX = "bs-required-vars-db";
const BATCH_ID = `${TEST_PREFIX}-batch`;
const TEMPLATE_ID = `${TEST_PREFIX}-template`;
const MISSING_FIRST_NAME = "Missing required template variables: firstName";

type BulkCall = { to: string; data: Record<string, string> }[];

const sesState = vi.hoisted(() => ({
  bulkSendCalls: [] as { to: string; data: Record<string, string> }[][],
  mode: "accept" as "accept" | "reject" | "throttle-once",
}));

vi.mock("@aws-sdk/client-sesv2", () => {
  class GetAccountCommand {
    readonly __type = "GetAccount";
    constructor(public input: unknown) {}
  }
  class SendBulkEmailCommand {
    readonly __type = "SendBulkEmail";
    // biome-ignore lint/suspicious/noExplicitAny: test double
    constructor(public input: any) {}
  }
  class SESv2Client {
    // biome-ignore lint/suspicious/noExplicitAny: test double
    async send(command: any) {
      if (command?.__type === "GetAccount") {
        return { SendQuota: { MaxSendRate: 14 } };
      }
      if (command?.__type === "SendBulkEmail") {
        const entries = command.input?.BulkEmailEntries ?? [];
        sesState.bulkSendCalls.push(
          // biome-ignore lint/suspicious/noExplicitAny: test double
          entries.map((e: any) => ({
            to: e.Destination?.ToAddresses?.[0] ?? "",
            data: JSON.parse(
              e.ReplacementEmailContent?.ReplacementTemplate
                ?.ReplacementTemplateData ?? "{}"
            ),
          }))
        );
        if (sesState.mode === "throttle-once") {
          sesState.mode = "accept";
          const error = new Error("Rate exceeded");
          error.name = "TooManyRequestsException";
          throw error;
        }
        if (sesState.mode === "reject") {
          const error = new Error("Template rendering failed upstream");
          error.name = "BadRequestException";
          throw error;
        }
        return {
          // biome-ignore lint/suspicious/noExplicitAny: test double
          BulkEmailEntryResults: entries.map((e: any) => ({
            Status: "SUCCESS",
            MessageId: `ses-${e.Destination?.ToAddresses?.[0]}`,
          })),
        };
      }
      return {};
    }
  }
  return { SESv2Client, GetAccountCommand, SendBulkEmailCommand };
});

vi.mock("@aws-sdk/client-sqs", () => {
  class SendMessageCommand {
    constructor(public input: unknown) {}
  }
  class SQSClient {
    async send() {
      return {};
    }
  }
  return { SQSClient, SendMessageCommand };
});

vi.mock("../services/credentials", () => ({
  getCredentials: vi.fn(async () => ({
    accessKeyId: "AKIA-test",
    secretAccessKey: "secret",
    sessionToken: "token",
    expiration: new Date(Date.now() + 3_600_000),
    region: "us-east-1",
  })),
}));

vi.mock("../lib/activation-tracking", () => ({
  trackFirstEmailSent: vi.fn(async () => {}),
}));

// The inbox notifier is a side-effect boundary; record what it was asked.
const notifyOrgMock = vi.hoisted(() =>
  vi.fn(async (_params: Record<string, unknown>) => [])
);
vi.mock("@wraps/auth/notify", () => ({ notifyOrg: notifyOrgMock }));

let fixture: BaseOrgFixture;
// biome-ignore lint/suspicious/noExplicitAny: SQSHandler loaded via dynamic import
let handler: any;

function contactId(n: number): string {
  return `${TEST_PREFIX}-c${n}`;
}
function emailOf(n: number): string {
  return `${contactId(n)}@example.com`;
}

/** Replace the org's contacts. `withFirstName` lists who has one. */
async function seedContacts(count: number, withFirstName: number[]) {
  const orgId = fixture.ids.org;
  await db.delete(contact).where(eq(contact.organizationId, orgId));
  const now = new Date();
  await db.insert(contact).values(
    Array.from({ length: count }, (_, i) => {
      const n = i + 1;
      return {
        id: contactId(n),
        organizationId: orgId,
        email: emailOf(n),
        emailHash: `${TEST_PREFIX}-hash-${n}`,
        firstName: withFirstName.includes(n) ? `Name${n}` : null,
        emailStatus: "active",
        status: "active",
        createdAt: now,
        updatedAt: now,
      };
    }) as (typeof contact.$inferInsert)[]
  );
}

async function resetBatch(total: number): Promise<void> {
  await db
    .update(batchSend)
    .set({
      status: "processing",
      totalRecipients: total,
      processedRecipients: 0,
      sent: 0,
      failed: 0,
      startedAt: null,
      completedAt: null,
      lastChunkIndex: null,
      lastCursor: null,
      errorMessage: null,
      errorDetails: null,
      // Each test seeds fresh contacts; a kept snapshot would exclude them.
      audienceSnapshotAt: null,
    })
    .where(eq(batchSend.id, BATCH_ID));
}

async function setPublishedBundleHash(hash: string | null): Promise<void> {
  await db
    .update(template)
    .set({ publishedBundleHash: hash })
    .where(eq(template.id, TEMPLATE_ID));
}

async function runWorker(): Promise<void> {
  const job = {
    batchId: BATCH_ID,
    organizationId: fixture.ids.org,
    awsAccountId: fixture.ids.awsAccount,
    channel: "email",
    chunkIndex: 0,
  };
  await handler(
    {
      Records: [
        {
          body: JSON.stringify(job),
          attributes: { ApproximateReceiveCount: "1" },
        },
      ],
    },
    { getRemainingTimeInMillis: () => 300_000 },
    () => {
      // noop callback
    }
  );
}

async function rowsByContact() {
  const rows = await db
    .select({
      contactId: messageSend.contactId,
      status: messageSend.status,
      error: messageSend.error,
      messageId: messageSend.messageId,
      sentAt: messageSend.sentAt,
    })
    .from(messageSend)
    .where(
      and(
        eq(messageSend.organizationId, fixture.ids.org),
        eq(messageSend.batchSendId, BATCH_ID)
      )
    );
  return new Map(rows.map((r) => [r.contactId, r]));
}

async function loadBatch() {
  const [row] = await db
    .select({
      status: batchSend.status,
      sent: batchSend.sent,
      failed: batchSend.failed,
      processedRecipients: batchSend.processedRecipients,
      errorMessage: batchSend.errorMessage,
    })
    .from(batchSend)
    .where(eq(batchSend.id, BATCH_ID));
  return row;
}

/**
 * Make every skip UPDATE fail, on every attempt, so the worker's bookkeeping
 * retries run out. Other UPDATEs go through.
 */
function failEverySkipUpdate() {
  const realUpdate = db.update.bind(db);
  let attempts = 0;
  const spy = vi.spyOn(db, "update").mockImplementation(((table: unknown) => {
    // biome-ignore lint/suspicious/noExplicitAny: drizzle builder
    const builder: any = realUpdate(table as any);
    const realSet = builder.set.bind(builder);
    // biome-ignore lint/suspicious/noExplicitAny: drizzle builder
    builder.set = (values: any) => {
      if (values?.status === "skipped") {
        attempts++;
        return {
          where: () =>
            Promise.reject(new Error("Failed query: update message_send ...")),
        };
      }
      return realSet(values);
    };
    return builder;
    // biome-ignore lint/suspicious/noExplicitAny: spy signature
  }) as any);
  return { spy, attempts: () => attempts };
}

function recipientsOf(calls: BulkCall[]): string[] {
  return calls.flat().map((e) => e.to);
}

beforeAll(async () => {
  process.env.BATCH_QUEUE_URL = "https://sqs.test.local/queue";
  process.env.API_BASE_URL = "https://api.test.local";

  fixture = await seedBaseOrg(TEST_PREFIX);
  const orgId = fixture.ids.org;
  const now = new Date();

  // A published, current engine template: the schema says firstName is
  // required, the HTML renders it bare, and SES holds this source.
  await db
    .insert(template)
    .values({
      id: TEMPLATE_ID,
      organizationId: orgId,
      name: "Required Vars Template",
      content: {},
      channel: "email",
      emailType: "marketing",
      compiledHtml:
        '<p>Hi {{firstName}}</p><a href="{{unsubscribeUrl}}">Unsubscribe</a>',
      sesTemplateName: `${TEST_PREFIX}-ses-template`,
      bundleHash: "bundle-1",
      publishedBundleHash: "bundle-1",
      variableSchema: [
        {
          name: "firstName",
          sesName: "firstName",
          type: "string",
          required: true,
        },
        {
          name: "unsubscribeUrl",
          sesName: "unsubscribeUrl",
          type: "string",
          required: false,
        },
      ],
      status: "PUBLISHED",
      createdAt: now,
      updatedAt: now,
    } as typeof template.$inferInsert)
    .onConflictDoNothing();

  await db
    .insert(batchSend)
    .values({
      id: BATCH_ID,
      organizationId: orgId,
      awsAccountId: fixture.ids.awsAccount,
      channel: "email",
      status: "processing",
      name: "Required vars",
      subject: "Hello",
      from: `${TEST_PREFIX}-sender@example.com`,
      fromName: "Required Vars Test",
      emailTemplateId: TEMPLATE_ID,
      audienceType: "all",
      totalRecipients: 5,
    } as typeof batchSend.$inferInsert)
    .onConflictDoNothing();

  const mod = await import("../workers/batch-sender");
  handler = mod.handler;
});

beforeEach(async () => {
  await clearWorkflowState(fixture.ids.org);
  await setPublishedBundleHash("bundle-1");
  sesState.bulkSendCalls = [];
  sesState.mode = "accept";
  notifyOrgMock.mockClear();
});

afterAll(async () => {
  await db.delete(batchSend).where(eq(batchSend.id, BATCH_ID));
  await db.delete(template).where(eq(template.id, TEMPLATE_ID));
  await cleanupBaseOrg(TEST_PREFIX);
});

describe("Batch sender skips recipients missing a required variable (real DB)", () => {
  it("sends the others and records the two without a firstName as skipped", async () => {
    await seedContacts(5, [1, 3, 5]);
    await resetBatch(5);

    await runWorker();

    // One SES call, holding only the three sendable recipients.
    expect(sesState.bulkSendCalls).toHaveLength(1);
    expect(recipientsOf(sesState.bulkSendCalls)).toEqual([
      emailOf(1),
      emailOf(3),
      emailOf(5),
    ]);

    const rows = await rowsByContact();
    // Each SES result landed on its own contact.
    for (const n of [1, 3, 5]) {
      expect(rows.get(contactId(n))).toMatchObject({
        status: "sent",
        messageId: `ses-${emailOf(n)}`,
      });
    }
    for (const n of [2, 4]) {
      expect(rows.get(contactId(n))).toMatchObject({
        status: "skipped",
        error: MISSING_FIRST_NAME,
        messageId: null,
        sentAt: null,
      });
    }

    const batch = await loadBatch();
    expect(batch).toMatchObject({
      status: "completed",
      sent: 3,
      failed: 0,
      processedRecipients: 5,
    });

    expect(notifyOrgMock).toHaveBeenCalledTimes(1);
    expect(notifyOrgMock.mock.calls[0][0]).toMatchObject({
      type: "broadcast.finished",
      title: 'Broadcast "Required vars" finished with 2 skipped recipients',
      body: "3 of 5 recipients received the email. 2 were skipped because the template needs a value they don't have.",
      data: { failed: 0, skipped: 2 },
    });
  });

  it("words the notification in the singular for one skipped recipient", async () => {
    await seedContacts(2, [1]);
    await resetBatch(2);

    await runWorker();

    expect(notifyOrgMock.mock.calls[0][0]).toMatchObject({
      type: "broadcast.finished",
      title: 'Broadcast "Required vars" finished with 1 skipped recipient',
      body: "1 of 2 recipients received the email. 1 was skipped because the template needs a value they don't have.",
    });
  });

  it("makes no SES call and doesn't trip the breaker when every recipient is skipped", async () => {
    await seedContacts(3, []);
    await resetBatch(3);

    await runWorker();

    expect(sesState.bulkSendCalls).toHaveLength(0);
    const rows = await rowsByContact();
    expect([...rows.values()].map((r) => r.status)).toEqual([
      "skipped",
      "skipped",
      "skipped",
    ]);

    const batch = await loadBatch();
    expect(batch).toMatchObject({ status: "completed", sent: 0, failed: 0 });
    expect(batch.errorMessage).toBeNull();
    expect(notifyOrgMock.mock.calls[0][0]).toMatchObject({
      type: "broadcast.finished",
      title: 'Broadcast "Required vars" finished with 3 skipped recipients',
    });
  });

  it("keeps skipped rows skipped when SES rejects the rest, and trips the breaker on the rest", async () => {
    await seedContacts(5, [1, 3, 5]);
    await resetBatch(5);
    sesState.mode = "reject";

    await runWorker();

    expect(recipientsOf(sesState.bulkSendCalls)).toEqual([
      emailOf(1),
      emailOf(3),
      emailOf(5),
    ]);
    const rows = await rowsByContact();
    for (const n of [1, 3, 5]) {
      expect(rows.get(contactId(n))).toMatchObject({
        status: "failed",
        error: "Template rendering failed upstream",
      });
    }
    for (const n of [2, 4]) {
      expect(rows.get(contactId(n))).toMatchObject({
        status: "skipped",
        error: MISSING_FIRST_NAME,
      });
    }

    const batch = await loadBatch();
    expect(batch.failed).toBe(3);
    expect(batch.sent).toBe(0);
    // Every sendable recipient failed, so the breaker stopped the broadcast.
    expect(batch.status).toBe("failed");
    expect(batch.errorMessage).toMatch(/Every recipient in chunk 0 failed/);
    expect(notifyOrgMock.mock.calls[0][0]).toMatchObject({
      type: "broadcast.stopped_early",
    });
  });

  it("pads as before and skips nobody when SES holds a different publish", async () => {
    await seedContacts(5, [1, 3, 5]);
    await resetBatch(5);
    await setPublishedBundleHash("bundle-0");

    await runWorker();

    const entries = sesState.bulkSendCalls.flat();
    expect(entries.map((e) => e.to)).toEqual([1, 2, 3, 4, 5].map(emailOf));
    expect(entries.find((e) => e.to === emailOf(2))?.data.firstName).toBe("");

    const rows = await rowsByContact();
    expect([...rows.values()].every((r) => r.status === "sent")).toBe(true);
    expect((await loadBatch()).sent).toBe(5);
  });

  it("counts skipped recipients once when a throttle re-enqueues the chunk", async () => {
    await seedContacts(5, [1, 3, 5]);
    await resetBatch(5);
    sesState.mode = "throttle-once";

    // The SQS mock drops the re-enqueue, so the second run stands in for the
    // redelivery of the same chunk.
    await runWorker();
    await runWorker();

    expect(sesState.bulkSendCalls).toHaveLength(2);
    expect(recipientsOf([sesState.bulkSendCalls[1]])).toEqual([
      emailOf(1),
      emailOf(3),
      emailOf(5),
    ]);

    const rows = await rowsByContact();
    for (const n of [2, 4]) {
      expect(rows.get(contactId(n))).toMatchObject({
        status: "skipped",
        error: MISSING_FIRST_NAME,
      });
    }

    expect(await loadBatch()).toMatchObject({
      status: "completed",
      sent: 3,
      failed: 0,
      processedRecipients: 5,
    });
  });

  it("still leaves the recipients out of the send when the skip write fails after its retries", async () => {
    await seedContacts(5, [1, 3, 5]);
    await resetBatch(5);

    const inj = failEverySkipUpdate();
    try {
      await runWorker();
    } finally {
      inj.spy.mockRestore();
    }

    // Every bookkeeping attempt ran and failed.
    expect(inj.attempts()).toBe(3);
    expect(recipientsOf(sesState.bulkSendCalls)).toEqual([
      emailOf(1),
      emailOf(3),
      emailOf(5),
    ]);

    const rows = await rowsByContact();
    for (const n of [1, 3, 5]) {
      expect(rows.get(contactId(n))?.status).toBe("sent");
    }
    // Unrecorded: the rows stay claimed, with no messageId.
    for (const n of [2, 4]) {
      expect(rows.get(contactId(n))).toMatchObject({
        status: "queued",
        error: null,
        messageId: null,
      });
    }
    expect(await loadBatch()).toMatchObject({ sent: 3, failed: 0 });
  });
});
