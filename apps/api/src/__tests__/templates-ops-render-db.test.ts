/**
 * Plan 089b: POST /v1/templates/:id/render through the real app (src/index.ts):
 * real auth with seeded API keys, the real rollout gate, the real DB (the
 * worktree's wt-* branch). The renderer is unset and NODE_ENV is "test", so
 * `renderWithRenderer` renders in process unless a test makes it fail the way
 * the Lambda path can (it is the only part of template-compiler mocked). The
 * DynamoDB limiter fails open unless a test makes it answer.
 *
 * File suffix `-db.test.ts` = real Neon test branch (no `@wraps/db` mocks).
 */
import { createHash, randomBytes } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { LambdaClient } from "@aws-sdk/client-lambda";
import { resetRolloutCacheForTests } from "@wraps/auth/rollout";
import {
  apiKey,
  auditLog,
  db,
  template,
  templateDraft,
  templateOp,
} from "@wraps/db";
import { inArray } from "drizzle-orm";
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
import { COMPILE_PER_MINUTE } from "../lib/compile-budget";
import {
  FULL_ACCESS_PERMISSIONS,
  READ_ONLY_PERMISSIONS,
} from "../services/api-keys";

const renderer = vi.hoisted(() => ({
  /** When set, renderWithRenderer rejects with this RendererError kind. */
  failWith: null as string | null,
  /** The rejection's message (the adapter's log line); a default otherwise. */
  failMessage: null as string | null,
  calls: [] as Array<{ organizationId: string; props: unknown }>,
  /** The options each call got (`nodeIds`, plan 091a). */
  opts: [] as unknown[],
}));

vi.mock("../lib/template-compiler", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../lib/template-compiler")>();
  return {
    ...actual,
    renderWithRenderer: vi.fn(
      (
        organizationId: string,
        ...rest: Parameters<typeof actual.renderWithRenderer> extends [
          string,
          ...infer R,
        ]
          ? R
          : never
      ) => {
        renderer.calls.push({ organizationId, props: rest[1] });
        renderer.opts.push(rest[2]);
        if (renderer.failWith !== null) {
          return Promise.reject(
            new actual.RendererError(
              renderer.failWith as never,
              renderer.failMessage ??
                `template renderer failed (${renderer.failWith}): internal detail`
            )
          );
        }
        return actual.renderWithRenderer(organizationId, ...rest);
      }
    ),
  };
});

// index.ts starts a local server unless it thinks it runs on Lambda; it
// reads this once, at import. Cleared after, so the adapter's in-process
// branch (off Lambda, outside production) renders.
vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "templates-ops-render-db-test");
const { app } = await import("../index");
vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "");

const PREFIX = `trnd-${crypto.randomUUID().slice(0, 8)}`;

let ids: Awaited<ReturnType<typeof seedBaseOrg>>["ids"];
const keys: Record<string, string> = {};
const keyIds: string[] = [];

/** The DynamoDB counter command; `sk` tells the compile budget from the plan limiter. */
type CounterCommand = { input?: { Key?: { sk?: { S?: string } } } };
/** Each call answers the next DynamoDB counter read; a rejection is the limiter being down. */
let limiter: (cmd: CounterCommand) => Promise<unknown> = () =>
  Promise.reject(new Error("limiter down"));
const sendSpy = vi
  .spyOn(DynamoDBClient.prototype, "send")
  .mockImplementation(((cmd: CounterCommand) => limiter(cmd)) as never);

/** Over the compile budget only: the plan's request limiter stays at 1. */
function overBudget() {
  limiter = (cmd) =>
    Promise.resolve({
      Attributes: {
        count: {
          N: cmd.input?.Key?.sk?.S?.startsWith("compile:")
            ? String(COMPILE_PER_MINUTE + 1)
            : "1",
        },
      },
    });
}

const GREETING = `import { Html, Text } from "@react-email/components";
export default function G({ name }) {
  return (
    <Html>
      <Text>Hello {name}</Text>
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
    source: GREETING,
    sourceFormat: "react-email",
    channel: "email",
    testData: { name: "Row" },
    ...overrides,
  } as typeof template.$inferInsert);
  return id;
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
    // biome-ignore lint/suspicious/noExplicitAny: test reads of JSON bodies
    body: (text ? JSON.parse(text) : null) as any,
  };
}

const renderPath = (id: string) => `/v1/templates/${id}/render`;

async function snapshot(res: Response) {
  return {
    status: res.status,
    headers: [...res.headers.entries()],
    body: await res.text(),
  };
}

beforeAll(async () => {
  const fixture = await seedBaseOrg(PREFIX);
  ids = fixture.ids;
  keys.full = await insertKey(ids.org, "full", [...FULL_ACCESS_PERMISSIONS]);
  keys.readonly = await insertKey(ids.org, "readonly", [
    ...READ_ONLY_PERMISSIONS,
  ]);
  keys.noTemplates = await insertKey(ids.org, "no-templates", [
    "contacts:read",
  ]);
  keys.outside = await insertKey(ids.otherOrg, "outside", [
    ...FULL_ACCESS_PERMISSIONS,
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
  renderer.failWith = null;
  renderer.failMessage = null;
  renderer.calls.length = 0;
  renderer.opts.length = 0;
});

afterEach(() => {
  renderer.failWith = null;
});

describe("an org outside the rollout", () => {
  it("gets a 404 byte-identical to an unknown route, with a valid or an invalid body", async () => {
    const id = await seedTemplate();
    for (const body of [
      { testData: { name: "x" } },
      undefined,
      { testData: "not-an-object", extra: 1 },
    ]) {
      const unknown = await snapshot(
        await call("POST", "/v1/no-such-route-xyz", { key: keys.outside, body })
      );
      expect(unknown.status).toBe(404);
      const gated = await snapshot(
        await call("POST", renderPath(id), { key: keys.outside, body })
      );
      expect({ sent: body, ...gated }).toEqual({ sent: body, ...unknown });
    }
    expect(renderer.calls).toEqual([]);
  });
});

describe("POST /v1/templates/:id/render", () => {
  it("renders the saved template with the row's testData, and returns its bundleHash", async () => {
    const id = await seedTemplate();
    const tree = await json("GET", `/v1/templates/${id}/tree`);
    const res = await json("POST", renderPath(id));
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual([
      "bundleHash",
      "html",
      "issues",
      "text",
    ]);
    expect(res.body.issues).toEqual([]);
    expect(res.body.html).toContain("Hello <!-- -->Row");
    expect(res.body.text).toContain("Hello Row");
    expect(res.body.bundleHash).toBe(tree.body.bundleHash);
    expect(renderer.calls).toEqual([
      { organizationId: ids.org, props: { name: "Row" } },
    ]);
  });

  it("renders with the body's testData when given", async () => {
    const id = await seedTemplate();
    const res = await json("POST", renderPath(id), {
      body: { testData: { name: "Body" } },
    });
    expect(res.status).toBe(200);
    expect(res.body.html).toContain("Hello <!-- -->Body");
  });

  it("allows a read-only key: render writes nothing", async () => {
    const id = await seedTemplate();
    const res = await json("POST", renderPath(id), { key: keys.readonly });
    expect(res.status).toBe(200);
    expect(res.body.html).toContain("Hello <!-- -->Row");
  });

  it("renders an open draft's entry with turnId, and the draft's bundleHash", async () => {
    const id = await seedTemplate();
    const tree = await json("GET", `/v1/templates/${id}/tree`);
    const textNode = (
      tree.body.nodes as Array<{ id: string; kind: string; value?: string }>
    ).find((n) => n.kind === "text" && n.value?.includes("Hello"));
    expect(textNode).toBeDefined();
    const staged = await json("POST", `/v1/templates/${id}/ops`, {
      body: {
        bundleHash: tree.body.bundleHash,
        turnId: "turn-r",
        ops: [{ op: "setText", id: textNode?.id, text: "Goodbye " }],
      },
    });
    expect(staged.status).toBe(200);

    const draft = await json("POST", renderPath(id), {
      body: { turnId: "turn-r" },
    });
    expect(draft.status).toBe(200);
    expect(draft.body.html).toContain("Goodbye");
    expect(draft.body.bundleHash).toBe(staged.body.bundleHash);

    // The saved template is unchanged.
    const saved = await json("POST", renderPath(id));
    expect(saved.body.html).toContain("Hello");
    expect(saved.body.html).not.toContain("Goodbye");
  });

  it("is 404 for a turnId that names no open draft", async () => {
    const id = await seedTemplate();
    const res = await json("POST", renderPath(id), {
      body: { turnId: "turn-none" },
    });
    expect(res).toMatchObject({
      status: 404,
      body: { error: "not_found", message: "Draft not found" },
    });
    expect(renderer.calls).toEqual([]);
  });

  it("is 404 for another org's template", async () => {
    const id = await seedTemplate({ organizationId: ids.otherOrg });
    const res = await json("POST", renderPath(id));
    expect(res.status).toBe(404);
    expect(renderer.calls).toEqual([]);
  });

  it("is 422 unsupported_template for an SMS template", async () => {
    const id = await seedTemplate({ channel: "sms", source: "Hi {{name}}" });
    const res = await json("POST", renderPath(id));
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("unsupported_template");
    expect(renderer.calls).toEqual([]);
  });

  it("is 422 invalid_request for a bad body, testData over the cap included", async () => {
    const id = await seedTemplate();
    for (const body of [
      { testData: "x" },
      { turnId: "has spaces" },
      { extra: 1 },
      { testData: { s: "x".repeat(6 * 256_000 + 1) } },
    ]) {
      const res = await json("POST", renderPath(id), { body });
      expect({ body: Object.keys(body), status: res.status }).toEqual({
        body: Object.keys(body),
        status: 422,
      });
      expect(res.body.error).toBe("invalid_request");
    }
    expect(renderer.calls).toEqual([]);
  });

  it("an unparseable entry renders to the engine's issue, with no bundleHash", async () => {
    const id = await seedTemplate({ source: "export default function (" });
    const res = await json("POST", renderPath(id));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ html: "", text: "", bundleHash: null });
    expect(res.body.issues[0].at).toBe("module");
  });

  it("answers 429 over the compile budget, before rendering", async () => {
    const id = await seedTemplate();
    overBudget();
    const res = await json("POST", renderPath(id));
    expect(res.status).toBe(429);
    expect(renderer.calls).toEqual([]);
  });

  it("answers 503 render_unavailable when an old renderer refuses the render input", async () => {
    const id = await seedTemplate();
    renderer.failWith = "refused";
    // The adapter's message for an old renderer's answer (template-compiler.ts).
    renderer.failMessage =
      "template renderer refused the input: invalid input: (root) unrecognized_keys";
    const res = await json("POST", renderPath(id));
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("render_unavailable");
  });

  it("maps any other refusal like the compile route, not to render_unavailable", async () => {
    const id = await seedTemplate();
    renderer.failWith = "refused";
    renderer.failMessage =
      "template renderer refused the input: invalid input: props custom";
    const res = await json("POST", renderPath(id));
    expect({ status: res.status, body: res.body }).toMatchObject({
      status: 502,
      body: { error: "render_failed", kind: "refused" },
    });
  });

  it("maps every other renderer failure like the compile route, with a code, the kind and a fixed message", async () => {
    const id = await seedTemplate();
    for (const [kind, status] of [
      ["verification", 502],
      ["timeout", 504],
      ["throttled", 503],
      ["over_cap", 413],
      ["not_configured", 503],
      ["crashed", 502],
    ] as const) {
      renderer.failWith = kind;
      const res = await json("POST", renderPath(id));
      expect({ kind, status: res.status, error: res.body.error }).toEqual({
        kind,
        status,
        error: "render_failed",
      });
      expect(res.body.kind).toBe(kind);
      expect(typeof res.body.message).toBe("string");
      expect(res.body.message.length).toBeGreaterThan(0);
      // The adapter's log line, which can carry renderer-controlled text,
      // never reaches the caller.
      expect(JSON.stringify(res.body)).not.toContain("internal detail");
    }
  });

  it("is 422 invalid_request, without calling the renderer, for stored testData over the cap", async () => {
    const id = await seedTemplate({
      testData: { s: "x".repeat(6 * 256_000 + 1) },
    });
    const res = await json("POST", renderPath(id));
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("invalid_request");
    expect(res.body.message).not.toContain("xxxx");
    expect(renderer.calls).toEqual([]);
    // Body testData replaces it.
    const ok = await json("POST", renderPath(id), {
      body: { testData: { name: "Body" } },
    });
    expect(ok.status).toBe(200);
  });
});

describe("POST /v1/templates/:id/render with nodeIds (plan 091a)", () => {
  const ID_ATTR = /data-node-id="([^"]*)"/g;
  const idsOf = (html: string) =>
    [...html.matchAll(ID_ATTR)].map((m) => m[1] as string);

  /**
   * Route the adapter through its Lambda path, with `answer` standing in for
   * the renderer. Returns the payloads the API sent.
   */
  let lambdaSpy: { mockRestore(): void } | null = null;
  function viaRenderer(answer: (payload: Record<string, unknown>) => unknown) {
    lambdaSpy?.mockRestore();
    vi.stubEnv("TEMPLATE_RENDERER_FUNCTION", "wraps-renderer-test");
    const payloads: Record<string, unknown>[] = [];
    lambdaSpy = vi
      .spyOn(LambdaClient.prototype, "send")
      .mockImplementation(((cmd: { input: { Payload: Uint8Array } }) => {
        const payload = JSON.parse(
          new TextDecoder().decode(cmd.input.Payload)
        ) as Record<string, unknown>;
        payloads.push(payload);
        return Promise.resolve({
          Payload: new TextEncoder().encode(JSON.stringify(answer(payload))),
        });
      }) as never);
    return { payloads };
  }

  afterEach(() => {
    lambdaSpy?.mockRestore();
    lambdaSpy = null;
    vi.stubEnv("TEMPLATE_RENDERER_FUNCTION", "");
  });

  it("returns html whose data-node-ids are the tree's node ids, in the same response shape", async () => {
    const id = await seedTemplate();
    const tree = await json("GET", `/v1/templates/${id}/tree`);
    const res = await json("POST", renderPath(id), { body: { nodeIds: true } });
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual([
      "bundleHash",
      "html",
      "issues",
      "text",
    ]);
    expect(res.body.issues).toEqual([]);
    const treeIds = new Set(
      (tree.body.nodes as Array<{ id: string; kind: string }>).map((n) => n.id)
    );
    const elementIds = (tree.body.nodes as Array<{ id: string; kind: string }>)
      .filter((n) => n.kind === "element")
      .map((n) => n.id);
    const ids = idsOf(res.body.html);
    expect(ids.filter((x) => !treeIds.has(x))).toEqual([]);
    expect([...ids].sort()).toEqual([...elementIds].sort());
    expect(res.body.bundleHash).toBe(tree.body.bundleHash);
    expect(renderer.opts).toEqual([expect.objectContaining({ nodeIds: true })]);

    const plain = await json("POST", renderPath(id));
    expect(plain.body.html).not.toContain("data-node-id");
    expect(res.body.html.replace(/ data-node-id="[^"]*"/g, "")).toBe(
      plain.body.html
    );
  });

  it("sends the renderer no nodeIds key for a plain render, and nodeIds: true when asked", async () => {
    const id = await seedTemplate();
    const ok = { html: "", text: "", issues: [{ at: "root", message: "x" }] };
    const { payloads } = viaRenderer(() => ok);
    expect((await json("POST", renderPath(id))).status).toBe(200);
    expect(
      (await json("POST", renderPath(id), { body: { nodeIds: false } })).status
    ).toBe(200);
    expect(
      (await json("POST", renderPath(id), { body: { nodeIds: true } })).status
    ).toBe(200);
    expect(payloads.map((p) => Object.hasOwn(p, "nodeIds"))).toEqual([
      false,
      false,
      true,
    ]);
    expect(payloads[2]?.nodeIds).toBe(true);
  });

  it("rejects a renderer's id that isn't one of the template's as 502 verification", async () => {
    const id = await seedTemplate();
    const real = await json("POST", renderPath(id), {
      body: { nodeIds: true },
    });
    const html = real.body.html as string;
    const first = idsOf(html)[0] as string;
    const forged = html.replace(
      `data-node-id="${first}"`,
      `data-node-id="0.9#ffffff"`
    );
    expect(forged).not.toBe(html);

    viaRenderer(() => ({ html: forged, text: "", issues: [] }));
    const res = await json("POST", renderPath(id), { body: { nodeIds: true } });
    expect({ status: res.status, body: res.body }).toMatchObject({
      status: 502,
      body: { error: "render_failed", kind: "verification" },
    });

    // The real ids pass the same check through the same path.
    viaRenderer(() => ({ html, text: "", issues: [] }));
    const passed = await json("POST", renderPath(id), {
      body: { nodeIds: true },
    });
    expect(passed.status).toBe(200);
    expect(passed.body.html).toBe(html);
  });

  it("answers 503 render_unavailable when a renderer from before node ids refuses the key", async () => {
    const id = await seedTemplate();
    const { payloads } = viaRenderer((p) =>
      Object.hasOwn(p, "nodeIds")
        ? { error: "invalid input: (root) unrecognized_keys" }
        : { html: "", text: "", issues: [{ at: "root", message: "x" }] }
    );
    const res = await json("POST", renderPath(id), { body: { nodeIds: true } });
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("render_unavailable");
    // A plain render still works against that renderer.
    expect((await json("POST", renderPath(id))).status).toBe(200);
    expect(payloads).toHaveLength(2);
  });

  it("is 422 invalid_request for a nodeIds that isn't a boolean", async () => {
    const id = await seedTemplate();
    const res = await json("POST", renderPath(id), {
      body: { nodeIds: "yes" },
    });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("invalid_request");
    expect(renderer.calls).toEqual([]);
  });
});

describe("gate order: rollout, permission, body, budget, load", () => {
  it("a key without templates:read gets 403 even with an invalid body", async () => {
    const id = await seedTemplate();
    const res = await json("POST", renderPath(id), {
      key: keys.noTemplates,
      body: { testData: "x" },
    });
    expect(res.status).toBe(403);
  });

  it("an invalid body is 422 even over the compile budget", async () => {
    const id = await seedTemplate();
    overBudget();
    const res = await json("POST", renderPath(id), { body: { testData: "x" } });
    expect(res.status).toBe(422);
  });

  it("an unknown template is 429 over the compile budget, not 404", async () => {
    overBudget();
    const res = await json("POST", renderPath(`${PREFIX}-missing`));
    expect(res.status).toBe(429);
  });

  it("writes no op, draft or audit row", async () => {
    const id = await seedTemplate();
    expect((await json("POST", renderPath(id))).status).toBe(200);
    expect(
      await db
        .select()
        .from(templateOp)
        .where(inArray(templateOp.templateId, [id]))
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(templateDraft)
        .where(inArray(templateDraft.templateId, [id]))
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(auditLog)
        .where(inArray(auditLog.resourceId, [id]))
    ).toEqual([]);
  });
});
