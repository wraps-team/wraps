/**
 * The template library routes through the real app (src/index.ts): real auth
 * (seeded API keys and sessions), the real rollout gate, the real DB (the
 * worktree's wt-* branch). The renderer is unset and NODE_ENV is "test", so
 * keeps compile in process. The DynamoDB limiter is the one boundary
 * controlled here: it fails open unless a test makes it answer.
 *
 * File suffix `-db.test.ts` = real Neon test branch (no `@wraps/db` mocks).
 */
import { createHash, randomBytes } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { resetRolloutCacheForTests } from "@wraps/auth/rollout";
import {
  and,
  apiKey,
  db,
  eq,
  member,
  session,
  template,
  templateDraft,
  templateLibraryFile,
  user,
} from "@wraps/db";
import { sourceHash } from "@wraps/template-engine";
import { createTemplate } from "@wraps/template-store";
import { inArray } from "drizzle-orm";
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
import { templateStoreContext } from "../lib/template-compiler";
import {
  FULL_ACCESS_PERMISSIONS,
  READ_ONLY_PERMISSIONS,
} from "../services/api-keys";

// index.ts starts a local server unless it thinks it runs on Lambda; it
// reads this once, at import. Cleared after, so keeps compile in process.
vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "templates-library-db-test");
const { app } = await import("../index");
vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "");

const PREFIX = `tlib-${crypto.randomUUID().slice(0, 8)}`;

let ids: Awaited<ReturnType<typeof seedBaseOrg>>["ids"];
const keys: Record<string, string> = {};
const keyIds: string[] = [];
const tokens: Record<string, string> = {};
const extraUsers: string[] = [];

let limiter: () => Promise<unknown> = () =>
  Promise.reject(new Error("limiter down"));
const sendSpy = vi
  .spyOn(DynamoDBClient.prototype, "send")
  .mockImplementation((() => limiter()) as never);

const FOOTER_PATH = "templates/_components/footer.tsx";
const FOOTER = `import { Text } from "@react-email/components";
export function Footer() {
  return <Text>Sent by Acme</Text>;
}
`;
const FOOTER_V2 = FOOTER.replace("Acme", "Acme Inc");
const BROKEN = "export function Footer( {";
const WITH_FOOTER = `import { Html, Text } from "@react-email/components";
import { Footer } from "./_components/footer";
export default function T() {
  return (
    <Html>
      <Text>Base</Text>
      <Footer />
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

/** A session token for a new user who is a `role` member of the org. */
async function insertSession(name: string, role: string): Promise<string> {
  const userId = `${PREFIX}-u-${name}`;
  await db.insert(user).values({
    id: userId,
    email: `${userId}@example.com`,
    name,
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as typeof user.$inferInsert);
  extraUsers.push(userId);
  await db.insert(member).values({
    id: `${userId}-m`,
    organizationId: ids.org,
    userId,
    role,
    createdAt: new Date(),
  } as typeof member.$inferInsert);
  const token = `${PREFIX}-${name}-${randomBytes(8).toString("hex")}`;
  await db.insert(session).values({
    id: `${PREFIX}-s-${name}`,
    token,
    userId,
    activeOrganizationId: ids.org,
    expiresAt: new Date(Date.now() + 60 * 60_000),
    createdAt: new Date(),
    updatedAt: new Date(),
  } as typeof session.$inferInsert);
  return token;
}

async function call(
  method: string,
  path: string,
  opts: { key?: string; body?: unknown } = {}
) {
  const headers: Record<string, string> = {};
  if (opts.key) {
    headers.authorization = `Bearer ${opts.key}`;
  }
  let body: string | undefined;
  if (opts.body !== undefined) {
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
    headers: res.headers,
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

const fileUrl = (path: string) =>
  `/v1/templates/library/file?path=${encodeURIComponent(path)}`;

const put = (body: Record<string, unknown>, key = keys.full) =>
  json("PUT", "/v1/templates/library/file", { key, body });

async function seedTemplate(source: string): Promise<string> {
  const t = await createTemplate(
    templateStoreContext(
      { organizationId: ids.org, userId: ids.user, apiKeyId: null },
      "api"
    ),
    {
      name: "T",
      slug: `${PREFIX}-${crypto.randomUUID().slice(0, 8)}`,
      content: {},
      source,
    }
  );
  return t.id;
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
  tokens.member = await insertSession("member", "member");
  tokens.readonly = await insertSession("ro", "read-only");
  // Only the primary org is in the rollout; the other org is refused.
  vi.stubEnv("WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS", ids.org);
  resetRolloutCacheForTests();
});

afterAll(async () => {
  sendSpy.mockRestore();
  vi.unstubAllEnvs();
  resetRolloutCacheForTests();
  const orgs = [ids.org, ids.otherOrg];
  await db.delete(template).where(inArray(template.organizationId, orgs));
  await db
    .delete(templateLibraryFile)
    .where(inArray(templateLibraryFile.organizationId, orgs));
  await db.delete(apiKey).where(inArray(apiKey.id, keyIds));
  await db.delete(session).where(inArray(session.userId, extraUsers));
  await db
    .delete(member)
    .where(
      and(
        eq(member.organizationId, ids.org),
        inArray(member.userId, extraUsers)
      )
    );
  await db.delete(user).where(inArray(user.id, extraUsers));
  await cleanupBaseOrg(PREFIX);
});

beforeEach(async () => {
  limiter = () => Promise.reject(new Error("limiter down"));
  await db
    .delete(templateLibraryFile)
    .where(
      inArray(templateLibraryFile.organizationId, [ids.org, ids.otherOrg])
    );
});

describe("an org outside the rollout", () => {
  const routes: Array<[string, string, unknown?]> = [
    ["GET", "/v1/templates/library"],
    ["GET", fileUrl(FOOTER_PATH)],
    [
      "PUT",
      "/v1/templates/library/file",
      { path: FOOTER_PATH, source: FOOTER },
    ],
    // Invalid input: still the unknown-route 404, not a 422.
    ["PUT", "/v1/templates/library/file", { path: 1, ifMatch: "nope" }],
  ];

  it("gets a 404 byte-identical to an unknown route on every library route, and writes nothing", async () => {
    for (const [method, path, body] of routes) {
      const unknown = await snapshot(
        await call(method, "/v1/no-such-route-xyz", { key: keys.outside, body })
      );
      expect(unknown.status).toBe(404);
      const gated = await snapshot(
        await call(method, path, { key: keys.outside, body })
      );
      expect({ method, path, ...gated }).toEqual({ method, path, ...unknown });
    }
    expect(
      await db
        .select()
        .from(templateLibraryFile)
        .where(eq(templateLibraryFile.organizationId, ids.otherOrg))
    ).toEqual([]);
  });

  it("GET /library answers the unknown-route body, not the template route's", async () => {
    const res = await json("GET", "/v1/templates/library", {
      key: keys.outside,
    });
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: "Not found" });
    expect(JSON.stringify(res.body)).not.toContain("Template");
  });
});

describe("permissions", () => {
  it("a read-only key reads but can't write", async () => {
    await put({ path: FOOTER_PATH, source: FOOTER });
    const write = await put(
      { path: FOOTER_PATH, source: FOOTER_V2 },
      keys.readonly
    );
    expect(write.status).toBe(403);
    expect(
      (await json("GET", "/v1/templates/library", { key: keys.readonly }))
        .status
    ).toBe(200);
    const read = await json("GET", fileUrl(FOOTER_PATH), {
      key: keys.readonly,
    });
    expect(read.status).toBe(200);
    expect(read.body.source).toBe(FOOTER);
  });

  it("a member session writes (recorded as dashboard); a read-only session reads but can't write", async () => {
    const written = await put(
      { path: FOOTER_PATH, source: FOOTER },
      tokens.member
    );
    expect(written.status).toBe(200);
    const read = await json("GET", fileUrl(FOOTER_PATH), {
      key: tokens.readonly,
    });
    expect(read.status).toBe(200);
    expect(read.body.lastEditedFrom).toBe("dashboard");
    expect(
      (await put({ path: FOOTER_PATH, source: FOOTER_V2 }, tokens.readonly))
        .status
    ).toBe(403);
  });
});

describe("GET /v1/templates/library", () => {
  it("lists the org's files with version and usedBy, and is not shadowed by GET /:id", async () => {
    // A template whose id is "library" in this org: the static route still wins.
    await db.insert(template).values({
      id: "library",
      organizationId: ids.org,
      name: "library",
      slug: `${PREFIX}-library`,
      content: {},
      source: WITH_FOOTER,
      sourceFormat: "react-email",
      channel: "email",
    } as typeof template.$inferInsert);
    await put({ path: FOOTER_PATH, source: FOOTER });
    await put({ path: FOOTER_PATH, source: FOOTER_V2 });
    await put({ path: "brand.ts", source: "export const c = 1;\n" });
    await seedTemplate(WITH_FOOTER);
    await seedTemplate(WITH_FOOTER);

    const res = await json("GET", "/v1/templates/library");

    expect(res.status).toBe(200);
    expect(
      res.body.files.map(
        (f: { path: string; version: number; usedBy: number }) => [
          f.path,
          f.version,
          f.usedBy,
        ]
      )
    ).toEqual([
      ["brand.ts", 1, 0],
      [FOOTER_PATH, 2, 2],
    ]);
    expect(Object.keys(res.body.files[1]).sort()).toEqual(
      [
        "lastEditedFrom",
        "path",
        "sourceHash",
        "updatedAt",
        "usedBy",
        "version",
      ].sort()
    );
    await db
      .delete(template)
      .where(
        and(eq(template.organizationId, ids.org), eq(template.id, "library"))
      );
  });

  it("doesn't show another org's files, and another org's path is a 404", async () => {
    await db.insert(templateLibraryFile).values({
      organizationId: ids.otherOrg,
      path: FOOTER_PATH,
      source: FOOTER,
      sourceHash: sourceHash(FOOTER),
    });
    expect((await json("GET", "/v1/templates/library")).body).toEqual({
      files: [],
    });
    expect(await json("GET", fileUrl(FOOTER_PATH))).toMatchObject({
      status: 404,
      body: { error: "not_found" },
    });
  });
});

describe("PUT /v1/templates/library/file", () => {
  it("answers 200 with exactly {path, sourceHash, version, created, unchanged}", async () => {
    const res = await put({
      path: FOOTER_PATH,
      source: FOOTER,
      ifMatch: "empty",
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      path: FOOTER_PATH,
      sourceHash: sourceHash(FOOTER),
      version: 1,
      created: true,
      unchanged: false,
    });
    const file = await json("GET", fileUrl(FOOTER_PATH));
    expect(file.body).toMatchObject({
      path: FOOTER_PATH,
      source: FOOTER,
      sourceHash: sourceHash(FOOTER),
      version: 1,
    });
  });

  it("records cli with client: cli, api for a key without it, dashboard for a session", async () => {
    const origin = async () =>
      (await json("GET", fileUrl(FOOTER_PATH))).body.lastEditedFrom;
    await put({ path: FOOTER_PATH, source: FOOTER, client: "cli" });
    expect(await origin()).toBe("cli");
    await put({ path: FOOTER_PATH, source: FOOTER_V2 });
    expect(await origin()).toBe("api");
    await put({ path: FOOTER_PATH, source: FOOTER }, tokens.member);
    expect(await origin()).toBe("dashboard");
  });

  it("answers 409 with the current state, or current: null for a missing file", async () => {
    await put({ path: FOOTER_PATH, source: FOOTER });
    const stale = await put({
      path: FOOTER_PATH,
      source: FOOTER_V2,
      ifMatch: sourceHash(FOOTER_V2),
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({
      error: "conflict",
      current: { sourceHash: sourceHash(FOOTER), version: 1 },
    });
    const missing = await put({
      path: "missing.ts",
      source: "export {};\n",
      ifMatch: sourceHash(FOOTER),
    });
    expect(missing.status).toBe(409);
    expect(missing.body).toMatchObject({ error: "conflict", current: null });
  });

  it.each([
    ["an ifMatch that is neither a hash nor empty", { ifMatch: "abc" }],
    ["an upper-case hash", { ifMatch: sourceHash(FOOTER).toUpperCase() }],
    ["an unknown client", { client: "web" }],
    ["an unknown field", { extra: 1 }],
    ["a missing source", { source: undefined }],
  ])("answers 422 invalid_request for %s", async (_name, patch) => {
    const res = await put({ path: FOOTER_PATH, source: FOOTER, ...patch });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("invalid_request");
  });

  it("answers 422 invalid_path, path_case_collision, library_full and invalid_request for an oversized source", async () => {
    expect(
      await put({ path: "templates/welcome.tsx", source: FOOTER })
    ).toMatchObject({ status: 422, body: { error: "invalid_path" } });
    await put({ path: "components/footer.tsx", source: FOOTER });
    expect(
      await put({ path: "components/Footer.tsx", source: FOOTER })
    ).toMatchObject({
      status: 422,
      body: {
        error: "path_case_collision",
        existingPath: "components/footer.tsx",
      },
    });
    await db.insert(templateLibraryFile).values(
      Array.from({ length: 199 }, (_, i) => ({
        organizationId: ids.org,
        path: `fill/f${i}.ts`,
        source: "export {};\n",
        sourceHash: sourceHash("export {};\n"),
      }))
    );
    expect(
      await put({ path: "one-more.ts", source: "export {};\n" })
    ).toMatchObject({
      status: 422,
      body: { error: "library_full", reason: "files" },
    });
    const { LIMITS } = await import("@wraps/template-engine");
    expect(
      await put({
        path: "fill/f0.ts",
        source: "x".repeat(LIMITS.sourceBytes + 1),
      })
    ).toMatchObject({ status: 422, body: { error: "invalid_request" } });
  });

  it("answers 429 with Retry-After when the plan's minute limit is spent", async () => {
    limiter = () => Promise.resolve({ Attributes: { count: { N: "51" } } });
    const res = await call("PUT", "/v1/templates/library/file", {
      key: keys.full,
      body: { path: FOOTER_PATH, source: FOOTER },
    });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});

describe("open drafts across a library PUT", () => {
  async function stageDraft(templateId: string, entry: string) {
    const tree = await json("GET", `/v1/templates/${templateId}/tree`);
    expect(tree.status).toBe(200);
    const turnId = `t${crypto.randomUUID().slice(0, 8)}`;
    const staged = await json("POST", `/v1/templates/${templateId}/ops`, {
      body: {
        bundleHash: tree.body.bundleHash,
        ops: [{ op: "replaceSource", path: tree.body.entry, text: entry }],
        turnId,
      },
    });
    expect(staged.status).toBe(200);
    return turnId;
  }

  async function draftStatus(templateId: string, turnId: string) {
    const [row] = await db
      .select({ status: templateDraft.status })
      .from(templateDraft)
      .where(
        and(
          eq(templateDraft.organizationId, ids.org),
          eq(templateDraft.templateId, templateId),
          eq(templateDraft.turnId, turnId)
        )
      );
    return row?.status;
  }

  it("a staged draft of an importing template keeps (200) after a library PUT", async () => {
    await put({ path: FOOTER_PATH, source: FOOTER });
    const id = await seedTemplate(WITH_FOOTER);
    const turnId = await stageDraft(id, WITH_FOOTER.replace("Base", "Staged"));
    expect(
      (
        await put({
          path: FOOTER_PATH,
          source: FOOTER_V2,
          ifMatch: sourceHash(FOOTER),
        })
      ).status
    ).toBe(200);

    const kept = await json(
      "POST",
      `/v1/templates/${id}/drafts/${turnId}/keep`,
      {
        body: {},
      }
    );

    expect(kept.status).toBe(200);
    expect(await draftStatus(id, turnId)).toBe("kept");
  });

  it("a library PUT that breaks the staged draft's own parse: keep answers 422 invalid_op and the draft stays open", async () => {
    await put({ path: FOOTER_PATH, source: FOOTER });
    const id = await seedTemplate(WITH_FOOTER);
    // The draft's entry imports the footer.
    const turnId = await stageDraft(id, WITH_FOOTER.replace("Base", "Staged"));
    expect((await put({ path: FOOTER_PATH, source: BROKEN })).status).toBe(200);

    const kept = await json(
      "POST",
      `/v1/templates/${id}/drafts/${turnId}/keep`,
      {
        body: {},
      }
    );

    expect(kept.status).toBe(422);
    expect(kept.body).toMatchObject({ error: "invalid_op", opIndex: null });
    expect(typeof kept.body.message).toBe("string");
    expect(await draftStatus(id, turnId)).toBe("open");
  });
});
