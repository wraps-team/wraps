/**
 * Agent callback secret (real DB, AWS mocked at the SDK level)
 *
 * An agent approval callback proves it comes from that agent's enforcer with a
 * secret only that agent holds. Every policy sync (policy-sync, PATCH policy,
 * kill) mints a fresh secret and writes it into the agent's CONFIG item; the
 * webhook accepts it for that agent, keeps the previous one for a short grace
 * window, and once the agent has used its own secret it no longer accepts the
 * account webhook secret for that agent.
 *
 * The tests observe the two boundaries a customer's enforcer sees: the CONFIG
 * item written to DynamoDB and the webhook's answer to a callback.
 */

import { agent, agentApprovalQueue, db, notification } from "@wraps/db";
import { and, eq, inArray } from "drizzle-orm";
import { Elysia } from "elysia";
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

import {
  cleanupBaseOrg,
  seedBaseOrg,
} from "../(ee)/__tests__/fixtures/real-db";

// ── AWS boundary mocks ───────────────────────────────────────────────────────

type PutInput = { TableName?: string; Item?: Record<string, unknown> };

const puts: PutInput[] = [];
let putRejections: Error[] = [];
// Delays (ms) before the next Puts are acknowledged; the item is written
// (recorded in `puts`) at once, as DynamoDB applies it before it answers.
let putAckDelays: number[] = [];

vi.mock("@aws-sdk/lib-dynamodb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@aws-sdk/lib-dynamodb")>()),
  DynamoDBDocumentClient: {
    from: () => ({
      send: (cmd: { input: PutInput }) => {
        const rejection = putRejections.shift();
        if (rejection) {
          return Promise.reject(rejection);
        }
        puts.push(cmd.input);
        const delay = putAckDelays.shift();
        return delay
          ? new Promise((resolve) => setTimeout(() => resolve({}), delay))
          : Promise.resolve({});
      },
    }),
  },
  PutCommand: class {
    input: unknown;
    constructor(input: unknown) {
      this.input = input;
    }
  },
}));

vi.mock("@aws-sdk/client-sts", () => ({
  STSClient: class {
    send = vi.fn().mockResolvedValue({
      Credentials: {
        AccessKeyId: "AKIATEST",
        SecretAccessKey: "secret",
        SessionToken: "token",
        Expiration: new Date(Date.now() + 3_600_000),
      },
    });
  },
  AssumeRoleCommand: class {
    input: unknown;
    constructor(input: unknown) {
      this.input = input;
    }
  },
}));

// Import AFTER mocks so the enforcer service picks up the mocked clients.
const { agentsRoutes } = await import("../routes/agents");
const { agentsWebhookRoutes } = await import("../routes/agents-webhook");
const { log } = await import("../lib/logger");

// ── Fixtures ─────────────────────────────────────────────────────────────────

const PREFIX = `agent-cbs-${crypto.randomUUID().slice(0, 8)}`;
const GRACE_EXPIRED_MS = 16 * 60 * 1000;

let ids: Awaited<ReturnType<typeof seedBaseOrg>>["ids"];
let accountSecret: string;
let accountNumber: string;

const policy = {
  maxPerHour: 20,
  maxPerDay: 100,
  allowedRecipients: [],
  allowedRecipientDomains: [],
};

function api() {
  return new Elysia()
    .derive(() => ({
      auth: {
        apiKeyId: null,
        organizationId: ids.org,
        userId: ids.user,
        planId: "pro",
      },
    }))
    .use(agentsRoutes);
}

function addressOf(name: string) {
  return `${name}@${PREFIX}.example.com`;
}

async function seedAgent(
  name: string,
  opts: { linked?: boolean } = {}
): Promise<string> {
  const [row] = await db
    .insert(agent)
    .values({
      organizationId: ids.org,
      name,
      emailAddress: addressOf(name),
      domain: `${PREFIX}.example.com`,
      policy,
      awsAccountId: opts.linked === false ? null : ids.awsAccount,
    })
    .returning();
  return row.id;
}

async function patchPolicy(agentId: string, maxPerHour = 5) {
  const res = await api().handle(
    new Request(`http://localhost/v1/agents/${agentId}/policy`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...policy, maxPerHour }),
    })
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { syncStatus: string; warning?: string };
}

async function policySync(agentId: string) {
  const res = await api().handle(
    new Request(`http://localhost/v1/agents/${agentId}/policy-sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ awsAccountId: accountNumber }),
    })
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { syncStatus: string };
}

async function kill(agentId: string) {
  const res = await api().handle(
    new Request(`http://localhost/v1/agents/${agentId}/kill`, {
      method: "POST",
    })
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { syncStatus: string };
}

/** The callback secret in the last CONFIG item written for `agentId`. */
function configSecret(agentId: string): string {
  const item = [...puts]
    .reverse()
    .find((p) => p.Item?.pk === `CONFIG#${agentId}`)?.Item;
  expect(item?.callbackSecret).toEqual(expect.any(String));
  return item?.callbackSecret as string;
}

function callback(
  key: string,
  agentId: string,
  overrides: { from?: string; name?: string } = {}
): Promise<Response> {
  return new Elysia().use(agentsWebhookRoutes).handle(
    new Request("http://localhost/v1/agents/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Wraps-Agent-Key": key,
      },
      body: JSON.stringify({
        agentId,
        event: "pending_approval",
        payload: {
          from: overrides.from ?? addressOf(overrides.name ?? ""),
          to: "someone@external.com",
          subject: "Hi",
          text: "hi",
        },
        reason: "recipient not on allowlist",
      }),
    })
  );
}

/** Move the agent's last rotation past the grace window. */
async function expireGrace(agentId: string) {
  await db
    .update(agent)
    .set({ callbackSecretRotatedAt: new Date(Date.now() - GRACE_EXPIRED_MS) })
    .where(and(eq(agent.id, agentId), eq(agent.organizationId, ids.org)));
}

async function queuedFor(agentId: string) {
  return db
    .select()
    .from(agentApprovalQueue)
    .where(
      and(
        eq(agentApprovalQueue.agentId, agentId),
        eq(agentApprovalQueue.organizationId, ids.org)
      )
    );
}

beforeAll(async () => {
  const fixture = await seedBaseOrg(PREFIX);
  ids = fixture.ids;
  accountSecret = fixture.secret;
  accountNumber = fixture.accountNumber;
});

beforeEach(async () => {
  puts.length = 0;
  putRejections = [];
  putAckDelays = [];
  await db
    .delete(agentApprovalQueue)
    .where(inArray(agentApprovalQueue.organizationId, [ids.org, ids.otherOrg]));
  await db
    .delete(agent)
    .where(inArray(agent.organizationId, [ids.org, ids.otherOrg]));
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db
    .delete(agentApprovalQueue)
    .where(inArray(agentApprovalQueue.organizationId, [ids.org, ids.otherOrg]));
  await db
    .delete(notification)
    .where(inArray(notification.organizationId, [ids.org, ids.otherOrg]));
  await db
    .delete(agent)
    .where(inArray(agent.organizationId, [ids.org, ids.otherOrg]));
  await cleanupBaseOrg(PREFIX);
});

// ── Every sync path hands the enforcer a secret the webhook accepts ─────────

describe("each policy sync writes a callback secret the webhook accepts for that agent", () => {
  it("policy-sync: the CONFIG secret queues an approval for the agent", async () => {
    const id = await seedAgent("cbs-sync", { linked: false });
    expect((await policySync(id)).syncStatus).toBe("synced");

    const res = await callback(configSecret(id), id, { name: "cbs-sync" });

    expect(res.status).toBe(200);
    const body = await res.json();
    const rows = await queuedFor(id);
    expect(rows.map((r) => r.id)).toEqual([body.approvalId]);
  });

  it("PATCH policy: the CONFIG secret queues an approval for the agent", async () => {
    const id = await seedAgent("cbs-patch");
    expect((await patchPolicy(id)).syncStatus).toBe("synced");

    const res = await callback(configSecret(id), id, { name: "cbs-patch" });

    expect(res.status).toBe(200);
    expect(await queuedFor(id)).toHaveLength(1);
  });

  it("kill: the CONFIG secret authenticates, and the killed agent is refused as not active", async () => {
    const id = await seedAgent("cbs-kill");
    expect((await kill(id)).syncStatus).toBe("synced");

    const res = await callback(configSecret(id), id, { name: "cbs-kill" });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Agent is not active" });
    expect(await queuedFor(id)).toHaveLength(0);
  });

  it("writes a different secret into each agent's CONFIG item", async () => {
    const a = await seedAgent("cbs-a");
    const b = await seedAgent("cbs-b");
    await patchPolicy(a);
    await patchPolicy(b);

    expect(configSecret(a)).not.toBe(configSecret(b));
  });
});

// ── The secret is bound to its agent ────────────────────────────────────────

describe("an agent's callback secret authenticates only that agent", () => {
  it("refuses another agent's secret with 401, and queues nothing", async () => {
    const a = await seedAgent("cbs-own-a");
    const b = await seedAgent("cbs-own-b");
    await patchPolicy(a);

    const res = await callback(configSecret(a), b, { name: "cbs-own-b" });

    expect(res.status).toBe(401);
    expect(await queuedFor(b)).toHaveLength(0);
  });

  it("still requires the agent's own sender address", async () => {
    const id = await seedAgent("cbs-from");
    await patchPolicy(id);

    const res = await callback(configSecret(id), id, {
      from: addressOf("someone-else"),
    });

    expect(res.status).toBe(400);
    expect(await queuedFor(id)).toHaveLength(0);
  });
});

// ── Dual-accept and the ratchet ─────────────────────────────────────────────

describe("the account webhook secret, until the agent uses its own", () => {
  it("still accepts the account secret for an agent that has never used its own, and logs it per agent", async () => {
    const id = await seedAgent("cbs-legacy");
    const warn = vi.spyOn(log, "warn");

    const res = await callback(accountSecret, id, { name: "cbs-legacy" });

    expect(res.status).toBe(200);
    expect(await queuedFor(id)).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(
      "agent_legacy_callback",
      expect.objectContaining({ agentId: id })
    );
  });

  it("refuses the account secret with 401 once the agent has used its own secret", async () => {
    const id = await seedAgent("cbs-ratchet");
    await patchPolicy(id);
    expect(
      (await callback(configSecret(id), id, { name: "cbs-ratchet" })).status
    ).toBe(200);

    const res = await callback(accountSecret, id, { name: "cbs-ratchet" });

    expect(res.status).toBe(401);
    expect(await queuedFor(id)).toHaveLength(1);
  });

  it("keeps accepting the account secret for other agents in the same account", async () => {
    const ratcheted = await seedAgent("cbs-r1");
    const other = await seedAgent("cbs-r2");
    await patchPolicy(ratcheted);
    await callback(configSecret(ratcheted), ratcheted, { name: "cbs-r1" });

    const res = await callback(accountSecret, other, { name: "cbs-r2" });

    expect(res.status).toBe(200);
  });
});

// ── Rotation grace window ───────────────────────────────────────────────────

describe("the previous secret after a rotation", () => {
  it("is accepted inside the grace window", async () => {
    const id = await seedAgent("cbs-grace");
    await patchPolicy(id, 5);
    const first = configSecret(id);
    await patchPolicy(id, 6);
    expect(configSecret(id)).not.toBe(first);

    const res = await callback(first, id, { name: "cbs-grace" });

    expect(res.status).toBe(200);
  });

  it("is refused after the grace window, while the current secret still works", async () => {
    const id = await seedAgent("cbs-grace-end");
    await patchPolicy(id, 5);
    const first = configSecret(id);
    await patchPolicy(id, 6);
    const current = configSecret(id);
    await expireGrace(id);

    expect((await callback(first, id, { name: "cbs-grace-end" })).status).toBe(
      401
    );
    expect(
      (await callback(current, id, { name: "cbs-grace-end" })).status
    ).toBe(200);
  });
});

// ── Dynamo and the DB stay in agreement ─────────────────────────────────────

describe("the secret Wraps accepts matches the one in the CONFIG item", () => {
  it("a failed Put leaves the current secret valid and reports the sync as failed", async () => {
    const id = await seedAgent("cbs-put-fail");
    await patchPolicy(id, 5);
    const current = configSecret(id);
    const putsBefore = puts.length;

    putRejections = [
      Object.assign(new Error("Requested resource not found"), {
        name: "ResourceNotFoundException",
      }),
    ];
    expect((await patchPolicy(id, 6)).syncStatus).toBe("failed");
    expect(puts).toHaveLength(putsBefore);

    await expireGrace(id);
    expect((await callback(current, id, { name: "cbs-put-fail" })).status).toBe(
      200
    );
  });

  it("a DB failure after a successful Put re-runs the sync, so the last written secret is the accepted one", async () => {
    const id = await seedAgent("cbs-commit-fail");
    const realTransaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementationOnce((async (
      fn: (tx: unknown) => Promise<unknown>
    ) =>
      realTransaction(async (tx) => {
        await fn(tx);
        throw new Error("connection terminated during commit");
      })) as typeof db.transaction);

    expect((await patchPolicy(id)).syncStatus).toBe("synced");

    await expireGrace(id);
    expect(
      (await callback(configSecret(id), id, { name: "cbs-commit-fail" })).status
    ).toBe(200);
  });

  it("reports the sync as failed and logs the agent when the re-run fails too", async () => {
    const id = await seedAgent("cbs-commit-fail-twice");
    const realTransaction = db.transaction.bind(db);
    const failingCommit = (async (fn: (tx: unknown) => Promise<unknown>) =>
      realTransaction(async (tx) => {
        await fn(tx);
        throw new Error("connection terminated during commit");
      })) as typeof db.transaction;
    vi.spyOn(db, "transaction")
      .mockImplementationOnce(failingCommit)
      .mockImplementationOnce(failingCommit);
    const error = vi.spyOn(log, "error");

    const body = await patchPolicy(id);

    expect(body.syncStatus).toBe("failed");
    expect(body.warning).toEqual(expect.any(String));
    expect(error).toHaveBeenCalledWith(
      "agent_callback_secret_unrecorded",
      expect.anything(),
      expect.objectContaining({ agentId: id })
    );
  });

  it("overlapping syncs leave the last written secret accepted after the grace window", async () => {
    const id = await seedAgent("cbs-race");
    // The first sync's Put lands first but is acknowledged late, so an
    // unserialized second sync would record its hash before the first does.
    putAckDelays = [300];

    const results = await Promise.all([patchPolicy(id, 5), patchPolicy(id, 6)]);
    expect(results.map((r) => r.syncStatus)).toEqual(["synced", "synced"]);

    await expireGrace(id);
    expect(
      (await callback(configSecret(id), id, { name: "cbs-race" })).status
    ).toBe(200);
  });
});
