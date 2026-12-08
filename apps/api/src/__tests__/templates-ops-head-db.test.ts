/**
 * The change poll's head read through the real app (src/index.ts), real auth
 * (API keys and Better Auth sessions), the real rollout gate and the real DB.
 * The DynamoDB limiter is the one controlled boundary: a counting fake, so
 * each test can read which counters a call wrote.
 *
 * File suffix `-db.test.ts` = real Neon test branch (no `@wraps/db` mocks).
 */
import { createHash, randomBytes } from "node:crypto";
import {
  DynamoDBClient,
  type UpdateItemCommand,
} from "@aws-sdk/client-dynamodb";
import { resetRolloutCacheForTests } from "@wraps/auth/rollout";
import {
  apiKey,
  db,
  eq,
  session,
  template,
  templateDraft,
  templateOp,
} from "@wraps/db";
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
import { HEAD_SESSION_PER_MINUTE } from "../lib/head-poll-limit";
import { formatMinuteKey } from "../middleware/rate-limit";
import { FULL_ACCESS_PERMISSIONS } from "../services/api-keys";

const licence = vi.hoisted(() => ({ selfHosted: false }));
vi.mock("../(ee)/lib/license", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../(ee)/lib/license")>()),
  isSelfHosted: () => licence.selfHosted,
}));

vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "templates-ops-head-db-test");
const { app } = await import("../index");
vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "");

const PREFIX = `thead-${crypto.randomUUID().slice(0, 8)}`;
const SESSION_TOKEN = `${PREFIX}-session-token`;

let ids: Awaited<ReturnType<typeof seedBaseOrg>>["ids"];
let apiKeySecret = "";
let outsideKeySecret = "";
const keyIds: string[] = [];

/** Per-key counters the fake DynamoDB holds, and the reads it can be told to fail. */
const counters = new Map<string, number>();
let limiterDown = false;
const sendSpy = vi
  .spyOn(DynamoDBClient.prototype, "send")
  .mockImplementation((async (command: UpdateItemCommand) => {
    if (limiterDown) {
      throw new Error("limiter down");
    }
    const sk = command.input.Key?.sk?.S ?? "";
    const next = (counters.get(sk) ?? 0) + 1;
    counters.set(sk, next);
    return { Attributes: { count: { N: String(next) } } };
  }) as never);

const TWO_LINES = `import { Html, Text } from "@react-email/components";
export default function T() {
  return (
    <Html>
      <Text>First line</Text>
    </Html>
  );
}
`;

async function insertKey(organizationId: string, name: string) {
  const secret = `wraps_live_${randomBytes(20).toString("hex")}`;
  const id = `${PREFIX}-key-${name}`;
  await db.insert(apiKey).values({
    id,
    organizationId,
    name,
    keyHash: createHash("sha256").update(secret).digest("hex"),
    prefix: secret.slice(0, 14),
    permissions: [...FULL_ACCESS_PERMISSIONS],
    createdBy: ids.user,
  });
  keyIds.push(id);
  return secret;
}

let templateSeq = 0;
async function seedTemplate(
  overrides: Partial<typeof template.$inferInsert> = {},
  organizationId = ids.org
) {
  templateSeq += 1;
  const id = `${PREFIX}-t${templateSeq}`;
  await db.insert(template).values({
    id,
    organizationId,
    name: `Template ${templateSeq}`,
    slug: id,
    content: {},
    source: TWO_LINES,
    sourceFormat: "react-email",
    channel: "email",
    ...overrides,
  } as typeof template.$inferInsert);
  return id;
}

function get(path: string, token: string) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      headers: { authorization: `Bearer ${token}` },
    })
  );
}
const head = (id: string, token = SESSION_TOKEN) =>
  get(`/v1/templates/${id}/ops/head`, token);

/** Wait out the last seconds of a minute, so a seeded counter and the calls after it share one key. */
async function withinMinute() {
  const left = 60 - new Date().getUTCSeconds();
  if (left <= 8) {
    await new Promise((resolve) => setTimeout(resolve, (left + 1) * 1000));
  }
}

const planKeys = () =>
  [...counters.keys()].filter((k) => k.startsWith("minute:"));
const headKeys = () =>
  [...counters.keys()].filter((k) => k.startsWith("head:"));

beforeAll(async () => {
  ids = (await seedBaseOrg(PREFIX)).ids;
  apiKeySecret = await insertKey(ids.org, "full");
  outsideKeySecret = await insertKey(ids.otherOrg, "outside");
  await db.insert(session).values({
    id: `${PREFIX}-session`,
    token: SESSION_TOKEN,
    userId: ids.user,
    activeOrganizationId: ids.org,
    expiresAt: new Date(Date.now() + 3_600_000),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  vi.stubEnv("WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS", ids.org);
  resetRolloutCacheForTests();
});

afterAll(async () => {
  sendSpy.mockRestore();
  vi.unstubAllEnvs();
  resetRolloutCacheForTests();
  await db.delete(session).where(eq(session.id, `${PREFIX}-session`));
  await db
    .delete(template)
    .where(inArray(template.organizationId, [ids.org, ids.otherOrg]));
  await db.delete(apiKey).where(inArray(apiKey.id, keyIds));
  await cleanupBaseOrg(PREFIX);
});

beforeEach(() => {
  counters.clear();
  limiterDown = false;
  licence.selfHosted = false;
});

describe("GET /v1/templates/:id/ops/head", () => {
  it("answers the same lastSeq and currentBundleHash as GET /ops, and open drafts only", async () => {
    const id = await seedTemplate();
    await db.insert(templateDraft).values(
      ["open", "kept", "discarded"].map((status) => ({
        organizationId: ids.org,
        templateId: id,
        turnId: `turn-${status}`,
        source: "api",
        baseBundleHash: "x",
        baseEntry: TWO_LINES,
        entry: TWO_LINES,
        bundleHash: "x",
        status: status as "open",
      }))
    );
    const res = await head(id);
    expect(res.status).toBe(200);
    const body = await res.json();
    const ops = await (
      await get(`/v1/templates/${id}/ops`, SESSION_TOKEN)
    ).json();
    expect(body.lastSeq).toBe(ops.lastSeq);
    expect(body.currentBundleHash).toBe(ops.currentBundleHash);
    expect(body.currentBundleHash).toEqual(expect.any(String));
    expect(body.drafts).toEqual([
      expect.objectContaining({ turnId: "turn-open", status: "open" }),
    ]);
    expect(Object.keys(body.drafts[0]).sort()).toEqual([
      "status",
      "turnId",
      "updatedAt",
    ]);
    expect(Date.parse(body.draftsUpdatedAt)).not.toBeNaN();
    expect(Date.parse(body.updatedAt)).not.toBeNaN();
  });

  it("is 422 unsupported_template for an SMS template (the hook stops on it)", async () => {
    const id = await seedTemplate({ channel: "sms", source: "Hi {{name}}" });
    const res = await head(id);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ error: "unsupported_template" });
  });

  it("is 404 for another org's template and for an unknown id", async () => {
    const theirs = await seedTemplate({}, ids.otherOrg);
    expect((await head(theirs)).status).toBe(404);
    expect((await head(`${PREFIX}-nope`)).status).toBe(404);
  });

  it("is 401 without credentials", async () => {
    const id = await seedTemplate();
    const res = await app.handle(
      new Request(`http://localhost/v1/templates/${id}/ops/head`)
    );
    expect(res.status).toBe(401);
    expect(counters.size).toBe(0);
  });

  it("does not return rows from the op log", async () => {
    const id = await seedTemplate();
    await db.insert(templateOp).values({
      organizationId: ids.org,
      templateId: id,
      seq: 1,
      status: "committed",
      source: "api",
      ops: [],
      inverse: [],
      baseBundleHash: "a",
      resultBundleHash: "b",
    } as typeof templateOp.$inferInsert);
    const body = await (await head(id)).json();
    expect(body).not.toHaveProperty("ops");
    expect(body.lastSeq).toBe(1);
  });
});

describe("the head poll's limiter", () => {
  it("a session poll writes only its own counter, not the plan's minute counter", async () => {
    const id = await seedTemplate();
    const res = await head(id);
    expect(res.status).toBe(200);
    expect(planKeys()).toEqual([]);
    expect(headKeys()).toHaveLength(1);
    expect(headKeys()[0]).toContain(`head:${ids.user}:`);
  });

  it("the 121st session poll in a minute is 429 with the limiter's headers, whichever template it targets", async () => {
    await withinMinute();
    const a = await seedTemplate();
    const b = await seedTemplate();
    // 118 polls already counted this minute (a loop of 121 real requests can
    // cross a minute boundary): the next two, on two templates, are the 119th
    // and 120th.
    const key = `head:${ids.user}:${formatMinuteKey(new Date())}`;
    counters.set(key, HEAD_SESSION_PER_MINUTE - 2);
    expect((await head(a)).status).toBe(200);
    expect((await head(b)).status).toBe(200);
    const over = await head(a);
    expect(over.status).toBe(429);
    expect(await over.json()).toMatchObject({ error: "rate_limited" });
    expect(over.headers.get("retry-after")).not.toBeNull();
    expect(over.headers.get("x-ratelimit-limit")).toBe(
      String(HEAD_SESSION_PER_MINUTE)
    );
    expect((await head(b)).status).toBe(429);
    expect(planKeys()).toEqual([]);
  });

  it("an API-key poll moves the plan's minute counter, and is 429 over the free plan's 50", async () => {
    await withinMinute();
    const id = await seedTemplate();
    const first = await head(id, apiKeySecret);
    expect(first.status).toBe(200);
    expect(planKeys()).toHaveLength(1);
    expect(headKeys()).toEqual([]);
    const [minute] = planKeys();
    counters.set(minute as string, 49);
    const fiftieth = await head(id, apiKeySecret);
    expect(fiftieth.status).toBe(200);
    const over = await head(id, apiKeySecret);
    expect(over.status).toBe(429);
    expect(over.headers.get("x-ratelimit-limit")).toBe("50");
  });

  it("GET /ops still moves the plan's minute counter", async () => {
    const id = await seedTemplate();
    expect((await get(`/v1/templates/${id}/ops`, SESSION_TOKEN)).status).toBe(
      200
    );
    expect(planKeys()).toHaveLength(1);
  });

  it("an org outside the rollout gets 404, no rate-limit headers and no counter write", async () => {
    const theirs = await seedTemplate({}, ids.otherOrg);
    const res = await head(theirs, outsideKeySecret);
    expect(res.status).toBe(404);
    expect(
      [...res.headers.keys()].filter((k) => k.includes("ratelimit"))
    ).toEqual([]);
    expect(counters.size).toBe(0);
  });

  it("is not limited on self-host", async () => {
    licence.selfHosted = true;
    const id = await seedTemplate();
    const res = await head(id);
    expect(res.status).toBe(200);
    expect(counters.size).toBe(0);
  });

  it("fails open when DynamoDB errors", async () => {
    limiterDown = true;
    const id = await seedTemplate();
    expect((await head(id)).status).toBe(200);
    expect((await head(id, apiKeySecret)).status).toBe(200);
  });
});
