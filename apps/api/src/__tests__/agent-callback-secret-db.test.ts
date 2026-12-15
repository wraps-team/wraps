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

import {
  agent,
  agentApprovalQueue,
  awsAccount,
  db,
  notification,
} from "@wraps/db";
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
// Next Puts DynamoDB refuses: the item is not written.
let putRejections: Error[] = [];
// Next Puts whose item is written but whose response never arrives.
let putLostResponses: Error[] = [];
// Replaces the default "write, then acknowledge" for each Put while set.
let putHook:
  | ((input: PutInput, abortSignal?: AbortSignal) => Promise<void>)
  | null = null;

vi.mock("@aws-sdk/lib-dynamodb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@aws-sdk/lib-dynamodb")>()),
  DynamoDBDocumentClient: {
    from: () => ({
      send: async (
        cmd: { input: PutInput },
        options?: { abortSignal?: AbortSignal }
      ) => {
        const rejection = putRejections.shift();
        if (rejection) {
          throw rejection;
        }
        if (putHook) {
          await putHook(cmd.input, options?.abortSignal);
          return {};
        }
        puts.push(cmd.input);
        const lost = putLostResponses.shift();
        if (lost) {
          throw lost;
        }
        return {};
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
const { syncAgentPolicy } = await import("../services/agent-enforcer");

// ── Fixtures ─────────────────────────────────────────────────────────────────

const PREFIX = `agent-cbs-${crypto.randomUUID().slice(0, 8)}`;
const GRACE_EXPIRED_MS = 16 * 60 * 1000;
const SECOND_ACCOUNT_ID = `${PREFIX}-aws-second`;
const SECOND_ACCOUNT_NUMBER = `2${String(Date.now()).slice(-11)}`;
const SECOND_ACCOUNT_SECRET = `${PREFIX}-second-webhook-secret`;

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

async function policySync(agentId: string, awsAccountId = accountNumber) {
  const res = await api().handle(
    new Request(`http://localhost/v1/agents/${agentId}/policy-sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ awsAccountId }),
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

function configWrites(agentId: string): PutInput[] {
  return puts.filter((p) => p.Item?.pk === `CONFIG#${agentId}`);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  const now = new Date();
  await db
    .insert(awsAccount)
    .values({
      id: SECOND_ACCOUNT_ID,
      organizationId: ids.org,
      name: "Second AWS",
      accountId: SECOND_ACCOUNT_NUMBER,
      region: "us-east-1",
      roleArn: `arn:aws:iam::${SECOND_ACCOUNT_NUMBER}:role/wraps`,
      externalId: `${PREFIX}-ext-second`,
      webhookSecret: SECOND_ACCOUNT_SECRET,
      isVerified: true,
      createdAt: now,
      updatedAt: now,
    } as typeof awsAccount.$inferInsert)
    .onConflictDoNothing();
  // seedBaseOrg gives both orgs' accounts the same webhook secret. The webhook
  // takes the first account whose secret matches, in no set order, so the other
  // org's account could win and the agent lookup would 404. Real secrets are
  // random and unique; give the other org's account its own.
  await db
    .update(awsAccount)
    .set({ webhookSecret: `${PREFIX}-other-org-webhook-secret` })
    .where(
      and(
        eq(awsAccount.id, ids.otherAwsAccount),
        eq(awsAccount.organizationId, ids.otherOrg)
      )
    );
});

beforeEach(async () => {
  puts.length = 0;
  putRejections = [];
  putLostResponses = [];
  putHook = null;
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

  it("a CONFIG write that lands without a confirmed response still authenticates its secret", async () => {
    const id = await seedAgent("cbs-lost-response");
    putLostResponses = [
      Object.assign(new Error("socket hang up"), { name: "TimeoutError" }),
    ];

    expect((await patchPolicy(id)).syncStatus).toBe("failed");

    await expireGrace(id);
    expect(
      (await callback(configSecret(id), id, { name: "cbs-lost-response" }))
        .status
    ).toBe(200);
  });

  it("a failed DB write after the CONFIG write still accepts the new secret, and the sync counts as done", async () => {
    const id = await seedAgent("cbs-promote-fail");
    const realTransaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementation((async (
      fn: (tx: unknown) => Promise<unknown>
    ) =>
      realTransaction(async (tx) => {
        await fn(tx);
        throw new Error("connection terminated during commit");
      })) as typeof db.transaction);

    expect((await patchPolicy(id)).syncStatus).toBe("synced");

    vi.restoreAllMocks();
    await expireGrace(id);
    expect(
      (await callback(configSecret(id), id, { name: "cbs-promote-fail" }))
        .status
    ).toBe(200);
  });

  it("overlapping syncs leave the last written secret accepted after the grace window", async () => {
    const id = await seedAgent("cbs-race");
    // The first sync's write waits for the second sync's write to land (or
    // 2 s), and the second sync's write is acknowledged late. Unless the
    // first sync holds the agent through its write, the second sync writes
    // CONFIG first and settles last, recording a secret CONFIG no longer holds.
    let firstWriteReached: () => void = () => undefined;
    const firstWrite = new Promise<void>((resolve) => {
      firstWriteReached = resolve;
    });
    let secondWriteLanded: () => void = () => undefined;
    const secondWrite = new Promise<void>((resolve) => {
      secondWriteLanded = resolve;
    });
    let writes = 0;
    putHook = async (input) => {
      writes += 1;
      if (writes === 1) {
        firstWriteReached();
        await Promise.race([secondWrite, wait(2000)]);
        puts.push(input);
        return;
      }
      puts.push(input);
      secondWriteLanded();
      await wait(600);
    };

    const first = patchPolicy(id, 5);
    await firstWrite;
    const second = patchPolicy(id, 6);
    const results = await Promise.all([first, second]);
    expect(results.map((r) => r.syncStatus)).toEqual(["synced", "synced"]);

    await expireGrace(id);
    expect(
      (await callback(configSecret(id), id, { name: "cbs-race" })).status
    ).toBe(200);
  });

  it("a sync that a later sync has already settled skips its CONFIG write", async () => {
    const id = await seedAgent("cbs-superseded");
    // Hold the first sync after it recorded its secret, until the second sync
    // (which recorded its secret later) has written CONFIG and settled.
    const realTransaction = db.transaction.bind(db);
    let firstReached: () => void = () => undefined;
    const firstHeld = new Promise<void>((resolve) => {
      firstReached = resolve;
    });
    let secondDone: () => void = () => undefined;
    const secondSettled = new Promise<void>((resolve) => {
      secondDone = resolve;
    });
    vi.spyOn(db, "transaction")
      .mockImplementationOnce((async (
        fn: (tx: unknown) => Promise<unknown>
      ) => {
        firstReached();
        await secondSettled;
        return realTransaction(fn as never);
      }) as typeof db.transaction)
      .mockImplementationOnce((async (
        fn: (tx: unknown) => Promise<unknown>
      ) => {
        try {
          return await realTransaction(fn as never);
        } finally {
          secondDone();
        }
      }) as typeof db.transaction);

    const first = patchPolicy(id, 5);
    await firstHeld;
    const second = patchPolicy(id, 6);
    const results = await Promise.all([first, second]);

    expect(results.map((r) => r.syncStatus)).toEqual(["synced", "synced"]);
    expect(configWrites(id)).toHaveLength(1);
    expect(configWrites(id)[0].Item?.policy).toMatchObject({ maxPerHour: 6 });
    await expireGrace(id);
    expect(
      (await callback(configSecret(id), id, { name: "cbs-superseded" })).status
    ).toBe(200);
  });
});

describe("moving an agent to another AWS account", () => {
  it("stops accepting secrets written into the old account and lets the new account's enforcer start over", async () => {
    const id = await seedAgent("cbs-move");
    await patchPolicy(id);
    const oldAccountSecret = configSecret(id);
    expect(
      (await callback(oldAccountSecret, id, { name: "cbs-move" })).status
    ).toBe(200);

    expect((await policySync(id, SECOND_ACCOUNT_NUMBER)).syncStatus).toBe(
      "synced"
    );
    const newAccountSecret = configSecret(id);

    // The new account's enforcer has not used its own secret yet, so its
    // account secret still authenticates.
    expect(
      (await callback(SECOND_ACCOUNT_SECRET, id, { name: "cbs-move" })).status
    ).toBe(200);
    // Inside the grace window, the old account's secret no longer does.
    expect(
      (await callback(oldAccountSecret, id, { name: "cbs-move" })).status
    ).toBe(401);
    expect(
      (await callback(newAccountSecret, id, { name: "cbs-move" })).status
    ).toBe(200);
  });

  it("clears every secret of the old account, even when the move's first CONFIG write fails", async () => {
    const id = await seedAgent("cbs-move-fail");
    await patchPolicy(id, 5);
    const previous = configSecret(id);
    await patchPolicy(id, 6);
    const current = configSecret(id);
    putLostResponses = [
      Object.assign(new Error("socket hang up"), { name: "TimeoutError" }),
    ];
    await patchPolicy(id, 7);
    const pending = configSecret(id);
    // The old account's secrets all authenticate before the move.
    for (const secret of [previous, current, pending]) {
      expect(
        (await callback(secret, id, { name: "cbs-move-fail" })).status
      ).toBe(200);
    }

    putRejections = [
      Object.assign(new Error("Requested resource not found"), {
        name: "ResourceNotFoundException",
      }),
    ];
    expect((await policySync(id, SECOND_ACCOUNT_NUMBER)).syncStatus).toBe(
      "failed"
    );

    for (const secret of [previous, current, pending]) {
      expect(
        (await callback(secret, id, { name: "cbs-move-fail" })).status
      ).toBe(401);
    }
    expect(
      (await callback(SECOND_ACCOUNT_SECRET, id, { name: "cbs-move-fail" }))
        .status
    ).toBe(200);
  });

  it("a sync of the agent as it was before the move makes no CONFIG write", async () => {
    const id = await seedAgent("cbs-move-stale");
    await patchPolicy(id);
    const [beforeMove] = await db
      .select()
      .from(agent)
      .where(and(eq(agent.id, id), eq(agent.organizationId, ids.org)));
    await policySync(id, SECOND_ACCOUNT_NUMBER);
    const newAccountSecret = configSecret(id);
    const writesAfterMove = configWrites(id).length;

    await syncAgentPolicy(beforeMove);

    expect(configWrites(id)).toHaveLength(writesAfterMove);
    await expireGrace(id);
    // The new account's account secret first: the agent's own secret, once
    // used, would refuse it.
    expect(
      (await callback(SECOND_ACCOUNT_SECRET, id, { name: "cbs-move-stale" }))
        .status
    ).toBe(200);
    expect(
      (await callback(newAccountSecret, id, { name: "cbs-move-stale" })).status
    ).toBe(200);
  });
});

describe("a CONFIG write that hangs", () => {
  it("fails the sync within its budget and frees the agent for a kill", async () => {
    const id = await seedAgent("cbs-hang");
    let hangReached: () => void = () => undefined;
    const hanging = new Promise<void>((resolve) => {
      hangReached = resolve;
    });
    let writes = 0;
    putHook = (input, abortSignal) => {
      writes += 1;
      if (writes > 1) {
        puts.push(input);
        return Promise.resolve();
      }
      hangReached();
      // Never answers; only the caller's abort ends it.
      return new Promise<void>((_, reject) => {
        abortSignal?.addEventListener("abort", () =>
          reject(
            Object.assign(new Error("Request aborted"), { name: "AbortError" })
          )
        );
      });
    };

    const patch = patchPolicy(id, 5);
    await hanging;
    const killed = await kill(id);
    const patched = await patch;

    expect(patched.syncStatus).toBe("failed");
    expect(killed.syncStatus).toBe("synced");
    expect(configWrites(id).at(-1)?.Item?.killed).toBe(true);
  }, 30_000);
});
