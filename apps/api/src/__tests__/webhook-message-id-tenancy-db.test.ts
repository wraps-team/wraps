/**
 * A provider message id identifies a message within one org. An event for a
 * message id another org already holds still applies this org's contact
 * update, and an event that loses an insert race to its own org's row is
 * processed against that row instead of being dropped.
 *
 * Real DB. Only the SQS queue and the activation tracker are mocked.
 */

import { contact, db, eq, hashContactValue, messageSend } from "@wraps/db";
import { and } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Elysia } from "elysia";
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
  type BaseOrgFixture,
  cleanupBaseOrg,
  clearWorkflowState,
  messageSendRow,
  seedBaseOrg,
} from "../(ee)/__tests__/fixtures/real-db";
import { buildBounceEvent, buildComplaintEvent } from "./fixtures/ses-events";

vi.mock("../services/workflow-queue", () => ({
  enqueueWorkflowStep: vi.fn().mockResolvedValue(undefined),
  deleteScheduledStep: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../lib/activation-tracking", () => ({
  trackFirstEmailDelivered: vi.fn().mockResolvedValue(undefined),
}));

const { webhooksRoutes } = await import("../routes/webhooks");

const TEST_PREFIX = "wh-msgid-tenancy-db";
const T0 = new Date("2026-11-01T10:00:00.000Z");
// The address is a contact in both orgs.
const RECIPIENT = `${TEST_PREFIX}-recipient@example.com`;

let fixture: BaseOrgFixture;
let seq = 0;

function nextMessageId(): string {
  seq += 1;
  return `${TEST_PREFIX}-mid-${Date.now()}-${seq}`;
}

function post(accountNumber: string, event: Record<string, unknown>) {
  return new Elysia().use(webhooksRoutes).handle(
    new Request(`http://localhost/webhooks/ses/${accountNumber}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-wraps-api-key": fixture.secret,
      },
      body: JSON.stringify(event),
    })
  );
}

function sendEvent(messageId: string) {
  return {
    version: "0",
    id: `event-send-${messageId}`,
    "detail-type": "Email Sending Events",
    source: "aws.ses",
    account: "123456789012",
    time: T0.toISOString(),
    region: "us-east-1",
    detail: {
      eventType: "Send",
      mail: {
        messageId,
        timestamp: T0.toISOString(),
        source: "noreply@example.com",
        destination: [RECIPIENT],
      },
    },
  };
}

async function readRows(messageId: string) {
  return db
    .select({
      organizationId: messageSend.organizationId,
      status: messageSend.status,
      complainedAt: messageSend.complainedAt,
    })
    .from(messageSend)
    .where(eq(messageSend.messageId, messageId));
}

async function emailStatus(contactId: string) {
  const [row] = await db
    .select({ emailStatus: contact.emailStatus })
    .from(contact)
    .where(eq(contact.id, contactId));
  return row?.emailStatus;
}

/** True once a backend is waiting on a lock the given backend holds. */
async function someoneWaitsOn(watcher: Client, holderPid: number) {
  const { rows } = await watcher.query<{ n: string }>(
    `SELECT count(*) AS n
       FROM pg_locks waiting
       JOIN pg_locks held
         ON held.transactionid = waiting.transactionid
        AND held.granted
        AND held.pid = $1
      WHERE waiting.locktype = 'transactionid'
        AND NOT waiting.granted`,
    [holderPid]
  );
  return Number(rows[0]?.n) > 0;
}

describe("message ids are per org (real DB)", () => {
  beforeAll(async () => {
    fixture = await seedBaseOrg(TEST_PREFIX);
  });

  beforeEach(async () => {
    await clearWorkflowState(fixture.ids.org, fixture.ids.otherOrg);
    for (const contactId of [fixture.ids.contact, fixture.ids.otherContact]) {
      await db
        .update(contact)
        .set({
          email: RECIPIENT,
          emailHash: hashContactValue(RECIPIENT),
          emailStatus: "active",
          emailBouncedAt: null,
          emailComplainedAt: null,
        })
        .where(eq(contact.id, contactId));
    }
  });

  afterAll(async () => {
    await cleanupBaseOrg(TEST_PREFIX);
  });

  it("another org's event for a message id this org holds still marks its own contact complained", async () => {
    const messageId = nextMessageId();

    const sent = await post(fixture.accountNumber, sendEvent(messageId));
    expect(sent.status).toBe(200);

    const complained = await post(
      fixture.otherAccountNumber,
      buildComplaintEvent({
        mail: { messageId, destination: [RECIPIENT] },
        complainedAt: T0.toISOString(),
      })
    );
    expect(complained.status).toBe(200);

    expect(await emailStatus(fixture.ids.otherContact)).toBe("complained");
    // The holding org's contact with the same address is untouched.
    expect(await emailStatus(fixture.ids.contact)).toBe("active");
    // The holding org's row is untouched.
    expect(await readRows(messageId)).toEqual([
      { organizationId: fixture.ids.org, status: "sent", complainedAt: null },
    ]);
  });

  it("an event that loses the insert race to its own org's row is applied to that row", async () => {
    const messageId = nextMessageId();
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    const watcher = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    await watcher.connect();
    let sawWait = false;
    try {
      // Another event for the same message, same org, has inserted its row
      // but not committed: the webhook's lookup can't see it yet, and its
      // insert must wait for it.
      await holder.query("BEGIN");
      const {
        rows: [{ pid }],
      } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await drizzle(holder)
        .insert(messageSend)
        .values(
          messageSendRow(fixture.ids, {
            id: `${TEST_PREFIX}-${messageId}`,
            organizationId: fixture.ids.otherOrg,
            awsAccountId: fixture.ids.otherAwsAccount,
            contactId: null,
            sourceType: "transactional",
            recipient: RECIPIENT,
            messageId,
            status: "sent",
          })
        );

      const response = post(
        fixture.otherAccountNumber,
        buildBounceEvent({
          mail: { messageId, destination: [RECIPIENT] },
          bounceType: "Permanent",
          bounceSubType: "General",
          bouncedAt: T0.toISOString(),
        })
      );

      const deadline = Date.now() + 15_000;
      while (!sawWait && Date.now() < deadline) {
        sawWait = await someoneWaitsOn(watcher, pid);
        if (!sawWait) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
      await holder.query("COMMIT");

      expect((await response).status).toBe(200);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      await holder.end();
      await watcher.end();
    }

    // The race was really lost: the webhook's insert waited on the holder.
    expect(sawWait).toBe(true);
    const [row] = await db
      .select({ status: messageSend.status })
      .from(messageSend)
      .where(
        and(
          eq(messageSend.messageId, messageId),
          eq(messageSend.organizationId, fixture.ids.otherOrg)
        )
      );
    expect(row?.status).toBe("bounced");
    expect(await emailStatus(fixture.ids.otherContact)).toBe("bounced");
    expect(await emailStatus(fixture.ids.contact)).toBe("active");
  });
});
