/**
 * Agent secret sync tool (real DB, AWS mocked at the SDK level)
 *
 * The operator tool syncs every ACTIVE agent that has a linked AWS account, so
 * each enforcer gets the agent's own callback secret. It is a dry run unless
 * `--apply`, keeps going after one agent fails, and never prints a secret, a
 * hash, a credential or the database URL.
 *
 * Apply runs always pass `--org`: other test files share this database, and an
 * unfiltered apply would rotate their agents' secrets.
 */

import { type Agent, agent, db } from "@wraps/db";
import { DrizzleQueryError, inArray } from "drizzle-orm";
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

// ── AWS boundary mocks ───────────────────────────────────────────────────────

type PutInput = { TableName?: string; Item?: Record<string, unknown> };

const puts: PutInput[] = [];
const stsCalls: unknown[] = [];
// Next Puts DynamoDB refuses: the item is not written.
let putRejections: Error[] = [];

const FAKE_ACCESS_KEY = "AKIAAGENTSYNCTESTKEY";
const FAKE_SECRET_KEY = "agent-sync-test-secret-access-key";
const FAKE_SESSION_TOKEN = "agent-sync-test-session-token";

vi.mock("@aws-sdk/lib-dynamodb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@aws-sdk/lib-dynamodb")>()),
  DynamoDBDocumentClient: {
    from: () => ({
      send: async (cmd: { input: PutInput }) => {
        const rejection = putRejections.shift();
        if (rejection) {
          throw rejection;
        }
        puts.push(cmd.input);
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
    send = async (cmd: unknown) => {
      stsCalls.push(cmd);
      return {
        Credentials: {
          AccessKeyId: FAKE_ACCESS_KEY,
          SecretAccessKey: FAKE_SECRET_KEY,
          SessionToken: FAKE_SESSION_TOKEN,
          Expiration: new Date(Date.now() + 3_600_000),
        },
      };
    };
  },
  AssumeRoleCommand: class {
    input: unknown;
    constructor(input: unknown) {
      this.input = input;
    }
  },
}));

// Import AFTER mocks so the enforcer service picks up the mocked clients.
const { runAgentSecretSync } = await import("../scripts/agent-secret-sync");

// ── Fixtures ─────────────────────────────────────────────────────────────────

const PREFIX = `agent-sync-${crypto.randomUUID().slice(0, 8)}`;

let ids: Awaited<ReturnType<typeof seedBaseOrg>>["ids"];
let seeded: {
  first: string;
  second: string;
  unlinked: string;
  killed: string;
  otherOrg: string;
};

const policy = {
  maxPerHour: 20,
  maxPerDay: 100,
  allowedRecipients: [],
  allowedRecipientDomains: [],
};

async function seedAgent(
  name: string,
  opts: {
    org?: string;
    awsAccountId?: string | null;
    status?: "ACTIVE" | "KILLED";
  } = {}
): Promise<string> {
  const [row] = await db
    .insert(agent)
    .values({
      organizationId: opts.org ?? ids.org,
      name,
      emailAddress: `${name}@${PREFIX}.example.com`,
      domain: `${PREFIX}.example.com`,
      policy,
      status: opts.status ?? "ACTIVE",
      awsAccountId:
        opts.awsAccountId === undefined ? ids.awsAccount : opts.awsAccountId,
    })
    .returning();
  return row.id;
}

function myAgents(): Promise<Agent[]> {
  return db
    .select()
    .from(agent)
    .where(inArray(agent.organizationId, [ids.org, ids.otherOrg]));
}

/** Everything the tool printed: its own lines plus raw stdout and stderr. */
async function run(
  argv: string[],
  sync?: (row: Agent) => Promise<void>
): Promise<{ code: number; lines: string[]; printed: string }> {
  const lines: string[] = [];
  const raw: string[] = [];
  const capture =
    (stream: NodeJS.WriteStream) =>
    (chunk: unknown, ...rest: unknown[]): boolean => {
      raw.push(String(chunk));
      const callback = rest.find((arg) => typeof arg === "function") as
        | (() => void)
        | undefined;
      callback?.();
      return stream === process.stdout || stream === process.stderr;
    };
  const stdout = vi
    .spyOn(process.stdout, "write")
    .mockImplementation(capture(process.stdout) as typeof process.stdout.write);
  const stderr = vi
    .spyOn(process.stderr, "write")
    .mockImplementation(capture(process.stderr) as typeof process.stderr.write);
  let code: number;
  try {
    code = await runAgentSecretSync(argv, {
      sync,
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
    });
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
  return { code, lines, printed: [...lines, ...raw].join("\n") };
}

function lineFor(lines: string[], agentId: string): string | undefined {
  return lines.find((line) => line.includes(agentId));
}

/** Every value the output must never contain, read from where it lives. */
async function forbiddenValues(): Promise<string[]> {
  const values: string[] = [
    FAKE_ACCESS_KEY,
    FAKE_SECRET_KEY,
    FAKE_SESSION_TOKEN,
  ];
  if (process.env.DATABASE_URL) {
    values.push(process.env.DATABASE_URL);
  }
  for (const row of await myAgents()) {
    for (const hash of [
      row.callbackSecretHash,
      row.callbackSecretPrevHash,
      ...(row.callbackSecretPendingHashes ?? []),
    ]) {
      if (hash) {
        values.push(hash);
      }
    }
  }
  for (const put of puts) {
    if (typeof put.Item?.callbackSecret === "string") {
      values.push(put.Item.callbackSecret);
    }
  }
  for (const call of stsCalls) {
    const externalId = (call as { input?: { ExternalId?: unknown } }).input
      ?.ExternalId;
    if (typeof externalId === "string") {
      values.push(externalId);
    }
  }
  return values;
}

beforeAll(async () => {
  const fixture = await seedBaseOrg(PREFIX);
  ids = fixture.ids;
});

beforeEach(async () => {
  puts.length = 0;
  putRejections = [];
  await db
    .delete(agent)
    .where(inArray(agent.organizationId, [ids.org, ids.otherOrg]));
  seeded = {
    first: await seedAgent("first"),
    second: await seedAgent("second"),
    unlinked: await seedAgent("unlinked", { awsAccountId: null }),
    killed: await seedAgent("killed", { status: "KILLED" }),
    otherOrg: await seedAgent("other", {
      org: ids.otherOrg,
      awsAccountId: ids.otherAwsAccount,
    }),
  };
});

afterAll(async () => {
  await db
    .delete(agent)
    .where(inArray(agent.organizationId, [ids.org, ids.otherOrg]));
  await cleanupBaseOrg(PREFIX);
});

// ── Dry run ──────────────────────────────────────────────────────────────────
// These run first: getCredentials caches credentials, so the "no STS call"
// assertion only means something before any apply run in this file.

describe("a dry run lists the agents it would sync and writes nothing", () => {
  it("lists every ACTIVE agent with an AWS account, in each org, and nothing else", async () => {
    const { code, lines } = await run([]);

    expect(code).toBe(0);
    expect(lineFor(lines, seeded.first)).toBe(
      `${ids.org}  ${seeded.first}  account ${ids.awsAccount}  would sync`
    );
    expect(lineFor(lines, seeded.second)).toBe(
      `${ids.org}  ${seeded.second}  account ${ids.awsAccount}  would sync`
    );
    expect(lineFor(lines, seeded.otherOrg)).toBe(
      `${ids.otherOrg}  ${seeded.otherOrg}  account ${ids.otherAwsAccount}  would sync`
    );
    expect(lineFor(lines, seeded.unlinked)).toBeUndefined();
    expect(lineFor(lines, seeded.killed)).toBeUndefined();

    expect(puts).toEqual([]);
    expect(stsCalls).toEqual([]);
    for (const row of await myAgents()) {
      expect(row.callbackSecretHash).toBeNull();
      expect(row.callbackSecretPendingHashes).toBeNull();
    }
  });

  it("counts only the filtered org's agents", async () => {
    const { code, lines } = await run(["--org", ids.org]);

    expect(code).toBe(0);
    expect(lines).toEqual([
      ...[seeded.first, seeded.second]
        .sort()
        .map(
          (id) => `${ids.org}  ${id}  account ${ids.awsAccount}  would sync`
        ),
      "Total: 2 would sync (dry run; pass --apply to sync)",
    ]);
    expect(puts).toEqual([]);
  });

  it("with --agent and no --org, finds that agent in its own org", async () => {
    const { code, lines } = await run(["--agent", seeded.otherOrg]);

    expect(code).toBe(0);
    expect(lines).toEqual([
      `${ids.otherOrg}  ${seeded.otherOrg}  account ${ids.otherAwsAccount}  would sync`,
      "Total: 1 would sync (dry run; pass --apply to sync)",
    ]);
  });

  it("exits 1 when --agent matches no ACTIVE agent with an AWS account", async () => {
    const sync = vi.fn(async () => undefined);

    const { code, lines } = await run(
      ["--apply", "--agent", seeded.killed],
      sync
    );

    expect(code).toBe(1);
    expect(lines).toEqual([
      `No ACTIVE agent with a linked AWS account matches --agent ${seeded.killed}`,
    ]);
    expect(sync).not.toHaveBeenCalled();
  });
});

// ── Apply ────────────────────────────────────────────────────────────────────

describe("--apply syncs each agent and keeps going after a failure", () => {
  it("syncs the rest after one agent fails, reports both, and exits non-zero", async () => {
    putRejections = [
      Object.assign(new Error("Requested resource not found"), {
        name: "ResourceNotFoundException",
      }),
    ];

    const { code, lines, printed } = await run(["--apply", "--org", ids.org]);

    expect(code).toBe(1);
    const [failedId, syncedId] = [seeded.first, seeded.second].sort();
    expect(lines).toEqual([
      `${ids.org}  ${failedId}  failed: ResourceNotFoundException: Requested resource not found`,
      `${ids.org}  ${syncedId}  synced`,
      "Total: 1 synced, 1 failed",
    ]);

    const rows = new Map((await myAgents()).map((row) => [row.id, row]));
    expect(rows.get(syncedId)?.callbackSecretHash).toEqual(expect.any(String));
    expect(rows.get(failedId)?.callbackSecretHash).toBeNull();
    // Out of scope: the unlinked, killed and other-org agents are untouched.
    for (const id of [seeded.unlinked, seeded.killed, seeded.otherOrg]) {
      expect(rows.get(id)?.callbackSecretPendingHashes).toBeNull();
    }
    expect(puts.map((put) => put.Item?.pk)).toEqual([`CONFIG#${syncedId}`]);

    // The synced agent's hash, the failed one's pending hash, the secret
    // written to CONFIG, the role credentials, the role's ExternalId and the
    // DB URL all exist now (3 credentials, 1 URL, 1 hash, 1 pending hash,
    // 1 secret, 1 ExternalId); none is printed.
    const forbidden = await forbiddenValues();
    expect(forbidden).toHaveLength(8);
    for (const value of forbidden) {
      expect(printed).not.toContain(value);
    }
  });

  it("with --agent, syncs only that agent", async () => {
    const { code, lines } = await run([
      "--apply",
      "--org",
      ids.org,
      "--agent",
      seeded.second,
    ]);

    expect(code).toBe(0);
    expect(lines).toEqual([
      `${ids.org}  ${seeded.second}  synced`,
      "Total: 1 synced, 0 failed",
    ]);
    expect(puts.map((put) => put.Item?.pk)).toEqual([
      `CONFIG#${seeded.second}`,
    ]);
  });

  it("prints a query error's class without the hash bound into its parameters", async () => {
    const hash = "a".repeat(64);
    const cause = Object.assign(new Error('relation "agent" does not exist'), {
      name: "DatabaseError",
      code: "42P01",
    });

    const { code, lines, printed } = await run(
      ["--apply", "--org", ids.org, "--agent", seeded.first],
      async () => {
        throw new DrizzleQueryError(
          'update "agent" set "callback_secret_pending_hashes" = array_append(coalesce("agent"."callback_secret_pending_hashes", \'{}\'::text[]), $1)',
          [hash, seeded.first, ids.org],
          cause
        );
      }
    );

    expect(code).toBe(1);
    expect(lines).toEqual([
      `${ids.org}  ${seeded.first}  failed: DrizzleQueryError: query failed (DatabaseError code 42P01)`,
      "Total: 0 synced, 1 failed",
    ]);
    expect(printed).not.toContain(hash);
  });

  it("stops with exit 1 and no query parameters when listing the agents fails", async () => {
    const param = "b".repeat(64);
    const cause = Object.assign(new Error("terminating connection"), {
      name: "DatabaseError",
      code: "57P01",
    });
    const listing = vi.spyOn(db, "selectDistinct").mockImplementation(() => {
      throw new DrizzleQueryError(
        'select distinct "organization_id" from "agent" where "agent"."id" = $1',
        [param],
        cause
      );
    });

    // A stub, so that if the spy ever stops firing this fails instead of
    // rotating other test files' agents.
    const sync = vi.fn(async () => undefined);

    let result: Awaited<ReturnType<typeof run>>;
    try {
      result = await run(["--apply"], sync);
    } finally {
      listing.mockRestore();
    }

    expect(result.code).toBe(1);
    expect(result.lines).toEqual([
      "Could not list agents: DrizzleQueryError: query failed (DatabaseError code 57P01)",
      "Stopped: 0 listed, 0 synced, 0 failed",
    ]);
    expect(result.printed).not.toContain(param);
    expect(sync).not.toHaveBeenCalled();
    expect(puts).toEqual([]);
  });

  it.each([
    { argv: ["--apply", "--org", ""], flag: "--org" },
    { argv: ["--apply", "--org="], flag: "--org" },
    { argv: ["--apply", "--org", "   "], flag: "--org" },
    { argv: ["--apply", "--agent", ""], flag: "--agent" },
  ])(
    "refuses an empty filter ($argv) before listing or syncing anything",
    async ({ argv, flag }) => {
      const sync = vi.fn(async () => undefined);
      const listOrgs = vi.spyOn(db, "selectDistinct");
      const listAgents = vi.spyOn(db, "select");

      let result: Awaited<ReturnType<typeof run>>;
      try {
        result = await run(argv, sync);
      } finally {
        listOrgs.mockRestore();
        listAgents.mockRestore();
      }

      expect(result.code).toBe(2);
      expect(result.lines).toEqual([
        `${flag} needs a non-empty value`,
        "usage: sync-agent-secrets [--apply] [--org <organizationId>] [--agent <agentId>]",
      ]);
      expect(sync).not.toHaveBeenCalled();
      expect(listOrgs).not.toHaveBeenCalled();
      expect(listAgents).not.toHaveBeenCalled();
    }
  );

  it("refuses an unknown flag before syncing anything", async () => {
    const sync = vi.fn(async () => undefined);

    const { code, lines } = await run(
      ["--agnet", seeded.first, "--apply"],
      sync
    );

    expect(code).toBe(2);
    expect(lines[0]).toContain("--agnet");
    expect(sync).not.toHaveBeenCalled();
    expect(puts).toEqual([]);
  });
});
