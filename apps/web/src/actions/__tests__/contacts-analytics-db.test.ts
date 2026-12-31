/**
 * Contact timeline and analytics (real DB).
 *
 * Audit findings F12 and F13:
 *  - F12: the timeline never referenced `contact_event.expires_at`, so events
 *    that had aged out were indistinguishable from a contact nothing ever
 *    happened to; and its three sources were capped at 50/20/50 before merging,
 *    so `hasMore` went false around 120 events however chatty the contact was.
 *  - F13: the analytics card never grouped by status, so there was no
 *    list-health number anywhere on the contacts surface.
 */

import {
  batchSend,
  contact,
  contactEvent,
  db,
  member,
  messageSend,
  organization,
  subscription,
  user,
  workflow,
  workflowExecution,
} from "@wraps/db";
import { eq } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { getContactAnalytics, getContactTimeline } from "../contacts-analytics";

const PREFIX = `contacts-analytics-db-${crypto.randomUUID().slice(0, 8)}`;

const testUser = {
  id: `${PREFIX}-user-1`,
  email: `${PREFIX}@example.com`,
  name: "Analytics User",
  emailVerified: true,
  createdAt: new Date(),
  updatedAt: new Date(),
  image: null,
  twoFactorEnabled: false,
  stripeCustomerId: null,
};

const testOrg = {
  id: `${PREFIX}-org-1`,
  name: "Analytics Org",
  slug: `${PREFIX}-org`,
  createdAt: new Date(),
  logo: null,
  metadata: null,
};

const testMember = {
  id: `${PREFIX}-member-1`,
  organizationId: testOrg.id,
  userId: testUser.id,
  role: "owner" as const,
  createdAt: new Date(),
};

const testSubscription = {
  id: `${PREFIX}-sub-1`,
  plan: "scale",
  referenceId: testOrg.id,
  status: "active",
  createdAt: new Date(),
  updatedAt: new Date(),
};

/** One contact per email status, so the breakdown has a distinct shape. */
const contacts = [
  { id: `${PREFIX}-c-active-1`, emailStatus: "active" as const },
  { id: `${PREFIX}-c-active-2`, emailStatus: "active" as const },
  { id: `${PREFIX}-c-active-3`, emailStatus: "active" as const },
  { id: `${PREFIX}-c-unsub`, emailStatus: "unsubscribed" as const },
  { id: `${PREFIX}-c-unsub-2`, emailStatus: "unsubscribed" as const },
  { id: `${PREFIX}-c-bounced`, emailStatus: "bounced" as const },
  { id: `${PREFIX}-c-soft-bounced`, emailStatus: "soft_bounced" as const },
  { id: `${PREFIX}-c-complained`, emailStatus: "complained" as const },
  { id: `${PREFIX}-c-suppressed`, emailStatus: "suppressed" as const },
];

/** Contact with no email at all — SMS-only. */
const smsOnlyContact = { id: `${PREFIX}-c-smsonly`, emailStatus: null };

/** Contact whose custom events have all aged out past expires_at. */
const agedOutContact = { id: `${PREFIX}-c-agedout`, emailStatus: "active" };

/**
 * Contact with more events than MAX_SOURCE_ROWS, the per-source ceiling in
 * contacts-analytics.ts. This is the case that only the `sourceTruncated` flag
 * catches: deep enough into the history that `offset + limit + 1` clamps to the
 * ceiling, so the merged-length check alone reports "no more" while a row is
 * still unread.
 */
const deepHistoryContact = { id: `${PREFIX}-c-deep`, emailStatus: "active" };
const MAX_SOURCE_ROWS = 500;

/**
 * The aged-out fixtures expire an hour from now, and the tests that need them
 * aged out move their own clock past that instead of back-dating the rows.
 *
 * A row whose real `expires_at` is in the past is not safe to leave lying in
 * this database: the expired-`contact_event` sweep in apps/api's
 * message-send-cleanup worker is org-agnostic by design and deletes every such
 * row it finds, and
 * `apps/api/src/workers/__tests__/message-send-cleanup.test.ts` runs that sweep
 * for real against the same database — concurrently, both under `pnpm test`
 * and in CI. Back-dated rows were measured disappearing mid-test that way.
 * Rows that expire in the future are invisible to the sweep; `vi.setSystemTime`
 * is what makes the code under test read them as aged out.
 *
 * The 24h gap between expiry and the faked clock is not arbitrary. The aged-out
 * count in `contacts-analytics.ts` compares the column inside a raw `sql`
 * template, so the JS `Date` is bound by node-postgres in *local* time while
 * drizzle stored the column's naive `timestamp` in UTC — the comparison is off
 * by the runner's UTC offset. A day of headroom clears any real offset, the
 * same way the original back-dated fixtures did.
 */
const HOUR = 60 * 60 * 1000;
const REAL_NOW = Date.now();
const AGED_OUT_EXPIRES_AT = new Date(REAL_NOW + 24 * HOUR);
const AFTER_AGED_OUT_EXPIRY = new Date(REAL_NOW + 48 * HOUR);

vi.mock("next/headers", () => ({
  headers: () => new Headers(),
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("@wraps/auth", () => ({
  auth: {
    api: {
      getSession: vi.fn(async () => ({
        user: { id: testUser.id, email: testUser.email, name: testUser.name },
      })),
    },
  },
}));

beforeAll(async () => {
  await db
    .insert(user)
    .values(testUser)
    .onConflictDoUpdate({ target: user.id, set: { updatedAt: new Date() } });
  await db
    .insert(organization)
    .values(testOrg)
    .onConflictDoUpdate({
      target: organization.id,
      set: { name: testOrg.name },
    });
  await db
    .insert(member)
    .values(testMember)
    .onConflictDoUpdate({ target: member.id, set: { role: testMember.role } });
  await db.delete(subscription).where(eq(subscription.referenceId, testOrg.id));
  await db.insert(subscription).values(testSubscription);

  await db.delete(contact).where(eq(contact.organizationId, testOrg.id));

  await db.insert(contact).values(
    contacts.map((c) => ({
      id: c.id,
      organizationId: testOrg.id,
      email: `${c.id}@example.com`,
      emailHash: c.id,
      emailStatus: c.emailStatus,
    }))
  );

  await db.insert(contact).values({
    id: smsOnlyContact.id,
    organizationId: testOrg.id,
    phone: "+15555550100",
    phoneHash: smsOnlyContact.id,
    smsStatus: "opted_in",
  });

  // Engagement counters say 12 emails went out, but no message_send row
  // survives to show them — the "history exists but can't be shown" case.
  await db.insert(contact).values({
    id: agedOutContact.id,
    organizationId: testOrg.id,
    email: `${agedOutContact.id}@example.com`,
    emailHash: agedOutContact.id,
    emailStatus: "active",
    emailsSent: 12,
  });

  await db.insert(contactEvent).values([
    {
      id: `${PREFIX}-ev-expired-1`,
      contactId: agedOutContact.id,
      organizationId: testOrg.id,
      eventName: "checkout.completed",
      createdAt: new Date(REAL_NOW - 400 * 24 * 60 * 60 * 1000),
      expiresAt: AGED_OUT_EXPIRES_AT,
    },
    {
      id: `${PREFIX}-ev-expired-2`,
      contactId: agedOutContact.id,
      organizationId: testOrg.id,
      eventName: "checkout.completed",
      createdAt: new Date(REAL_NOW - 401 * 24 * 60 * 60 * 1000),
      expiresAt: AGED_OUT_EXPIRES_AT,
    },
  ]);

  // A chatty contact: more custom events than the old fixed 50-row cap.
  await db.insert(contactEvent).values(
    Array.from({ length: 60 }, (_, i) => ({
      id: `${PREFIX}-ev-live-${i}`,
      contactId: contacts[0].id,
      organizationId: testOrg.id,
      eventName: `page.viewed.${i}`,
      createdAt: new Date(Date.now() - i * 60 * 1000),
      expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
    }))
  );

  await db.insert(contact).values({
    id: deepHistoryContact.id,
    organizationId: testOrg.id,
    email: `${deepHistoryContact.id}@example.com`,
    emailHash: deepHistoryContact.id,
    emailStatus: "active",
  });

  // One row past the per-source ceiling, so the last page is unreachable
  // unless truncation is actually detected.
  await db.insert(contactEvent).values(
    Array.from({ length: MAX_SOURCE_ROWS + 1 }, (_, i) => ({
      id: `${PREFIX}-ev-deep-${i}`,
      contactId: deepHistoryContact.id,
      organizationId: testOrg.id,
      eventName: `deep.event.${i}`,
      createdAt: new Date(Date.now() - i * 60 * 1000),
      expiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
    }))
  );
});

afterAll(async () => {
  await db
    .delete(contactEvent)
    .where(eq(contactEvent.organizationId, testOrg.id));
  await db.delete(contact).where(eq(contact.organizationId, testOrg.id));
  await db.delete(subscription).where(eq(subscription.referenceId, testOrg.id));
  await db.delete(member).where(eq(member.id, testMember.id));
  await db.delete(organization).where(eq(organization.id, testOrg.id));
  await db.delete(user).where(eq(user.id, testUser.id));
});

describe("getContactAnalytics — list health (F13)", () => {
  it("groups contacts by email status", async () => {
    const result = await getContactAnalytics(testOrg.id);
    expect(result.success).toBe(true);
    if (!result.success) {
      return;
    }

    // 3 seeded active, plus the aged-out and deep-history contacts.
    expect(result.analytics.listHealth).toEqual({
      active: 5,
      unsubscribed: 2,
      bounced: 1,
      // Counted in its own bucket, not lumped into noEmailStatus.
      soft_bounced: 1,
      complained: 1,
      suppressed: 1,
      noEmailStatus: 1,
    });
  });

  it("accounts for every contact the total reports", async () => {
    const result = await getContactAnalytics(testOrg.id);
    expect(result.success).toBe(true);
    if (!result.success) {
      return;
    }

    const health = result.analytics.listHealth;
    const summed =
      health.active +
      health.unsubscribed +
      health.bounced +
      health.soft_bounced +
      health.complained +
      health.suppressed +
      health.noEmailStatus;

    expect(summed).toBe(result.analytics.totalContacts);
  });
});

describe("getContactTimeline — aged-out events (F12)", () => {
  // Only `Date` is faked: the pg driver's timers must keep running, and the
  // action compares `expires_at` against a JS `new Date()` it builds itself.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(AFTER_AGED_OUT_EXPIRY);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("counts expired events instead of rendering nothing at all", async () => {
    const result = await getContactTimeline(agedOutContact.id, testOrg.id);
    expect(result.success).toBe(true);
    if (!result.success) {
      return;
    }

    expect(result.history.agedOutEvents).toBe(2);
    expect(result.history.hasUnshowableHistory).toBe(true);
    expect(result.history.recordedEmailsSent).toBe(12);

    // The expired events are not presented as live history.
    expect(result.events.filter((e) => e.type === "custom_event")).toHaveLength(
      0
    );
  });

  it("does not claim unshowable history for a genuinely quiet contact", async () => {
    const result = await getContactTimeline(contacts[3].id, testOrg.id);
    expect(result.success).toBe(true);
    if (!result.success) {
      return;
    }

    expect(result.history.agedOutEvents).toBe(0);
    expect(result.history.hasUnshowableHistory).toBe(false);
    expect(result.events).toHaveLength(1);
    expect(result.events[0].type).toBe("contact_created");
  });
});

describe("getContactTimeline — pagination past the old ceiling (F12)", () => {
  it("keeps hasMore true while events remain", async () => {
    const result = await getContactTimeline(contacts[0].id, testOrg.id, {
      limit: 20,
      offset: 0,
    });
    expect(result.success).toBe(true);
    if (!result.success) {
      return;
    }

    expect(result.events).toHaveLength(20);
    expect(result.hasMore).toBe(true);
  });

  it("reaches events past the source's old 50-row cap", async () => {
    const result = await getContactTimeline(contacts[0].id, testOrg.id, {
      limit: 20,
      offset: 50,
    });
    expect(result.success).toBe(true);
    if (!result.success) {
      return;
    }

    // 60 custom events + 1 contact_created = 61 total; offset 50 leaves 11.
    // Under the old fixed 50-row source cap these rows were unreachable.
    expect(result.events).toHaveLength(11);
    expect(result.hasMore).toBe(false);
    expect(result.events.every((e) => e.type === "custom_event")).toBe(true);
    // The oldest seeded event is page.viewed.59, 59 minutes back.
    expect(result.events.at(-1)?.eventName).toBe("page.viewed.59");
  });

  it("still reports more when a source hit its own ceiling", async () => {
    // 501 events + 1 contact_created. At offset 490 the requested depth
    // (490 + 20 + 1 = 511) clamps to the 500-row source ceiling, so the merged
    // list holds 501 events — which is NOT greater than offset + limit (510).
    // The length comparison alone therefore says "no more" while an event is
    // still unread; only the truncation flag keeps the button alive.
    const result = await getContactTimeline(deepHistoryContact.id, testOrg.id, {
      limit: 20,
      offset: 490,
    });
    expect(result.success).toBe(true);
    if (!result.success) {
      return;
    }

    expect(result.events.length).toBeGreaterThan(0);
    expect(result.events.length).toBeLessThan(20);
    expect(result.hasMore).toBe(true);
  });

  it("walks the whole history without a gap or a repeat", async () => {
    const seen: string[] = [];
    for (let offset = 0; offset < 100; offset += 20) {
      const page = await getContactTimeline(contacts[0].id, testOrg.id, {
        limit: 20,
        offset,
      });
      if (!page.success) {
        throw new Error(page.error);
      }
      seen.push(...page.events.map((e) => e.id));
      if (!page.hasMore) {
        break;
      }
    }

    expect(seen).toHaveLength(61);
    expect(new Set(seen).size).toBe(61);
  });
});

describe("getContactTimeline — skipped sends (plan 099b)", () => {
  // Counters say 3 emails went out; the only surviving row was skipped for a
  // missing required template variable, so it was never one of those sends.
  const skippedOnly = { id: `${PREFIX}-c-skipped-only` };

  beforeAll(async () => {
    await db.insert(contact).values({
      id: skippedOnly.id,
      organizationId: testOrg.id,
      email: `${skippedOnly.id}@example.com`,
      emailHash: skippedOnly.id,
      emailStatus: "active",
      emailsSent: 3,
    });
    await db.insert(messageSend).values({
      organizationId: testOrg.id,
      contactId: skippedOnly.id,
      channel: "email",
      sourceType: "batch",
      recipient: `${skippedOnly.id}@example.com`,
      status: "skipped",
      error: "Missing required template variables: firstName",
    });
  });

  afterAll(async () => {
    await db
      .delete(messageSend)
      .where(eq(messageSend.contactId, skippedOnly.id));
    await db.delete(contact).where(eq(contact.id, skippedOnly.id));
  });

  it("carries the skipped status on the message event", async () => {
    const result = await getContactTimeline(skippedOnly.id, testOrg.id);
    expect(result.success).toBe(true);
    if (!result.success) {
      return;
    }

    const message = result.events.find((e) => e.type === "message");
    expect(message?.sendStatus).toBe("skipped");
    expect(message?.status?.sentAt).toBeNull();
  });

  it("doesn't count a skipped row as showable history", async () => {
    const result = await getContactTimeline(skippedOnly.id, testOrg.id);
    expect(result.success).toBe(true);
    if (!result.success) {
      return;
    }

    expect(result.history.hasUnshowableHistory).toBe(true);
    expect(result.history.recordedEmailsSent).toBe(3);
  });
});

describe("getContactTimeline — broadcasts and workflows", () => {
  const id = `${PREFIX}-c-journey`;
  const day = (n: number) => new Date(Date.UTC(2026, 0, n));

  beforeAll(async () => {
    await db.insert(contact).values({
      id,
      organizationId: testOrg.id,
      email: `${id}@example.com`,
      emailHash: id,
      createdAt: day(1),
    });
    await db.insert(batchSend).values({
      id: `${id}-broadcast`,
      organizationId: testOrg.id,
      name: "Spring sale",
    });
    await db.insert(messageSend).values([
      {
        id: `${id}-from-broadcast`,
        organizationId: testOrg.id,
        contactId: id,
        batchSendId: `${id}-broadcast`,
        sourceType: "batch",
        recipient: `${id}@example.com`,
        status: "delivered",
        sentAt: day(2),
        createdAt: day(2),
      },
      {
        id: `${id}-from-api`,
        organizationId: testOrg.id,
        contactId: id,
        sourceType: "transactional",
        recipient: `${id}@example.com`,
        status: "sent",
        sentAt: day(3),
        createdAt: day(3),
      },
    ]);
    await db.insert(workflow).values({
      id: `${id}-workflow`,
      organizationId: testOrg.id,
      name: "Welcome",
      triggerType: "event",
      triggerConfig: { eventName: "signup" },
    });
    const execution = {
      organizationId: testOrg.id,
      workflowId: `${id}-workflow`,
      contactId: id,
      triggerData: { plan: "pro" },
    };
    await db.insert(workflowExecution).values([
      {
        ...execution,
        id: `${id}-done`,
        status: "completed",
        startedAt: day(4),
        completedAt: day(5),
        createdAt: day(4),
      },
      {
        ...execution,
        id: `${id}-broken`,
        status: "failed",
        startedAt: day(6),
        completedAt: day(7),
        createdAt: day(6),
      },
    ]);
  });

  afterAll(async () => {
    await db.delete(contact).where(eq(contact.id, id));
    await db
      .delete(messageSend)
      .where(eq(messageSend.batchSendId, `${id}-broadcast`));
    await db.delete(messageSend).where(eq(messageSend.id, `${id}-from-api`));
    await db.delete(batchSend).where(eq(batchSend.id, `${id}-broadcast`));
    await db.delete(workflow).where(eq(workflow.id, `${id}-workflow`));
  });

  it("names the broadcast of a message and the workflow of an execution", async () => {
    const result = await getContactTimeline(id, testOrg.id);
    if (!result.success) {
      throw new Error(result.error);
    }

    const run = {
      workflowName: "Welcome",
      triggerType: "event",
      eventName: "signup",
      eventData: { plan: "pro" },
    };
    expect(result.events).toMatchObject([
      { id: `${id}-broken_failed`, type: "workflow_failed", ...run },
      { id: `${id}-broken_started`, type: "workflow_started", ...run },
      { id: `${id}-done_completed`, type: "workflow_completed", ...run },
      { id: `${id}-done_started`, type: "workflow_started", ...run },
      { id: `${id}-from-api`, type: "message", batchName: null },
      { id: `${id}-from-broadcast`, type: "message", batchName: "Spring sale" },
      { id: `contact_created_${id}`, type: "contact_created" },
    ]);
    expect(result.hasMore).toBe(false);
  });

  it("answers that a contact that doesn't exist was not found", async () => {
    expect(await getContactTimeline(`${id}-missing`, testOrg.id)).toEqual({
      success: false,
      error: "Contact not found",
    });
  });
});

describe("getContactAnalytics — time zones and rates", () => {
  const dayOf = (daysAgo: number) =>
    new Date(Date.now() - daysAgo * 24 * HOUR).toISOString().split("T")[0];
  // 20:00 in UTC, so already the next day in India.
  const evening = {
    id: `${PREFIX}-c-evening`,
    organizationId: testOrg.id,
    email: `${PREFIX}-c-evening@example.com`,
    emailHash: `${PREFIX}-c-evening`,
    createdAt: new Date(`${dayOf(5)}T20:00:00Z`),
    emailsSent: 28,
    emailsOpened: 10,
    emailsClicked: 5,
  };

  beforeAll(async () => {
    await db.insert(contact).values(evening);
  });
  afterAll(async () => {
    await db.delete(contact).where(eq(contact.id, evening.id));
  });

  const analyticsIn = async (timezone?: string) => {
    const result = await getContactAnalytics(testOrg.id, 30, timezone);
    if (!result.success) {
      throw new Error(result.error);
    }
    return result.analytics;
  };
  const daysWithContacts = (
    { dailyGrowth }: Awaited<ReturnType<typeof analyticsIn>>,
    days: string[]
  ) =>
    dailyGrowth
      .filter(({ date, count }) => count > 0 && days.includes(date))
      .map(({ date }) => date);

  it("puts a contact on its day in the user's time zone", async () => {
    const days = [dayOf(5), dayOf(4)];

    expect(daysWithContacts(await analyticsIn("UTC"), days)).toEqual([
      dayOf(5),
    ]);
    expect(daysWithContacts(await analyticsIn("Asia/Kolkata"), days)).toEqual([
      dayOf(4),
    ]);
  });

  it("accepts an offset as the time zone, and reads an unknown one as UTC", async () => {
    const inUtc = await analyticsIn("UTC");

    expect((await analyticsIn("+05:30")).totalContacts).toBe(
      inUtc.totalContacts
    );
    expect(await analyticsIn("Mars/Olympus'")).toEqual(inUtc);
  });

  it("divides all opens and clicks by all sends", async () => {
    // The aged-out contact has 12 sends and nothing opened.
    const { avgOpenRate, avgClickRate } = await analyticsIn();

    expect({ avgOpenRate, avgClickRate }).toEqual({
      avgOpenRate: 25,
      avgClickRate: 12.5,
    });
  });
});
