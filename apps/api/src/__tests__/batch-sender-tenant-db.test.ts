/**
 * The broadcast workers and an organization with a tenant (real DB)
 *
 * The organization and its tenant A have contacts the same segment condition
 * matches, one address on both sides, and a tenant contact linked to the
 * organization's topic. A broadcast reaches the contacts of its own row's
 * tenant only, and a broadcast of a tenant is refused.
 *
 * SES, SQS, credentials and the inbox notification are mocked; `@wraps/db` is
 * real.
 */

import {
  and,
  batchSend,
  contact,
  contactTopic,
  db,
  eq,
  type FilterCondition,
  messageSend,
  segment,
  template,
  tenant,
  topic,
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
  seedBaseOrg,
} from "../(ee)/__tests__/fixtures/real-db";
import type { BatchJob } from "../services/queue";
import { makeMockContext } from "./__helpers__/lambda-context";

const { sesCalls, sqsBodies, notifyOrg } = vi.hoisted(() => {
  process.env.BATCH_QUEUE_URL = "https://sqs.test.local/queue";
  process.env.API_BASE_URL = "https://api.test.local";
  process.env.APP_BASE_URL = "https://app.test.local";
  return {
    /** One entry per SES call: the recipients, or none for GetAccount. */
    sesCalls: [] as string[][],
    sqsBodies: [] as string[],
    notifyOrg: vi.fn(async (_notification: Record<string, unknown>) => {}),
  };
});

type BulkInput = {
  BulkEmailEntries?: { Destination: { ToAddresses: string[] } }[];
};

vi.mock("@aws-sdk/client-sesv2", () => {
  class Command {
    constructor(readonly input: BulkInput) {}
  }
  return {
    GetAccountCommand: class extends Command {},
    SendBulkEmailCommand: class extends Command {},
    SESv2Client: class {
      async send({ input }: Command) {
        const recipients = (input.BulkEmailEntries ?? []).flatMap(
          (entry) => entry.Destination.ToAddresses
        );
        sesCalls.push(recipients);
        return {
          SendQuota: { MaxSendRate: 14 },
          BulkEmailEntryResults: recipients.map(() => ({
            Status: "SUCCESS",
            MessageId: crypto.randomUUID(),
          })),
        };
      }
    },
  };
});

vi.mock("@aws-sdk/client-sqs", () => ({
  SendMessageCommand: class {
    constructor(readonly input: { MessageBody: string }) {}
  },
  SQSClient: class {
    async send({ input }: { input: { MessageBody: string } }) {
      sqsBodies.push(input.MessageBody);
      return {};
    }
  },
}));

vi.mock("../services/credentials", () => ({
  getCredentials: vi.fn(async () => ({
    accessKeyId: "AKIA-test",
    secretAccessKey: "secret",
    sessionToken: "token",
    region: "us-east-1",
  })),
}));

vi.mock("../lib/activation-tracking", () => ({
  trackFirstEmailSent: vi.fn(async () => {}),
}));

vi.mock("@wraps/auth/notify", () => ({ notifyOrg }));

const { log } = await import("../lib/logger");
const { handler: sender } = await import("../workers/batch-sender");
const { handler: dlqConsumer } = await import("../workers/batch-dlq-consumer");
const { runBroadcastReaper } = await import("../workers/broadcast-reaper");

const PREFIX = "bs-tenant-db";
const TENANT = `${PREFIX}-tenant`;
const TEMPLATE = `${PREFIX}-template`;
const OWN_TOPIC = `${PREFIX}-topic`;
const OWN_SEGMENT = `${PREFIX}-segment`;
const TENANT_SEGMENT = `${PREFIX}-tenant-segment`;
const ON_PRO: FilterCondition = {
  logic: "AND",
  groups: [
    {
      filters: [{ field: "properties.plan", operator: "equals", value: "pro" }],
    },
  ],
};

const SHARED_ADDRESS = `${PREFIX}-both@example.com`;
const OWN = [
  { id: `${PREFIX}-both`, plan: "pro", inTopic: true },
  { id: `${PREFIX}-topic-only`, plan: "free", inTopic: true },
  { id: `${PREFIX}-segment-only`, plan: "pro", inTopic: false },
];
const TENANT_CONTACTS = [
  // No hash: the organization's unique index still refuses one twice.
  { id: `${PREFIX}-a-shared`, email: SHARED_ADDRESS, inTopic: false },
  {
    id: `${PREFIX}-a-topic`,
    email: `${PREFIX}-a-topic@example.com`,
    inTopic: true,
  },
];

let fixture: BaseOrgFixture;

async function insertBroadcast(
  values: Partial<typeof batchSend.$inferInsert>
): Promise<string> {
  const id = `${PREFIX}-${crypto.randomUUID()}`;
  await db.insert(batchSend).values({
    id,
    organizationId: fixture.ids.org,
    awsAccountId: fixture.ids.awsAccount,
    channel: "email",
    status: "queued",
    name: "News",
    subject: "News",
    from: "sender@example.com",
    emailTemplateId: TEMPLATE,
    audienceType: "all",
    ...values,
  });
  return id;
}

async function readBroadcast(id: string) {
  const [row] = await db
    .select()
    .from(batchSend)
    .where(
      and(eq(batchSend.id, id), eq(batchSend.organizationId, fixture.ids.org))
    );
  if (!row) {
    throw new Error("The broadcast is missing");
  }
  return row;
}

async function readRecipients(broadcastId: string) {
  const rows = await db
    .select({ contactId: messageSend.contactId })
    .from(messageSend)
    .where(
      and(
        eq(messageSend.batchSendId, broadcastId),
        eq(messageSend.organizationId, fixture.ids.org)
      )
    );
  return rows.map((row) => row.contactId).sort();
}

/** The send counters of every contact of the organization, by id. */
async function readCounters() {
  const rows = await db
    .select({
      id: contact.id,
      emailsSent: contact.emailsSent,
      lastEmailSentAt: contact.lastEmailSentAt,
    })
    .from(contact)
    .where(eq(contact.organizationId, fixture.ids.org));
  return Object.fromEntries(rows.map(({ id, ...counters }) => [id, counters]));
}

const toEvent = (job: BatchJob) => ({
  Records: [
    {
      messageId: "message",
      receiptHandle: "handle",
      body: JSON.stringify(job),
      attributes: {
        ApproximateReceiveCount: "1",
        SentTimestamp: "0",
        SenderId: "test",
        ApproximateFirstReceiveTimestamp: "0",
      },
      messageAttributes: {},
      md5OfBody: "",
      eventSource: "aws:sqs",
      eventSourceARN: "arn",
      awsRegion: "us-east-1",
    },
  ],
});

const jobFor = (batchId: string, chunkIndex = 0): BatchJob => ({
  batchId,
  organizationId: fixture.ids.org,
  awsAccountId: fixture.ids.awsAccount,
  channel: "email",
  chunkIndex,
});

const send = (job: BatchJob) =>
  sender(toEvent(job), makeMockContext(), () => {});

beforeAll(async () => {
  fixture = await seedBaseOrg(PREFIX);
  const { org } = fixture.ids;
  // The fixture's own contact would be in every audience.
  await db
    .delete(contact)
    .where(
      and(
        eq(contact.id, fixture.ids.contact),
        eq(contact.organizationId, fixture.ids.org)
      )
    );
  await db.insert(tenant).values({
    id: TENANT,
    organizationId: org,
    name: TENANT,
  });
  await db.insert(template).values({
    id: TEMPLATE,
    organizationId: org,
    name: TEMPLATE,
    content: {},
    channel: "email",
    emailType: "marketing",
    compiledHtml: "<p>Hello</p>",
    sesTemplateName: TEMPLATE,
    status: "PUBLISHED",
  });
  await db.insert(contact).values([
    ...OWN.map(({ id, plan }) => ({
      id,
      organizationId: org,
      email: `${id}@example.com`,
      emailHash: `${id}-hash`,
      emailStatus: "active" as const,
      properties: { plan },
    })),
    ...TENANT_CONTACTS.map(({ id, email }) => ({
      id,
      organizationId: org,
      tenantId: TENANT,
      email,
      emailStatus: "active" as const,
      properties: { plan: "pro" },
    })),
  ]);
  await db.insert(topic).values({
    id: OWN_TOPIC,
    organizationId: org,
    name: OWN_TOPIC,
    slug: OWN_TOPIC,
  });
  await db.insert(contactTopic).values(
    [...OWN, ...TENANT_CONTACTS]
      .filter(({ inTopic }) => inTopic)
      .map(({ id }) => ({
        contactId: id,
        topicId: OWN_TOPIC,
        status: "subscribed" as const,
      }))
  );
  await db.insert(segment).values([
    {
      id: OWN_SEGMENT,
      organizationId: org,
      name: OWN_SEGMENT,
      condition: ON_PRO,
    },
    {
      id: TENANT_SEGMENT,
      organizationId: org,
      tenantId: TENANT,
      name: TENANT_SEGMENT,
      condition: ON_PRO,
    },
  ]);
});

beforeEach(() => {
  sesCalls.length = 0;
  sqsBodies.length = 0;
  notifyOrg.mockClear();
});

afterAll(async () => {
  await cleanupBaseOrg(PREFIX);
});

describe("a broadcast of the organization", () => {
  const [both, topicOnly, segmentOnly] = OWN.map(({ id }) => id);

  it.each([
    {
      name: "everyone",
      audience: { audienceType: "all" as const },
      expected: [both, topicOnly, segmentOnly],
    },
    {
      name: "a topic",
      audience: { audienceType: "topic" as const, topicId: OWN_TOPIC },
      expected: [both, topicOnly],
    },
    {
      name: "a segment",
      audience: { audienceType: "segment" as const, segmentId: OWN_SEGMENT },
      expected: [both, segmentOnly],
    },
  ])(
    "to $name sends to its own contacts only",
    async ({ audience, expected }) => {
      const before = await readCounters();
      const id = await insertBroadcast(audience);

      await send(jobFor(id));

      const recipients = [...expected].sort();
      expect(sesCalls.flat().sort()).toEqual(
        recipients.map((contactId) => `${contactId}@example.com`)
      );
      expect(await readRecipients(id)).toEqual(recipients);
      expect(await readBroadcast(id)).toMatchObject({
        status: "completed",
        totalRecipients: recipients.length,
        processedRecipients: recipients.length,
        sent: recipients.length,
        failed: 0,
      });

      const after = await readCounters();
      const changed = Object.keys(after).filter(
        (contactId) =>
          after[contactId]?.emailsSent !== before[contactId]?.emailsSent ||
          after[contactId]?.lastEmailSentAt?.getTime() !==
            before[contactId]?.lastEmailSentAt?.getTime()
      );
      expect(changed.sort()).toEqual(recipients);
      for (const contactId of recipients) {
        expect(after[contactId]?.emailsSent).toBe(
          (before[contactId]?.emailsSent ?? 0) + 1
        );
      }
    }
  );

  it("to a tenant's segment counts nobody and completes on its first chunk", async () => {
    const id = await insertBroadcast({
      audienceType: "segment",
      segmentId: TENANT_SEGMENT,
    });

    await send(jobFor(id));

    expect(sesCalls).toEqual([]);
    expect(await readRecipients(id)).toEqual([]);
    expect(await readBroadcast(id)).toMatchObject({
      status: "completed",
      totalRecipients: 0,
      sent: 0,
    });
  });

  it("to a tenant's segment sends to nobody on a later chunk", async () => {
    const warn = vi.spyOn(log, "warn");
    const id = await insertBroadcast({
      audienceType: "segment",
      segmentId: TENANT_SEGMENT,
      status: "processing",
      totalRecipients: 2,
      processedRecipients: 0,
      audienceSnapshotAt: new Date(),
    });

    await send(jobFor(id, 1));

    expect(warn.mock.calls).toEqual([
      [
        "Segment not found for batch send",
        { segmentId: TENANT_SEGMENT, organizationId: fixture.ids.org },
      ],
    ]);
    warn.mockRestore();
    expect(sesCalls).toEqual([]);
    expect(await readRecipients(id)).toEqual([]);
    expect(await readBroadcast(id)).toMatchObject({
      status: "completed",
      sent: 0,
    });
  });
});

describe("a broadcast of a tenant", () => {
  const HOUR_AGO = new Date(Date.now() - 60 * 60 * 1000);

  /** Runs `job` and checks that it refuses the broadcast and sends nothing. */
  async function expectRefused(job: BatchJob) {
    const before = await readCounters();
    notifyOrg.mockClear();

    await send(job);

    expect(sesCalls).toEqual([]);
    expect(sqsBodies).toEqual([]);
    expect(await readRecipients(job.batchId)).toEqual([]);
    expect(await readCounters()).toEqual(before);
    expect(await readBroadcast(job.batchId)).toMatchObject({
      status: "failed",
      completedAt: expect.any(Date),
      totalRecipients: 2,
      processedRecipients: 2,
      sent: 0,
      failed: 2,
      errorMessage: "Broadcasts for a tenant can't be sent yet",
    });
    expect(notifyOrg.mock.calls.map(([notification]) => notification)).toEqual([
      expect.objectContaining({
        type: "broadcast.finished",
        title: 'Broadcast "News" failed',
        body: "Broadcasts for a tenant can't be sent yet",
      }),
    ]);
  }

  const insertStalled = () =>
    insertBroadcast({
      tenantId: TENANT,
      status: "processing",
      totalRecipients: 2,
      processedRecipients: 0,
      lastChunkAt: HOUR_AGO,
    });

  it("is refused by the sender", async () => {
    const id = await insertBroadcast({ tenantId: TENANT, totalRecipients: 2 });

    await expectRefused(jobFor(id));
  });

  it("is refused when the dead-letter consumer enqueues it again", async () => {
    const id = await insertStalled();

    await dlqConsumer(toEvent(jobFor(id)), makeMockContext(), () => {});

    const jobs = sqsBodies.map((body): BatchJob => JSON.parse(body));
    expect(jobs).toEqual([jobFor(id)]);
    expect((await readBroadcast(id)).errorDetails).toMatchObject({
      chunksFailed: [{ failedChunkIndex: 0 }],
    });
    sqsBodies.length = 0;
    await expectRefused(jobs[0] as BatchJob);
  });

  it("is refused when the reaper enqueues it again", async () => {
    const id = await insertStalled();
    const jobs: BatchJob[] = [];

    await runBroadcastReaper(db, {
      enqueue: async (job) => {
        jobs.push(job);
      },
    });

    // The sweep covers every organization, so look at this broadcast's job only.
    const own = jobs.filter((job) => job.batchId === id);
    expect(own).toEqual([jobFor(id)]);
    expect((await readBroadcast(id)).errorDetails).toMatchObject({
      chunksReaped: [{ reapedChunkIndex: 0 }],
    });
    await expectRefused(own[0] as BatchJob);
  });
});
