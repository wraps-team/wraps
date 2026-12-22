/**
 * Agent enforcer webhook — POST /v1/agents/webhook (real DB)
 *
 * Unit 6: a callback bearing a valid X-Wraps-Agent-Key inserts a PENDING queue
 * row + notification; an invalid key → 401; the org is derived from the matched
 * awsAccount (by secret), never from the request body.
 *
 * The enforcer Lambda authenticates with its account's webhookSecret, compared
 * in constant time. That secret is not unique: CloudFormation-connected
 * accounts share their org's secret, so several accounts can match one key.
 */

import {
  agent,
  agentApprovalQueue,
  awsAccount,
  db,
  member,
  notification,
  organization,
  user,
} from "@wraps/db";
import { eq, inArray } from "drizzle-orm";
import { Elysia } from "elysia";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { agentsWebhookRoutes } from "../routes/agents-webhook";

const P = `agents-wh-${crypto.randomUUID().slice(0, 8)}`;

const ORG_A = `${P}-org-a`;
const ORG_B = `${P}-org-b`;
const USER = `${P}-user`;
const SECRET_A = `${P}-secret-a-${"x".repeat(32)}`;
const SECRET_B = `${P}-secret-b-${"y".repeat(32)}`;
const SECRET_A2 = `${P}-secret-a2-${"z".repeat(32)}`;
const KILLED_ADDRESS = `wh-killed@${P}.example.com`;
let agentId: string;
let killedAgentId: string;

function app() {
  return new Elysia().use(agentsWebhookRoutes);
}

beforeAll(async () => {
  const now = new Date();
  await db
    .insert(user)
    .values({
      id: USER,
      email: `${P}@example.com`,
      name: "WH User",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
      image: null,
    } as typeof user.$inferInsert)
    .onConflictDoUpdate({ target: user.id, set: { updatedAt: now } });
  for (const [id, slug] of [
    [ORG_A, `${P}-a`],
    [ORG_B, `${P}-b`],
  ] as const) {
    await db
      .insert(organization)
      .values({
        id,
        name: id,
        slug,
        createdAt: now,
      } as typeof organization.$inferInsert)
      .onConflictDoUpdate({ target: organization.id, set: { name: id } });
  }
  await db
    .insert(member)
    .values({
      id: `${P}-member`,
      organizationId: ORG_A,
      userId: USER,
      role: "owner",
      createdAt: now,
    } as typeof member.$inferInsert)
    .onConflictDoUpdate({ target: member.id, set: { role: "owner" } });
  await db
    .insert(awsAccount)
    .values({
      id: `${P}-aws-a`,
      organizationId: ORG_A,
      name: "A",
      accountId: "100000000001",
      region: "us-east-1",
      roleArn: "arn:aws:iam::100000000001:role/w",
      externalId: `${P}-ext-a`,
      webhookSecret: SECRET_A,
      isVerified: true,
      createdAt: now,
      updatedAt: now,
    } as typeof awsAccount.$inferInsert)
    .onConflictDoUpdate({
      target: awsAccount.id,
      set: { webhookSecret: SECRET_A },
    });
  await db
    .insert(awsAccount)
    .values({
      id: `${P}-aws-b`,
      organizationId: ORG_B,
      name: "B",
      accountId: "100000000002",
      region: "us-east-1",
      roleArn: "arn:aws:iam::100000000002:role/w",
      externalId: `${P}-ext-b`,
      webhookSecret: SECRET_B,
      isVerified: true,
      createdAt: now,
      updatedAt: now,
    } as typeof awsAccount.$inferInsert)
    .onConflictDoUpdate({
      target: awsAccount.id,
      set: { webhookSecret: SECRET_B },
    });
  // A second AWS account in ORG_A, with its own secret.
  await db
    .insert(awsAccount)
    .values({
      id: `${P}-aws-a2`,
      organizationId: ORG_A,
      name: "A2",
      accountId: "100000000003",
      region: "us-east-1",
      roleArn: "arn:aws:iam::100000000003:role/w",
      externalId: `${P}-ext-a2`,
      webhookSecret: SECRET_A2,
      isVerified: true,
      createdAt: now,
      updatedAt: now,
    } as typeof awsAccount.$inferInsert)
    .onConflictDoUpdate({
      target: awsAccount.id,
      set: { webhookSecret: SECRET_A2 },
    });
  const policy = {
    maxPerHour: 20,
    maxPerDay: 100,
    allowedRecipients: [],
    allowedRecipientDomains: [],
  };
  const [a] = await db
    .insert(agent)
    .values({
      organizationId: ORG_A,
      name: "wh-bot",
      emailAddress: `wh-bot@${P}.example.com`,
      domain: `${P}.example.com`,
      awsAccountId: `${P}-aws-a`,
      policy,
    })
    .returning();
  agentId = a.id;
  const [killed] = await db
    .insert(agent)
    .values({
      organizationId: ORG_A,
      name: "wh-killed",
      emailAddress: KILLED_ADDRESS,
      domain: `${P}.example.com`,
      awsAccountId: `${P}-aws-a`,
      status: "KILLED",
      policy,
    })
    .returning();
  killedAgentId = killed.id;
});

beforeEach(async () => {
  await db
    .delete(agentApprovalQueue)
    .where(inArray(agentApprovalQueue.organizationId, [ORG_A, ORG_B]));
  await db
    .delete(notification)
    .where(inArray(notification.organizationId, [ORG_A, ORG_B]));
});

afterAll(async () => {
  await db
    .delete(agentApprovalQueue)
    .where(inArray(agentApprovalQueue.organizationId, [ORG_A, ORG_B]));
  await db
    .delete(notification)
    .where(inArray(notification.organizationId, [ORG_A, ORG_B]));
  await db.delete(agent).where(inArray(agent.organizationId, [ORG_A, ORG_B]));
  await db
    .delete(awsAccount)
    .where(inArray(awsAccount.organizationId, [ORG_A, ORG_B]));
  await db.delete(member).where(eq(member.id, `${P}-member`));
  await db.delete(organization).where(inArray(organization.id, [ORG_A, ORG_B]));
  await db.delete(user).where(eq(user.id, USER));
});

const payload = {
  from: `wh-bot@${P}.example.com`,
  to: "someone@external.com",
  subject: "Hi",
  html: "<p>hi</p>",
  text: "hi",
};

describe("POST /v1/agents/webhook", () => {
  it("valid key inserts a PENDING queue row + notification, org from awsAccount", async () => {
    const res = await app().handle(
      new Request("http://localhost/v1/agents/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Wraps-Agent-Key": SECRET_A,
        },
        body: JSON.stringify({
          agentId,
          event: "pending_approval",
          payload,
          reason: "recipient not on allowlist",
          // A malicious org id in the body must be ignored.
          organizationId: ORG_B,
        }),
      })
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.approvalId).toBeDefined();

    const rows = await db
      .select()
      .from(agentApprovalQueue)
      .where(eq(agentApprovalQueue.id, body.approvalId));
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("PENDING");
    expect(rows[0].organizationId).toBe(ORG_A); // from matched account, NOT body ORG_B
    expect(rows[0].agentId).toBe(agentId);
    expect(rows[0].reason).toBe("recipient not on allowlist");

    const notes = await db
      .select()
      .from(notification)
      .where(eq(notification.organizationId, ORG_A));
    expect(notes.length).toBeGreaterThan(0);
    expect(notes.some((n) => n.type === "agent.send_pending")).toBe(true);
    const pendingNote = notes.find((n) => n.type === "agent.send_pending");
    expect(pendingNote?.href).toBe(`/${P}-a/automations/agents/approvals`);

    // Nothing leaked into ORG_B.
    const orgBRows = await db
      .select()
      .from(agentApprovalQueue)
      .where(eq(agentApprovalQueue.organizationId, ORG_B));
    expect(orgBRows).toHaveLength(0);
  });

  it("event:blocked → no queue row, returns {approvalId:null}, notifies the org", async () => {
    const res = await app().handle(
      new Request("http://localhost/v1/agents/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Wraps-Agent-Key": SECRET_A,
        },
        body: JSON.stringify({
          agentId,
          event: "blocked",
          payload,
          reason: "kill switch is on",
        }),
      })
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.approvalId).toBeNull();

    // Blocked sends are a pure stop — nothing is queued for approval.
    const rows = await db
      .select()
      .from(agentApprovalQueue)
      .where(inArray(agentApprovalQueue.organizationId, [ORG_A, ORG_B]));
    expect(rows).toHaveLength(0);

    // But the operator still gets an audit-trail notification.
    const notes = await db
      .select()
      .from(notification)
      .where(eq(notification.organizationId, ORG_A));
    expect(notes.some((n) => n.type === "agent.send_blocked")).toBe(true);
    const blockedNote = notes.find((n) => n.type === "agent.send_blocked");
    expect(blockedNote?.href).toBe(`/${P}-a/automations/agents/approvals`);
    // Never the pending type for a blocked send.
    expect(notes.some((n) => n.type === "agent.send_pending")).toBe(false);
  });

  it("valid key + unknown agentId → 404, writes nothing", async () => {
    const res = await app().handle(
      new Request("http://localhost/v1/agents/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Wraps-Agent-Key": SECRET_A,
        },
        body: JSON.stringify({
          agentId: crypto.randomUUID(),
          event: "pending_approval",
          payload,
          reason: "x",
        }),
      })
    );

    expect(res.status).toBe(404);
    const rows = await db
      .select()
      .from(agentApprovalQueue)
      .where(inArray(agentApprovalQueue.organizationId, [ORG_A, ORG_B]));
    expect(rows).toHaveLength(0);
  });

  it("valid key for the WRONG org's account → 404 (agent not in matched org)", async () => {
    // SECRET_B matches ORG_B, but the agent belongs to ORG_A. The org is
    // resolved from the matched account, so ORG_A's agent is invisible → 404.
    const res = await app().handle(
      new Request("http://localhost/v1/agents/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Wraps-Agent-Key": SECRET_B,
        },
        body: JSON.stringify({
          agentId,
          event: "pending_approval",
          payload,
          reason: "cross-org attempt",
        }),
      })
    );

    expect(res.status).toBe(404);
    const rows = await db
      .select()
      .from(agentApprovalQueue)
      .where(inArray(agentApprovalQueue.organizationId, [ORG_A, ORG_B]));
    expect(rows).toHaveLength(0);
  });

  it("invalid key → 401 and writes nothing", async () => {
    const res = await app().handle(
      new Request("http://localhost/v1/agents/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Wraps-Agent-Key": "totally-wrong-key",
        },
        body: JSON.stringify({
          agentId,
          event: "pending_approval",
          payload,
          reason: "x",
        }),
      })
    );

    expect(res.status).toBe(401);
    const rows = await db
      .select()
      .from(agentApprovalQueue)
      .where(inArray(agentApprovalQueue.organizationId, [ORG_A, ORG_B]));
    expect(rows).toHaveLength(0);
  });
});

describe("POST /v1/agents/webhook binds the request to the agent", () => {
  function post(
    secret: string,
    body: Record<string, unknown>
  ): Promise<Response> {
    return app().handle(
      new Request("http://localhost/v1/agents/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Wraps-Agent-Key": secret,
        },
        body: JSON.stringify(body),
      })
    );
  }

  async function writesInOrgA() {
    const rows = await db
      .select()
      .from(agentApprovalQueue)
      .where(eq(agentApprovalQueue.organizationId, ORG_A));
    const notes = await db
      .select()
      .from(notification)
      .where(eq(notification.organizationId, ORG_A));
    return { rows: rows.length, notes: notes.length };
  }

  it("refuses the secret of another AWS account in the same org with 404, and queues nothing", async () => {
    const res = await post(SECRET_A2, {
      agentId,
      event: "pending_approval",
      payload,
      reason: "recipient not on allowlist",
    });

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Agent not found" });
    expect(await writesInOrgA()).toEqual({ rows: 0, notes: 0 });
  });

  it("refuses a blocked event carrying another AWS account's secret with 404, and notifies no one", async () => {
    const res = await post(SECRET_A2, {
      agentId,
      event: "blocked",
      payload,
      reason: "kill switch is on",
    });

    expect(res.status).toBe(404);
    expect(await writesInOrgA()).toEqual({ rows: 0, notes: 0 });
  });

  it("refuses an agent that is not ACTIVE with 403, and queues nothing", async () => {
    const res = await post(SECRET_A, {
      agentId: killedAgentId,
      event: "pending_approval",
      payload: { ...payload, from: KILLED_ADDRESS },
      reason: "recipient not on allowlist",
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Agent is not active" });
    expect(await writesInOrgA()).toEqual({ rows: 0, notes: 0 });
  });

  it("refuses a sender other than the agent's own address with 400, and queues nothing", async () => {
    const res = await post(SECRET_A, {
      agentId,
      event: "pending_approval",
      payload: { ...payload, from: `someone-else@${P}.example.com` },
      reason: "recipient not on allowlist",
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "from must be the agent's own address",
    });
    expect(await writesInOrgA()).toEqual({ rows: 0, notes: 0 });
  });

  it("accepts the agent's own address in any letter case", async () => {
    const res = await post(SECRET_A, {
      agentId,
      event: "pending_approval",
      payload: { ...payload, from: payload.from.toUpperCase() },
      reason: "recipient not on allowlist",
    });

    expect(res.status).toBe(200);
    expect((await writesInOrgA()).rows).toBe(1);
  });
});

describe("POST /v1/agents/webhook with a webhook secret shared by several accounts", () => {
  // Two ORG_A accounts share SHARED, as CloudFormation-connected accounts of
  // one org do, with an agent on each. COLLIDE is held by an ORG_A account and
  // an ORG_B account; the ORG_A one has the lower id, so it is matched first.
  const SHARED = `${P}-shared-${"s".repeat(32)}`;
  const COLLIDE = `${P}-collide-${"c".repeat(32)}`;
  const SHARED_FIRST = `sh-first@${P}.example.com`;
  const SHARED_SECOND = `sh-second@${P}.example.com`;
  const COLLIDE_B = `co-b@${P}.example.com`;
  let sharedFirstAgentId: string;
  let sharedSecondAgentId: string;
  let collideBAgentId: string;

  beforeAll(async () => {
    const now = new Date();
    // Inserted in id order, so the sibling account comes first either way.
    const accounts = [
      [`${P}-aws-s1`, ORG_A, "100000000011", SHARED],
      [`${P}-aws-s2`, ORG_A, "100000000012", SHARED],
      [`${P}-aws-c1`, ORG_A, "100000000013", COLLIDE],
      [`${P}-aws-c2`, ORG_B, "100000000014", COLLIDE],
    ] as const;
    for (const [id, organizationId, accountId, webhookSecret] of accounts) {
      await db
        .insert(awsAccount)
        .values({
          id,
          organizationId,
          name: id,
          accountId,
          region: "us-east-1",
          roleArn: `arn:aws:iam::${accountId}:role/w`,
          externalId: `${id}-ext`,
          webhookSecret,
          isVerified: true,
          createdAt: now,
          updatedAt: now,
        } as typeof awsAccount.$inferInsert)
        .onConflictDoUpdate({ target: awsAccount.id, set: { webhookSecret } });
    }
    const policy = {
      maxPerHour: 20,
      maxPerDay: 100,
      allowedRecipients: [],
      allowedRecipientDomains: [],
    };
    const agents = await db
      .insert(agent)
      .values([
        {
          organizationId: ORG_A,
          name: "sh-first",
          emailAddress: SHARED_FIRST,
          domain: `${P}.example.com`,
          awsAccountId: `${P}-aws-s1`,
          policy,
        },
        {
          organizationId: ORG_A,
          name: "sh-second",
          emailAddress: SHARED_SECOND,
          domain: `${P}.example.com`,
          awsAccountId: `${P}-aws-s2`,
          policy,
        },
        {
          organizationId: ORG_B,
          name: "co-b",
          emailAddress: COLLIDE_B,
          domain: `${P}.example.com`,
          awsAccountId: `${P}-aws-c2`,
          policy,
        },
      ])
      .returning();
    const byAddress = new Map(agents.map((a) => [a.emailAddress, a.id]));
    sharedFirstAgentId = byAddress.get(SHARED_FIRST) as string;
    sharedSecondAgentId = byAddress.get(SHARED_SECOND) as string;
    collideBAgentId = byAddress.get(COLLIDE_B) as string;
  });

  function post(
    secret: string,
    agentIdToSend: string,
    from: string
  ): Promise<Response> {
    return app().handle(
      new Request("http://localhost/v1/agents/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Wraps-Agent-Key": secret,
        },
        body: JSON.stringify({
          agentId: agentIdToSend,
          event: "pending_approval",
          payload: { ...payload, from },
          reason: "recipient not on allowlist",
        }),
      })
    );
  }

  async function queuedAgentIds(organizationId: string) {
    const rows = await db
      .select()
      .from(agentApprovalQueue)
      .where(eq(agentApprovalQueue.organizationId, organizationId));
    return rows.map((r) => r.agentId).sort();
  }

  it("authenticates the agent on every account that holds the shared secret", async () => {
    const first = await post(SHARED, sharedFirstAgentId, SHARED_FIRST);
    const second = await post(SHARED, sharedSecondAgentId, SHARED_SECOND);

    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await queuedAgentIds(ORG_A)).toEqual(
      [sharedFirstAgentId, sharedSecondAgentId].sort()
    );
  });

  it("authorizes an org's own agent when its secret collides with another org's account", async () => {
    const res = await post(COLLIDE, collideBAgentId, COLLIDE_B);

    expect(res.status).toBe(200);
    expect(await queuedAgentIds(ORG_B)).toEqual([collideBAgentId]);
    expect(await queuedAgentIds(ORG_A)).toEqual([]);
  });

  it("refuses with 404 an agent on an account that does not hold the matched secret", async () => {
    // agentId runs on ORG_A's aws-a, which holds neither SHARED nor COLLIDE.
    for (const secret of [SHARED, COLLIDE]) {
      const res = await post(secret, agentId, payload.from);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "Agent not found" });
    }
    expect(await queuedAgentIds(ORG_A)).toEqual([]);
    expect(await queuedAgentIds(ORG_B)).toEqual([]);
  });

  it("refuses with 401 a key no account holds", async () => {
    const res = await post(`${SHARED}-not`, sharedSecondAgentId, SHARED_SECOND);

    expect(res.status).toBe(401);
    expect(await queuedAgentIds(ORG_A)).toEqual([]);
  });
});
