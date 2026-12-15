/**
 * Plan 089a: the ops routes through the real app (src/index.ts): real auth
 * with seeded API keys, the real rollout gate, the real DB (the worktree's
 * wt-* branch). The renderer is unset and NODE_ENV is "test", so commits
 * compile in process. The DynamoDB limiter is the one boundary controlled
 * here: it fails open unless a test makes it answer.
 *
 * File suffix `-db.test.ts` = real Neon test branch (no `@wraps/db` mocks).
 */
import { createHash, randomBytes } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { resetRolloutCacheForTests } from "@wraps/auth/rollout";
import {
  and,
  apiKey,
  auditLog,
  db,
  eq,
  template,
  templateOp,
  templateVersion,
} from "@wraps/db";
import { desc, inArray } from "drizzle-orm";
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
import { COMPILE_PER_MINUTE } from "../lib/compile-budget";
import {
  FULL_ACCESS_PERMISSIONS,
  READ_ONLY_PERMISSIONS,
} from "../services/api-keys";
import {
  applyOpsWithAudit,
  keepDraftWithAudit,
  type OpsActor,
  opsSource,
} from "../services/template-ops";

// index.ts starts a local server unless it thinks it runs on Lambda; it
// reads this once, at import. Cleared after, so the adapter's in-process
// branch (off Lambda, outside production) compiles commits and keeps.
vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "templates-ops-db-test");
const { app } = await import("../index");
vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "");

// Short: it is part of template ids, which are route params.
const PREFIX = `tops-${crypto.randomUUID().slice(0, 8)}`;

let ids: Awaited<ReturnType<typeof seedBaseOrg>>["ids"];
const keys: Record<string, string> = {};
const keyIds: string[] = [];

/** Each call answers the next DynamoDB counter read; a rejection is the limiter being down. */
let limiter: () => Promise<unknown> = () =>
  Promise.reject(new Error("limiter down"));
const sendSpy = vi
  .spyOn(DynamoDBClient.prototype, "send")
  .mockImplementation((() => limiter()) as never);

const TWO_LINES = `import { Html, Text } from "@react-email/components";
export default function T() {
  return (
    <Html>
      <Text>First line</Text>
      <Text>Second line</Text>
    </Html>
  );
}
`;

async function insertKey(
  organizationId: string,
  name: string,
  permissions: string[]
): Promise<string> {
  const secret = `wraps_live_${randomBytes(20).toString("hex")}`;
  const id = `${PREFIX}-key-${name}`;
  await db.insert(apiKey).values({
    id,
    organizationId,
    name,
    keyHash: createHash("sha256").update(secret).digest("hex"),
    prefix: secret.slice(0, 14),
    permissions,
    createdBy: ids.user,
  });
  keyIds.push(id);
  return secret;
}

let templateSeq = 0;
async function seedTemplate(
  overrides: Partial<typeof template.$inferInsert> = {}
): Promise<string> {
  templateSeq += 1;
  const id = `${PREFIX}-t${templateSeq}`;
  await db.insert(template).values({
    id,
    organizationId: ids.org,
    name: `Template ${templateSeq}`,
    slug: `${PREFIX}-t${templateSeq}`,
    content: {},
    source: TWO_LINES,
    sourceFormat: "react-email",
    channel: "email",
    ...overrides,
  } as typeof template.$inferInsert);
  return id;
}

async function call(
  method: string,
  path: string,
  opts: { key?: string; body?: unknown; rawBody?: string } = {}
) {
  const headers: Record<string, string> = {};
  if (opts.key) {
    headers.authorization = `Bearer ${opts.key}`;
  }
  let body: string | undefined;
  if (opts.rawBody !== undefined) {
    body = opts.rawBody;
    headers["content-type"] = "application/json";
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers["content-type"] = "application/json";
  }
  return app.handle(
    new Request(`http://localhost${path}`, { method, headers, body })
  );
}

async function json(
  method: string,
  path: string,
  opts: { key?: string; body?: unknown } = {}
) {
  const res = await call(method, path, { key: keys.full, ...opts });
  const text = await res.text();
  return {
    status: res.status,
    // biome-ignore lint/suspicious/noExplicitAny: test reads of JSON bodies
    body: (text ? JSON.parse(text) : null) as any,
  };
}

async function snapshot(res: Response) {
  return {
    status: res.status,
    headers: [...res.headers.entries()],
    body: await res.text(),
  };
}

type TreeNode = {
  id: string;
  kind: string;
  value?: string;
  childIds: string[];
};

async function tree(id: string, turnId?: string) {
  const q = turnId ? `?turnId=${turnId}` : "";
  const res = await json("GET", `/v1/templates/${id}/tree${q}`);
  expect(res.status).toBe(200);
  return res.body as {
    bundleHash: string;
    rootId: string;
    nodes: TreeNode[];
  };
}

function textId(t: { nodes: TreeNode[] }, value: string): string {
  const node = t.nodes.find(
    (n) => n.kind === "text" && n.value?.trim() === value
  );
  if (!node) {
    throw new Error(`no text node "${value}"`);
  }
  return node.id;
}

async function auditRows(templateId: string) {
  return db
    .select()
    .from(auditLog)
    .where(
      and(
        eq(auditLog.organizationId, ids.org),
        eq(auditLog.resourceId, templateId)
      )
    );
}

beforeAll(async () => {
  const fixture = await seedBaseOrg(PREFIX);
  ids = fixture.ids;
  keys.full = await insertKey(ids.org, "full", [...FULL_ACCESS_PERMISSIONS]);
  keys.readonly = await insertKey(ids.org, "readonly", [
    ...READ_ONLY_PERMISSIONS,
  ]);
  keys.outside = await insertKey(ids.otherOrg, "outside", [
    ...FULL_ACCESS_PERMISSIONS,
  ]);
  keys.outsideReadonly = await insertKey(ids.otherOrg, "outside-ro", [
    ...READ_ONLY_PERMISSIONS,
  ]);
  vi.stubEnv("WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS", ids.org);
  resetRolloutCacheForTests();
});

afterAll(async () => {
  sendSpy.mockRestore();
  vi.unstubAllEnvs();
  resetRolloutCacheForTests();
  await db
    .delete(auditLog)
    .where(inArray(auditLog.organizationId, [ids.org, ids.otherOrg]));
  await db
    .delete(template)
    .where(inArray(template.organizationId, [ids.org, ids.otherOrg]));
  await db.delete(apiKey).where(inArray(apiKey.id, keyIds));
  await cleanupBaseOrg(PREFIX);
});

beforeEach(() => {
  limiter = () => Promise.reject(new Error("limiter down"));
});

describe("an org outside the rollout", () => {
  const routes = (id: string): Array<[string, string, unknown?]> => [
    ["GET", `/v1/templates/${id}/tree`],
    ["GET", `/v1/templates/${id}/inline?nodeId=0.1%23abcdef`],
    ["GET", `/v1/templates/${id}/ops`],
    ["GET", `/v1/templates/${id}/drafts`],
    [
      "POST",
      `/v1/templates/${id}/ops`,
      {
        bundleHash: "abc",
        ops: [{ op: "replaceSource", path: "x", text: "" }],
      },
    ],
    // Valid JSON that fails the body schema: still the unknown-route 404.
    ["POST", `/v1/templates/${id}/ops`, { ops: "not-an-array", extra: 1 }],
    ["POST", `/v1/templates/${id}/drafts/turn-1/keep`, {}],
    ["POST", `/v1/templates/${id}/drafts/turn-1/undo`, { seq: "x" }],
    ["DELETE", `/v1/templates/${id}/drafts/turn-1`],
  ];

  it("gets a 404 byte-identical to an unknown route on every ops route", async () => {
    const id = await seedTemplate();
    for (const [method, path, body] of routes(id)) {
      // Same method, headers and body: CORS echoes the request's headers.
      const unknown = await snapshot(
        await call(method, "/v1/no-such-route-xyz", { key: keys.outside, body })
      );
      expect(unknown.status).toBe(404);
      const gated = await snapshot(
        await call(method, path, { key: keys.outside, body })
      );
      expect({ method, path, ...gated }).toEqual({
        method,
        path,
        ...unknown,
      });
    }
    expect(
      await db.select().from(templateOp).where(eq(templateOp.templateId, id))
    ).toEqual([]);
  });

  it("a refused org's read-only key gets the unknown-route 404 on mutating routes, not 403 (rollout runs before permission)", async () => {
    const id = await seedTemplate();
    const mutating: Array<[string, string, unknown?]> = [
      [
        "POST",
        `/v1/templates/${id}/ops`,
        {
          bundleHash: "abc",
          ops: [{ op: "replaceSource", path: "x", text: "" }],
        },
      ],
      ["POST", `/v1/templates/${id}/drafts/turn-1/keep`, {}],
      ["POST", `/v1/templates/${id}/drafts/turn-1/undo`, { seq: 1 }],
      ["DELETE", `/v1/templates/${id}/drafts/turn-1`],
    ];
    for (const [method, path, body] of mutating) {
      const unknown = await snapshot(
        await call(method, "/v1/no-such-route-xyz", {
          key: keys.outsideReadonly,
          body,
        })
      );
      const gated = await snapshot(
        await call(method, path, { key: keys.outsideReadonly, body })
      );
      expect(unknown.status).toBe(404);
      expect({ method, path, ...gated }).toEqual({
        method,
        path,
        ...unknown,
      });
    }
  });

  it("malformed JSON is a 400 before the handler, where an unknown path is 404 (documented caveat)", async () => {
    const id = await seedTemplate();
    const rawBody = "{not json";
    const unknown = await call("POST", "/v1/no-such-route-xyz", {
      key: keys.outside,
      rawBody,
    });
    const gated = await call("POST", `/v1/templates/${id}/ops`, {
      key: keys.outside,
      rawBody,
    });
    expect(unknown.status).toBe(404);
    expect(gated.status).toBe(400);
    expect(await gated.json()).toMatchObject({ code: "MALFORMED_REQUEST" });
  });

  it("with the limiter up, a refused 404 carries rate-limit headers an unknown path lacks (documented caveat)", async () => {
    limiter = () => Promise.resolve({ Attributes: { count: { N: "1" } } });
    const id = await seedTemplate();
    const unknown = await call("GET", "/v1/no-such-route-xyz", {
      key: keys.outside,
    });
    const gated = await call("GET", `/v1/templates/${id}/tree`, {
      key: keys.outside,
    });
    expect(gated.status).toBe(404);
    expect(await gated.text()).toBe(await unknown.text());
    const rateHeaders = (res: Response) =>
      [...res.headers.keys()].filter((k) => k.includes("ratelimit"));
    expect(rateHeaders(unknown)).toEqual([]);
    expect(rateHeaders(gated).length).toBeGreaterThan(0);
  });
});

describe("permissions", () => {
  it("a read-only key reads but gets 403 on every mutating route", async () => {
    const id = await seedTemplate();
    const t = await tree(id);
    const stage = await json("POST", `/v1/templates/${id}/ops`, {
      body: {
        bundleHash: t.bundleHash,
        ops: [{ op: "setText", id: textId(t, "First line"), text: "x" }],
        turnId: "turn-ro",
      },
    });
    expect(stage.status).toBe(200);

    for (const path of [
      `/v1/templates/${id}/tree`,
      `/v1/templates/${id}/ops`,
      `/v1/templates/${id}/drafts`,
    ]) {
      expect((await json("GET", path, { key: keys.readonly })).status).toBe(
        200
      );
    }
    const mutating: Array<[string, string, unknown?]> = [
      [
        "POST",
        `/v1/templates/${id}/ops`,
        {
          bundleHash: t.bundleHash,
          ops: [{ op: "replaceSource", path: "x", text: "" }],
        },
      ],
      ["POST", `/v1/templates/${id}/drafts/turn-ro/keep`, {}],
      ["POST", `/v1/templates/${id}/drafts/turn-ro/undo`, { seq: 1 }],
      ["DELETE", `/v1/templates/${id}/drafts/turn-ro`],
    ];
    for (const [method, path, body] of mutating) {
      const res = await json(method, path, { key: keys.readonly, body });
      expect({ path, status: res.status }).toEqual({ path, status: 403 });
    }
    const ops = await db
      .select()
      .from(templateOp)
      .where(eq(templateOp.templateId, id));
    expect(ops.map((o) => o.status)).toEqual(["staged"]);
  });

  it("an in-rollout read-only key with an invalid body gets 403, not 422 (permission runs before validation)", async () => {
    const id = await seedTemplate();
    for (const [path, body] of [
      [`/v1/templates/${id}/ops`, { ops: "not-an-array", extra: 1 }],
      [`/v1/templates/${id}/drafts/turn-1/undo`, { seq: "x" }],
      [`/v1/templates/${id}/drafts/turn-1/keep`, { through: "x" }],
    ] as Array<[string, unknown]>) {
      const res = await json("POST", path, { key: keys.readonly, body });
      expect({ path, status: res.status }).toEqual({ path, status: 403 });
    }
  });
});

describe("the ops flow", () => {
  it("serves a flat tree in document order, without nested children", async () => {
    const id = await seedTemplate();
    const t = await tree(id);
    expect(t.bundleHash).toMatch(/^[0-9a-f]{64}$/);
    expect(t.nodes[0]?.id).toBe(t.rootId);
    const root = t.nodes[0];
    expect(root?.childIds.length).toBeGreaterThan(0);
    for (const node of t.nodes) {
      expect(node).not.toHaveProperty("children");
    }
    expect(
      t.nodes
        .filter((n) => n.kind === "text")
        .map((n) => n.value?.trim())
        .filter(Boolean)
    ).toEqual(["First line", "Second line"]);
  });

  it("stages, lists, undoes, stages again and keeps, auditing only the keep", async () => {
    const id = await seedTemplate();
    const t = await tree(id);
    const staged = await json("POST", `/v1/templates/${id}/ops`, {
      body: {
        bundleHash: t.bundleHash,
        ops: [{ op: "setText", id: textId(t, "First line"), text: "One" }],
        client: "claude-code",
      },
    });
    expect(staged.status).toBe(200);
    expect(staged.body).toMatchObject({
      seq: 1,
      committed: false,
      stale: false,
    });
    const turnId = staged.body.turnId as string;
    expect(turnId).toMatch(/^[A-Za-z0-9_-]{1,64}$/);

    const drafts = await json("GET", `/v1/templates/${id}/drafts`);
    expect(drafts.status).toBe(200);
    expect(drafts.body.drafts).toHaveLength(1);
    expect(drafts.body.drafts[0]).toMatchObject({
      turnId,
      stale: false,
      source: "api",
      client: "claude-code",
    });
    expect(drafts.body.drafts[0].diffs[0].patch).toContain("<Text>One</Text>");

    const draftTree = await tree(id, turnId);
    expect(draftTree.bundleHash).toBe(staged.body.bundleHash);
    expect(textId(draftTree, "One")).toBeTruthy();
    expect(
      (await json("GET", `/v1/templates/${id}/tree?turnId=no-such-turn`)).status
    ).toBe(404);

    const log = await json("GET", `/v1/templates/${id}/ops`);
    expect(log.body).toMatchObject({
      lastSeq: 1,
      currentBundleHash: t.bundleHash,
    });
    expect(log.body.ops[0]).toMatchObject({ seq: 1, status: "staged" });
    expect(JSON.stringify(log.body)).not.toContain("inverse");

    const undo = await json(
      "POST",
      `/v1/templates/${id}/drafts/${turnId}/undo`,
      { body: { seq: 1 } }
    );
    expect(undo).toEqual({
      status: 200,
      body: { seq: 1, bundleHash: t.bundleHash, lastSeq: null },
    });

    const again = await json("POST", `/v1/templates/${id}/ops`, {
      body: {
        bundleHash: t.bundleHash,
        ops: [{ op: "setText", id: textId(t, "Second line"), text: "Two" }],
        turnId,
      },
    });
    expect(again.body).toMatchObject({ seq: 2, turnId });
    expect(await auditRows(id)).toHaveLength(0);

    const keep = await json(
      "POST",
      `/v1/templates/${id}/drafts/${turnId}/keep`
    );
    expect(keep).toEqual({
      status: 200,
      body: { turnId, bundleHash: again.body.bundleHash, keptSeqs: [2] },
    });
    const [row] = await db.select().from(template).where(eq(template.id, id));
    expect(row?.source).toContain("<Text>Two</Text>");
    expect(row?.source).toContain("<Text>First line</Text>");
    // Kept and compiled: a failed compile stores both as null.
    expect(row?.compiledHtml).toContain("Two");
    expect(row?.bundleHash).toBe(again.body.bundleHash);
    const audit = await auditRows(id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "template.updated",
      resource: "template",
      userId: ids.user,
      metadata: { via: "ops", source: "api", turnId, opCount: 1 },
    });
    expect(audit[0]?.actorEmail).toBeTruthy();
  });

  it("refuses to keep a draft whose changes are all undone, with no audit row", async () => {
    const id = await seedTemplate();
    const t = await tree(id);
    await json("POST", `/v1/templates/${id}/ops`, {
      body: {
        bundleHash: t.bundleHash,
        ops: [{ op: "setText", id: textId(t, "First line"), text: "Gone" }],
        turnId: "turn-empty",
      },
    });
    await json("POST", `/v1/templates/${id}/drafts/turn-empty/undo`, {
      body: { seq: 1 },
    });
    const keep = await json(
      "POST",
      `/v1/templates/${id}/drafts/turn-empty/keep`
    );
    expect(keep.status).toBe(422);
    expect(keep.body).toMatchObject({
      error: "invalid_op",
      message: "draft has no staged changes; discard it instead",
      opIndex: null,
    });
    expect(await auditRows(id)).toHaveLength(0);
    const [row] = await db.select().from(template).where(eq(template.id, id));
    expect(row?.source).toBe(TWO_LINES);
  });

  it("a direct commit writes the template and one audit row", async () => {
    const id = await seedTemplate();
    const t = await tree(id);
    const res = await json("POST", `/v1/templates/${id}/ops`, {
      body: {
        bundleHash: t.bundleHash,
        ops: [{ op: "setText", id: textId(t, "First line"), text: "Now" }],
        commit: true,
        client: "claude-code",
      },
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ seq: 1, committed: true, turnId: null });
    expect((await tree(id)).bundleHash).toBe(res.body.bundleHash);
    // Committed and compiled: a failed compile stores both as null.
    const [row] = await db.select().from(template).where(eq(template.id, id));
    expect(row?.compiledHtml).toContain("Now");
    expect(row?.bundleHash).toBe(res.body.bundleHash);
    const audit = await auditRows(id);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.metadata).toEqual({
      via: "ops",
      source: "api",
      client: "claude-code",
      turnId: null,
      opCount: 1,
    });
  });

  it("answers a stale bundleHash with 409 and the current hash", async () => {
    const id = await seedTemplate();
    const t = await tree(id);
    const first = await json("POST", `/v1/templates/${id}/ops`, {
      body: {
        bundleHash: t.bundleHash,
        ops: [{ op: "setText", id: textId(t, "First line"), text: "A" }],
        commit: true,
      },
    });
    const res = await json("POST", `/v1/templates/${id}/ops`, {
      body: {
        bundleHash: t.bundleHash,
        ops: [{ op: "setText", id: textId(t, "Second line"), text: "B" }],
        commit: true,
      },
    });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      error: "conflict",
      reason: "bundleHash",
      currentBundleHash: first.body.bundleHash,
    });
  });

  it("refuses an internal op, commit into an open draft, and an undo out of order", async () => {
    const id = await seedTemplate();
    const t = await tree(id);
    const internal = await json("POST", `/v1/templates/${id}/ops`, {
      body: {
        bundleHash: t.bundleHash,
        ops: [
          { op: "restoreNode", parentId: t.rootId, index: 0, source: "<b/>" },
        ],
      },
    });
    expect(internal.status).toBe(422);
    expect(internal.body).toMatchObject({ error: "invalid_op", opIndex: 0 });

    const a = await json("POST", `/v1/templates/${id}/ops`, {
      body: {
        bundleHash: t.bundleHash,
        ops: [{ op: "setText", id: textId(t, "First line"), text: "A" }],
        turnId: "turn-q",
      },
    });
    const draftTree = await tree(id, "turn-q");
    await json("POST", `/v1/templates/${id}/ops`, {
      body: {
        bundleHash: a.body.bundleHash,
        ops: [
          { op: "setText", id: textId(draftTree, "Second line"), text: "B" },
        ],
        turnId: "turn-q",
      },
    });
    const commit = await json("POST", `/v1/templates/${id}/ops`, {
      body: {
        bundleHash: t.bundleHash,
        ops: [{ op: "setText", id: textId(t, "First line"), text: "C" }],
        turnId: "turn-q",
        commit: true,
      },
    });
    expect(commit.status).toBe(422);
    expect(commit.body.error).toBe("invalid_op");
    expect(commit.body.message).toContain("/drafts/turn-q/keep");

    const undo = await json("POST", `/v1/templates/${id}/drafts/turn-q/undo`, {
      body: { seq: 1 },
    });
    expect(undo.status).toBe(409);
    expect(undo.body).toMatchObject({
      error: "conflict",
      reason: "not_last",
      lastSeq: 2,
    });

    const discard = await json("DELETE", `/v1/templates/${id}/drafts/turn-q`);
    expect(discard).toEqual({
      status: 200,
      body: { turnId: "turn-q", discarded: true },
    });
    expect(
      (await json("POST", `/v1/templates/${id}/drafts/turn-q/keep`)).status
    ).toBe(404);
  });

  it("answers 429 on a commit over the compile budget, before any write", async () => {
    const id = await seedTemplate();
    const t = await tree(id);
    limiter = () =>
      Promise.resolve({
        Attributes: { count: { N: String(COMPILE_PER_MINUTE + 1) } },
      });
    const res = await json("POST", `/v1/templates/${id}/ops`, {
      body: {
        bundleHash: t.bundleHash,
        ops: [{ op: "setText", id: textId(t, "First line"), text: "x" }],
        commit: true,
      },
    });
    expect(res.status).toBe(429);
    expect(
      await db.select().from(templateOp).where(eq(templateOp.templateId, id))
    ).toEqual([]);
  });
});

describe("where an ops edit came from", () => {
  const actorFor = (apiKeyId: string | null): OpsActor => ({
    auth: { organizationId: ids.org, userId: ids.user, apiKeyId },
    ipAddress: null,
    userAgent: null,
  });

  async function origin(id: string) {
    const [row] = await db.select().from(template).where(eq(template.id, id));
    return row?.lastEditedFrom;
  }

  async function commitAs(actor: OpsActor, text: string, client?: string) {
    const id = await seedTemplate();
    const t = await tree(id);
    const r = await applyOpsWithAudit(actor, {
      id,
      bundleHash: t.bundleHash,
      ops: [{ op: "setText", id: textId(t, "First line"), text }],
      commit: true,
      source: opsSource(actor.auth, client),
      client,
    });
    expect(r).toMatchObject({ kind: "ok", committed: true });
    return id;
  }

  it("a session commit records dashboard", async () => {
    const id = await commitAs(actorFor(null), "S");
    expect(await origin(id)).toBe("dashboard");
    const [version] = await db
      .select()
      .from(templateVersion)
      .where(eq(templateVersion.templateId, id))
      .orderBy(desc(templateVersion.version))
      .limit(1);
    expect(version?.lastEditedFrom).toBe("dashboard");
  });

  it("a session commit from an MCP client records api", async () => {
    const id = await commitAs(actorFor(null), "M", "mcp:claude");
    expect(await origin(id)).toBe("api");
  });

  it("an API-key commit records api", async () => {
    expect(
      await origin(await commitAs(actorFor(keyIds[0] as string), "K"))
    ).toBe("api");
  });

  it("a session keep of an API-key draft records dashboard", async () => {
    const id = await seedTemplate();
    const t = await tree(id);
    const staged = await json("POST", `/v1/templates/${id}/ops`, {
      body: {
        bundleHash: t.bundleHash,
        ops: [{ op: "setText", id: textId(t, "First line"), text: "D" }],
      },
    });
    expect(await origin(id)).not.toBe("dashboard");
    const kept = await keepDraftWithAudit(actorFor(null), {
      id,
      turnId: staged.body.turnId,
    });
    expect(kept.kind).toBe("ok");
    expect(await origin(id)).toBe("dashboard");
  });
});

const RICH = `import { Html, Text } from "@react-email/components";
export default function T() {
  return (
    <Html>
      <Text>
        Hi {"{{firstName}}"}, read <strong>this</strong> now.
      </Text>
      <Text>{"line one\\nline two"}</Text>
    </Html>
  );
}
`;

type InlineBody = {
  bundleHash: string | null;
  ok: boolean;
  blockId?: string;
  reason?: string;
  runs?: Array<{ type: string; text?: string; src?: string; marks: unknown[] }>;
  stringOnly?: boolean;
  plainOnly?: boolean;
  stringOnlyKeys?: string[];
  newStringOnlyMarks?: string[];
  keyNodeIds?: Record<string, string>;
  variables?: string[];
};

async function inline(id: string, nodeId: string, turnId?: string) {
  const q = new URLSearchParams({ nodeId, ...(turnId ? { turnId } : {}) });
  return json("GET", `/v1/templates/${id}/inline?${q}`) as Promise<{
    status: number;
    body: InlineBody;
  }>;
}

describe("the inline read", () => {
  async function seedRich() {
    const id = await seedTemplate({
      source: RICH,
      variableSchema: [
        {
          name: "firstName",
          sesName: "firstName",
          type: "string",
          required: false,
        },
      ],
    });
    const t = (await json("GET", `/v1/templates/${id}/tree`)).body as {
      bundleHash: string;
      nodes: Array<TreeNode & { tag?: string }>;
    };
    const texts = t.nodes.filter((n) => n.tag === "Text");
    const strong = t.nodes.find((n) => n.tag === "strong");
    return {
      id,
      t,
      block: texts[0]?.id as string,
      pre: texts[1]?.id as string,
      strong: strong?.id as string,
    };
  }

  it("answers for the block around a mark: runs with the variable and the bold, its key's node id, and the row's variables", async () => {
    const { id, t, block, strong } = await seedRich();
    const res = await inline(id, strong);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      bundleHash: t.bundleHash,
      ok: true,
      blockId: block,
      stringOnly: false,
      plainOnly: false,
      stringOnlyKeys: [],
      newStringOnlyMarks: [],
      variables: ["firstName"],
    });
    const runs = res.body.runs ?? [];
    expect(runs.find((r) => r.type === "var")?.src).toBe("{{firstName}}");
    const bold = runs.find((r) => r.text === "this");
    expect(bold?.marks).toEqual([{ type: "bold", key: expect.any(String) }]);
    const key = (bold?.marks[0] as { key: string }).key;
    expect(res.body.keyNodeIds).toEqual({ [key]: strong });
  });

  it("its runs round-trip through setInline unchanged: the draft's bundleHash is the template's, and a turnId read of it gives that hash", async () => {
    const { id, t, block } = await seedRich();
    const read = await inline(id, block);
    const staged = await json("POST", `/v1/templates/${id}/ops`, {
      body: {
        bundleHash: t.bundleHash,
        ops: [{ op: "setInline", id: block, runs: read.body.runs }],
        turnId: "inline-same",
      },
    });
    expect(staged.status).toBe(200);
    // The bundleHash hashes the closure's bytes: equal means the source is byte-identical.
    expect(staged.body.bundleHash).toBe(t.bundleHash);
    const again = await inline(id, block, "inline-same");
    expect(again.body.bundleHash).toBe(staged.body.bundleHash);
    expect(again.body.runs).toEqual(read.body.runs);
  });

  it("a draft turnId reads the draft, with the ops response's bundleHash; without it, the template", async () => {
    const { id, t, block } = await seedRich();
    const read = await inline(id, block);
    const runs = structuredClone(read.body.runs ?? []);
    const first = runs[0] as { text: string };
    first.text = first.text.replace("Hi", "Hello");
    const staged = await json("POST", `/v1/templates/${id}/ops`, {
      body: {
        bundleHash: t.bundleHash,
        ops: [{ op: "setInline", id: block, runs }],
        turnId: "inline-draft",
      },
    });
    expect(staged.status).toBe(200);
    expect(staged.body.bundleHash).not.toBe(t.bundleHash);
    const draft = await inline(id, block, "inline-draft");
    expect(draft.body.bundleHash).toBe(staged.body.bundleHash);
    expect(draft.body.runs?.[0]?.text).toMatch(/^Hello/);
    const saved = await inline(id, block);
    expect(saved.body.bundleHash).toBe(t.bundleHash);
    expect(saved.body.runs?.[0]?.text).toMatch(/^Hi/);
    expect((await inline(id, block, "no-such-turn")).status).toBe(404);
  });

  it("a block that can't be rich text is ok:false with its reason and blockId", async () => {
    const { id, pre } = await seedRich();
    const res = await inline(id, pre);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: false,
      blockId: pre,
      reason: "preformatted text (a string with \\n)",
    });
  });

  it("passes a well-formed node id to the engine unchanged, and refuses a malformed one", async () => {
    const id = await seedTemplate();
    const res = await inline(id, "0.2.1#a1b2c3");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      ok: false,
      reason: "no node 0.2.1#a1b2c3",
    });
    for (const bad of [
      "0.2.1",
      "0.2.1#A1B2C3",
      "0.2.1#a1b2c3/..",
      `${"0.".repeat(511)}0#a1b2c3`,
    ]) {
      expect((await inline(id, bad)).status, bad).toBe(422);
    }
    expect((await json("GET", `/v1/templates/${id}/inline`)).status).toBe(422);
  });

  it("another org's template is 404", async () => {
    const other = `${PREFIX}-other-inline`;
    await db.insert(template).values({
      id: other,
      organizationId: ids.otherOrg,
      name: "Theirs",
      content: {},
      source: RICH,
      sourceFormat: "react-email",
    } as typeof template.$inferInsert);
    expect((await inline(other, "0#abcdef")).status).toBe(404);
  });
});

describe("templates the ops path can't edit", () => {
  it("an unparseable entry: the tree is 200 with no root, ops are 422", async () => {
    const id = await seedTemplate({ source: "export default function (" });
    const res = await json("GET", `/v1/templates/${id}/tree`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      bundleHash: null,
      rootId: null,
      nodes: [],
      codeOnly: false,
    });
    expect(res.body.issues[0].at).toBe("module");
    const ops = await json("POST", `/v1/templates/${id}/ops`, {
      body: {
        bundleHash: "x",
        ops: [{ op: "replaceSource", path: "x", text: "y" }],
      },
    });
    expect(ops.status).toBe(422);
    expect(ops.body).toMatchObject({ error: "invalid_op", opIndex: null });
    const log = await json("GET", `/v1/templates/${id}/ops`);
    expect(log.body).toMatchObject({ currentBundleHash: null, lastSeq: 0 });
  });

  it("an SMS template is 422 unsupported_template", async () => {
    const id = await seedTemplate({ channel: "sms", source: "Hi {{name}}" });
    for (const [method, path, body] of [
      ["GET", `/v1/templates/${id}/tree`],
      [
        "POST",
        `/v1/templates/${id}/ops`,
        {
          bundleHash: "x",
          ops: [{ op: "replaceSource", path: "x", text: "y" }],
        },
      ],
      ["GET", `/v1/templates/${id}/drafts`],
    ] as Array<[string, string, unknown?]>) {
      const res = await json(method, path, { body });
      expect({ path, status: res.status, error: res.body.error }).toEqual({
        path,
        status: 422,
        error: "unsupported_template",
      });
    }
  });

  it("another org's template is 404", async () => {
    const [other] = await db
      .insert(template)
      .values({
        id: `${PREFIX}-other`,
        organizationId: ids.otherOrg,
        name: "Theirs",
        content: {},
        source: TWO_LINES,
        sourceFormat: "react-email",
      } as typeof template.$inferInsert)
      .returning();
    const res = await json("GET", `/v1/templates/${other?.id}/tree`);
    expect(res.status).toBe(404);
  });
});
