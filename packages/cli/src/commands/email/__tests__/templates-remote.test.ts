/**
 * Tests for `wraps email templates list|get|pull|publish|duplicate`
 * (commands/email/templates/remote.ts).
 *
 * The API target and clack are mocked; `fetch` is stubbed, so no test reaches
 * the network. `pull` writes files, so it runs against a mkdtemp directory
 * under os.tmpdir(), never the repo.
 */

import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { log } from "@clack/prompts";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  createFakeApi,
  createProject,
  type FakeApi,
  type Project,
  sha,
} from "../../../__tests__/helpers/fake-templates-api.js";
import {
  checkApiTarget,
  resolveApiTarget,
} from "../../../utils/shared/api-target.js";
import { setJsonMode } from "../../../utils/shared/json-output.js";
import { templatesPush } from "../templates/push.js";
import {
  templatesDelete,
  templatesDuplicate,
  templatesGet,
  templatesList,
  templatesPublish,
  templatesPull,
} from "../templates/remote.js";

vi.mock("@clack/prompts");
vi.mock("../../../telemetry/events.js", () => ({ trackCommand: vi.fn() }));
vi.mock("../../../utils/shared/aws.js", () => ({
  validateAWSCredentialsWithDetails: vi.fn(async () => ({
    identity: { accountId: "123456789012" },
  })),
}));
vi.mock("../../../utils/shared/region-resolver.js", () => ({
  resolveRegionForCommand: vi.fn(async () => "us-east-1"),
}));
vi.mock("@aws-sdk/client-sesv2", () => {
  class Command {
    constructor(readonly input: unknown) {}
  }
  return {
    SESv2Client: class {
      send = async () => ({});
      destroy() {}
    },
    CreateEmailTemplateCommand: class extends Command {},
    UpdateEmailTemplateCommand: class extends Command {},
  };
});
vi.mock("../../../utils/shared/api-target.js", () => ({
  resolveApiTarget: vi.fn(),
  checkApiTarget: vi.fn(),
}));

const API = "https://api.test";
const TOKEN = "wraps_test";

type Envelope = {
  success: boolean;
  command: string;
  data?: Record<string, unknown>;
  error?: { code: string; message: string; suggestion?: string };
};

const DETAIL_KEYS = [
  "channel",
  "compiledHtml",
  "compiledText",
  "createdAt",
  "description",
  "emailType",
  "id",
  "lastEditedFrom",
  "name",
  "previewText",
  "publishedAt",
  "slug",
  "source",
  "sourceHash",
  "status",
  "subject",
  "updatedAt",
  "variables",
];

const fetchMock = vi.fn();
let logSpy: ReturnType<typeof vi.spyOn>;

function res(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function template(overrides: Record<string, unknown> = {}) {
  return {
    id: "tpl_1",
    name: "Welcome",
    description: null,
    subject: "Welcome aboard",
    previewText: null,
    emailType: "marketing",
    channel: "email",
    status: "PUBLISHED",
    slug: "welcome",
    publishedAt: "2026-10-01T00:00:00.000Z",
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-10-02T00:00:00.000Z",
    sourceHash: "abc123",
    variables: [],
    lastEditedFrom: "api",
    source: "export default function Welcome() {}",
    compiledHtml: "<p>hi</p>",
    compiledText: "hi",
    ...overrides,
  };
}

/** The single JSON envelope a command printed. Fails if it printed anything else. */
function envelope(): Envelope {
  const lines = logSpy.mock.calls.map((c) => String(c[0]));
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]) as Envelope;
}

function expectSuccess(command: string): Envelope {
  const env = envelope();
  expect(env.success).toBe(true);
  expect(env.command).toBe(command);
  expect(process.exitCode).toBeUndefined();
  return env;
}

function expectFailure(command: string, code: string): Envelope {
  const env = envelope();
  expect(env.success).toBe(false);
  expect(env.command).toBe(command);
  expect(env.error?.code).toBe(code);
  expect(env.error?.message).toBeTruthy();
  expect(env.error?.suggestion).toBeTruthy();
  expect(process.exitCode).toBe(1);
  return env;
}

/** [url, init] of the Nth fetch call. */
function requestAt(n: number): [string, { method?: string; body?: string }] {
  return fetchMock.mock.calls[n] as [
    string,
    { method?: string; body?: string },
  ];
}

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;
  setJsonMode(true);
  logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(resolveApiTarget).mockResolvedValue({
    apiBase: API,
    appUrl: "https://app.test",
    token: TOKEN,
    selfhosted: false,
    loginCommand: "wraps auth login",
  });
  vi.mocked(checkApiTarget).mockReturnValue({
    ok: true,
    target: {
      apiBase: API,
      appUrl: "https://app.test",
      token: TOKEN,
      selfhosted: false,
      loginCommand: "wraps auth login",
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  logSpy.mockRestore();
  process.exitCode = undefined;
});

describe("templatesList", () => {
  it("returns templates and nextCursor, with fixed keys", async () => {
    fetchMock.mockResolvedValueOnce(
      res(200, {
        data: [template(), template({ id: "tpl_2", slug: "receipt" })],
        nextCursor: "cur_2",
      })
    );

    await templatesList({ limit: "2", json: true, token: TOKEN });

    const env = expectSuccess("email.templates.list");
    expect(Object.keys(env.data ?? {}).sort()).toEqual([
      "nextCursor",
      "templates",
    ]);
    expect(env.data?.nextCursor).toBe("cur_2");
    const items = env.data?.templates as Array<Record<string, unknown>>;
    expect(items[0]).toMatchObject({ id: "tpl_1", slug: "welcome" });
    expect(Object.keys(items[0]).sort()).toEqual([
      "channel",
      "createdAt",
      "description",
      "emailType",
      "id",
      "name",
      "previewText",
      "publishedAt",
      "slug",
      "status",
      "subject",
      "updatedAt",
    ]);
    expect(requestAt(0)[0]).toBe(`${API}/v1/templates?limit=2`);
    expect(requestAt(0)[1]).toMatchObject({ method: "GET" });
  });

  it("passes cursor, status, channel and search through to the API", async () => {
    fetchMock.mockResolvedValueOnce(res(200, { data: [], nextCursor: null }));

    await templatesList({
      cursor: "cur_2",
      status: "published",
      channel: "email",
      search: "welcome",
      json: true,
    });

    const url = new URL(requestAt(0)[0]);
    expect(url.pathname).toBe("/v1/templates");
    expect(url.searchParams.get("cursor")).toBe("cur_2");
    expect(url.searchParams.get("status")).toBe("PUBLISHED");
    expect(url.searchParams.get("channel")).toBe("email");
    expect(url.searchParams.get("search")).toBe("welcome");
    expect(process.exitCode).toBeUndefined();
  });

  it("rejects an out-of-range limit before any request", async () => {
    await templatesList({ limit: "500", json: true });

    expectFailure("email.templates.list", "VALIDATION_FAILED");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects an unknown status before any request", async () => {
    await templatesList({ status: "NOPE", json: true });

    expectFailure("email.templates.list", "VALIDATION_FAILED");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps 403 to FORBIDDEN", async () => {
    fetchMock.mockResolvedValueOnce(
      res(403, { error: "Forbidden", code: "FORBIDDEN" })
    );

    await templatesList({ json: true });

    expectFailure("email.templates.list", "FORBIDDEN");
  });

  it("maps 429 to RATE_LIMITED", async () => {
    fetchMock.mockResolvedValueOnce(
      res(429, { error: "Rate limit exceeded: 60 requests per minute" })
    );

    await templatesList({ json: true });

    const env = expectFailure("email.templates.list", "RATE_LIMITED");
    expect(env.error?.message).toContain("Rate limit exceeded");
  });

  it("maps 5xx to SERVER_ERROR", async () => {
    fetchMock.mockResolvedValueOnce(
      res(500, {
        error: "Internal server error",
        code: "INTERNAL_ERROR",
        requestId: "req_9",
      })
    );

    await templatesList({ json: true });

    const env = expectFailure("email.templates.list", "SERVER_ERROR");
    expect(env.error?.suggestion).toContain("req_9");
  });

  it("maps other 4xx to API_ERROR", async () => {
    fetchMock.mockResolvedValueOnce(res(418, { error: "teapot" }));

    await templatesList({ json: true });

    expectFailure("email.templates.list", "API_ERROR");
  });

  it("maps a network failure to NETWORK_ERROR", async () => {
    fetchMock.mockRejectedValueOnce(
      new Error("getaddrinfo ENOTFOUND api.test")
    );

    await templatesList({ json: true });

    expectFailure("email.templates.list", "NETWORK_ERROR");
  });

  it("reports a missing token as NOT_AUTHENTICATED without a request", async () => {
    vi.mocked(checkApiTarget).mockReturnValueOnce({
      ok: false,
      reason: "No API token",
      suggestion: "Run: wraps auth login",
    });

    await templatesList({ json: true });

    expectFailure("email.templates.list", "NOT_AUTHENTICATED");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps 401 to NOT_AUTHENTICATED", async () => {
    fetchMock.mockResolvedValueOnce(
      res(401, { error: "Unauthorized", code: "UNAUTHORIZED" })
    );

    await templatesList({ json: true });

    expectFailure("email.templates.list", "NOT_AUTHENTICATED");
  });

  it("prints human output and an error without JSON when not in JSON mode", async () => {
    setJsonMode(false);
    fetchMock.mockResolvedValueOnce(res(404, { error: "nope" }));

    await templatesList({});

    expect(process.exitCode).toBe(1);
    expect(logSpy).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith("nope");
  });
});

describe("templatesGet", () => {
  it("returns the full template with fixed keys", async () => {
    fetchMock.mockResolvedValueOnce(res(200, template()));

    await templatesGet({ id: "tpl_1", json: true });

    const env = expectSuccess("email.templates.get");
    expect(Object.keys(env.data ?? {}).sort()).toEqual(DETAIL_KEYS);
    expect(env.data).toMatchObject({
      id: "tpl_1",
      slug: "welcome",
      source: expect.any(String),
    });
    expect(requestAt(0)[0]).toBe(`${API}/v1/templates/tpl_1?source=true`);
  });

  it("omits source when --without-source is set and keeps the keys", async () => {
    fetchMock.mockResolvedValueOnce(
      res(
        200,
        template({
          source: undefined,
          compiledHtml: undefined,
          compiledText: undefined,
        })
      )
    );

    await templatesGet({ id: "tpl_1", withoutSource: true, json: true });

    const env = expectSuccess("email.templates.get");
    expect(Object.keys(env.data ?? {}).sort()).toEqual(DETAIL_KEYS);
    expect(env.data).toMatchObject({
      source: null,
      compiledHtml: null,
      compiledText: null,
    });
    expect(requestAt(0)[0]).toBe(`${API}/v1/templates/tpl_1?source=false`);
  });

  it("requires an id before any request", async () => {
    await templatesGet({ json: true });

    expectFailure("email.templates.get", "MISSING_REQUIRED_FLAG");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps 404 to NOT_FOUND", async () => {
    fetchMock.mockResolvedValueOnce(
      res(404, { error: "Template not found", code: "NOT_FOUND" })
    );

    await templatesGet({ id: "tpl_missing", json: true });

    const env = expectFailure("email.templates.get", "NOT_FOUND");
    expect(env.error?.message).toBe("Template not found");
  });

  it("reads the message field of a 409 body, not the bare error word", async () => {
    fetchMock.mockResolvedValueOnce(
      res(409, { error: "conflict", message: "slug already exists" })
    );

    await templatesGet({ id: "tpl_1", json: true });

    const env = expectFailure("email.templates.get", "CONFLICT");
    expect(env.error?.message).toBe("slug already exists");
  });

  it("encodes the id in the path", async () => {
    fetchMock.mockResolvedValueOnce(res(404, { error: "Template not found" }));

    await templatesGet({ id: "a/b c", json: true });

    expect(requestAt(0)[0]).toBe(`${API}/v1/templates/a%2Fb%20c?source=true`);
  });
});

describe("templatesPublish", () => {
  it("refuses without --yes and makes zero requests", async () => {
    await templatesPublish({ id: "tpl_1", json: true, awsAccountId: "acct_1" });

    expectFailure("email.templates.publish", "CONFIRMATION_REQUIRED");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requires an id before any request", async () => {
    await templatesPublish({ yes: true, json: true });

    expectFailure("email.templates.publish", "MISSING_REQUIRED_FLAG");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("publishes through the named AWS account with --yes", async () => {
    fetchMock.mockResolvedValueOnce(
      res(200, {
        success: true,
        sesTemplateName: "welcome",
        publishedAt: "2026-10-27T00:00:00.000Z",
      })
    );

    await templatesPublish({
      id: "tpl_1",
      yes: true,
      awsAccountId: "acct_1",
      json: true,
    });

    const env = expectSuccess("email.templates.publish");
    expect(Object.keys(env.data ?? {}).sort()).toEqual([
      "awsAccountId",
      "id",
      "publishedAt",
      "sesTemplateName",
    ]);
    expect(env.data).toMatchObject({
      id: "tpl_1",
      awsAccountId: "acct_1",
      sesTemplateName: "welcome",
    });
    const [url, init] = requestAt(0);
    expect(url).toBe(`${API}/v1/templates/tpl_1/publish`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ awsAccountId: "acct_1" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("resolves the only connected AWS account from health when no flag is given", async () => {
    fetchMock
      .mockResolvedValueOnce(
        res(200, {
          status: "healthy",
          checkedAt: null,
          accounts: [{ id: "acct_only", region: "us-east-1" }],
        })
      )
      .mockResolvedValueOnce(
        res(200, {
          success: true,
          sesTemplateName: "welcome",
          publishedAt: "2026-10-27T00:00:00.000Z",
        })
      );

    await templatesPublish({ id: "tpl_1", yes: true, json: true });

    const env = expectSuccess("email.templates.publish");
    expect(env.data?.awsAccountId).toBe("acct_only");
    expect(requestAt(0)[0]).toBe(`${API}/v1/account/health`);
    expect(JSON.parse(String(requestAt(1)[1].body))).toEqual({
      awsAccountId: "acct_only",
    });
  });

  it("refuses to guess when several AWS accounts are connected", async () => {
    fetchMock.mockResolvedValueOnce(
      res(200, {
        status: "healthy",
        checkedAt: null,
        accounts: [
          { id: "acct_1", region: "us-east-1" },
          { id: "acct_2", region: "eu-west-1" },
        ],
      })
    );

    await templatesPublish({ id: "tpl_1", yes: true, json: true });

    const env = expectFailure(
      "email.templates.publish",
      "MISSING_REQUIRED_FLAG"
    );
    expect(env.error?.message).toContain("acct_1");
    expect(env.error?.message).toContain("acct_2");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports NO_AWS_ACCOUNT when none is connected", async () => {
    fetchMock.mockResolvedValueOnce(
      res(200, { status: "unknown", checkedAt: null, accounts: [] })
    );

    await templatesPublish({ id: "tpl_1", yes: true, json: true });

    expectFailure("email.templates.publish", "NO_AWS_ACCOUNT");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("maps a missing AWS account (404) to NOT_FOUND", async () => {
    fetchMock.mockResolvedValueOnce(
      res(404, { error: "AWS account not found", code: "NOT_FOUND" })
    );

    await templatesPublish({
      id: "tpl_1",
      yes: true,
      awsAccountId: "acct_x",
      json: true,
    });

    const env = expectFailure("email.templates.publish", "NOT_FOUND");
    expect(env.error?.message).toBe("AWS account not found");
  });

  it("maps a publish validation failure (400) to VALIDATION_FAILED", async () => {
    fetchMock.mockResolvedValueOnce(
      res(400, {
        error:
          "Template must be compiled before publishing. Provide compiledHtml.",
        code: "BAD_REQUEST",
      })
    );

    await templatesPublish({
      id: "tpl_1",
      yes: true,
      awsAccountId: "acct_1",
      json: true,
    });

    expectFailure("email.templates.publish", "VALIDATION_FAILED");
  });

  it("on a 409 says what to change instead of retrying", async () => {
    const message =
      'This template was pushed from the CLI, and "Welcome" already exists in SES in this AWS account and region, so Wraps won\'t overwrite it. Update it with `wraps email templates push`.';
    fetchMock.mockResolvedValueOnce(res(409, { error: message }));

    await templatesPublish({
      id: "tpl_1",
      yes: true,
      awsAccountId: "acct_1",
      json: true,
    });

    const env = expectFailure("email.templates.publish", "CONFLICT");
    expect(env.error?.message).toBe(message);
    expect(env.error?.suggestion).toContain("rename the template");
    expect(env.error?.suggestion).toContain("wraps email templates push");
    expect(env.error?.suggestion).not.toMatch(/retry/i);
  });

  it("maps 403 to FORBIDDEN", async () => {
    fetchMock.mockResolvedValueOnce(res(403, { error: "Forbidden" }));

    await templatesPublish({
      id: "tpl_1",
      yes: true,
      awsAccountId: "acct_1",
      json: true,
    });

    expectFailure("email.templates.publish", "FORBIDDEN");
  });
});

describe("templatesDuplicate", () => {
  it("creates a draft copy and returns the detail shape", async () => {
    fetchMock.mockResolvedValueOnce(
      res(
        201,
        template({
          id: "tpl_2",
          name: "Welcome (Copy)",
          status: "DRAFT",
          slug: null,
        })
      )
    );

    await templatesDuplicate({ id: "tpl_1", json: true });

    const env = expectSuccess("email.templates.duplicate");
    expect(Object.keys(env.data ?? {}).sort()).toEqual(DETAIL_KEYS);
    expect(env.data).toMatchObject({
      id: "tpl_2",
      status: "DRAFT",
      slug: null,
    });
    const [url, init] = requestAt(0);
    expect(url).toBe(`${API}/v1/templates/tpl_1/duplicate`);
    expect(init.method).toBe("POST");
  });

  it("requires an id before any request", async () => {
    await templatesDuplicate({ json: true });

    expectFailure("email.templates.duplicate", "MISSING_REQUIRED_FLAG");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("maps 404 to NOT_FOUND", async () => {
    fetchMock.mockResolvedValueOnce(res(404, { error: "Template not found" }));

    await templatesDuplicate({ id: "tpl_missing", json: true });

    expectFailure("email.templates.duplicate", "NOT_FOUND");
  });
});

describe("templatesPull", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "templates-pull-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const pullRow = (overrides: Record<string, unknown> = {}) => ({
    id: "tpl_1",
    slug: "welcome",
    source: "export default function Welcome() {}\n",
    subject: "Welcome",
    emailType: "marketing",
    channel: "email",
    variables: [],
    sourceHash: "hash_1",
    status: "PUBLISHED",
    updatedAt: "2026-10-02T00:00:00.000Z",
    lastEditedFrom: "api",
    ...overrides,
  });

  it("dry run lists what would be written and writes nothing", async () => {
    fetchMock.mockResolvedValueOnce(
      res(200, { templates: [pullRow()], nextCursor: null })
    );

    await templatesPull({ outDir: dir, dryRun: true, json: true });

    const env = expectSuccess("email.templates.pull");
    expect(Object.keys(env.data ?? {}).sort()).toEqual([
      "dryRun",
      "editedElsewhere",
      "files",
      "library",
      "localEdits",
      "outDir",
      "skipped",
    ]);
    expect(env.data?.dryRun).toBe(true);
    const files = env.data?.files as Array<Record<string, unknown>>;
    expect(files).toEqual([
      expect.objectContaining({
        id: "tpl_1",
        slug: "welcome",
        exists: false,
        written: false,
      }),
    ]);
    expect(await readdir(dir)).toEqual([]);
    expect(requestAt(0)[0]).toBe(
      `${API}/v1/templates/pull?limit=200&source=true`
    );
  });

  it("writes the source byte-for-byte as <slug>.tsx", async () => {
    const source = "export default function Welcome() {}\n";
    fetchMock.mockResolvedValueOnce(
      res(200, { templates: [pullRow({ source })], nextCursor: null })
    );

    await templatesPull({ outDir: dir, json: true });

    expectSuccess("email.templates.pull");
    expect(await readFile(join(dir, "welcome.tsx"), "utf8")).toBe(source);
  });

  it("refuses to overwrite an existing file without --yes and writes nothing", async () => {
    await writeFile(join(dir, "welcome.tsx"), "local edit", "utf8");
    fetchMock.mockResolvedValueOnce(
      res(200, {
        templates: [pullRow(), pullRow({ id: "tpl_2", slug: "receipt" })],
        nextCursor: null,
      })
    );

    await templatesPull({ outDir: dir, json: true });

    const env = expectFailure("email.templates.pull", "WOULD_OVERWRITE");
    expect(env.error?.message).toContain("welcome.tsx");
    expect(await readFile(join(dir, "welcome.tsx"), "utf8")).toBe("local edit");
    expect(existsSync(join(dir, "receipt.tsx"))).toBe(false);
  });

  it("overwrites existing files with --yes", async () => {
    await writeFile(join(dir, "welcome.tsx"), "local edit", "utf8");
    fetchMock.mockResolvedValueOnce(
      res(200, { templates: [pullRow()], nextCursor: null })
    );

    await templatesPull({ outDir: dir, yes: true, json: true });

    expectSuccess("email.templates.pull");
    expect(await readFile(join(dir, "welcome.tsx"), "utf8")).toBe(
      "export default function Welcome() {}\n"
    );
  });

  it("dry run with existing files reports them and does not refuse", async () => {
    await writeFile(join(dir, "welcome.tsx"), "local edit", "utf8");
    fetchMock.mockResolvedValueOnce(
      res(200, { templates: [pullRow()], nextCursor: null })
    );

    await templatesPull({ outDir: dir, dryRun: true, json: true });

    const env = expectSuccess("email.templates.pull");
    const files = env.data?.files as Array<Record<string, unknown>>;
    expect(files[0]).toMatchObject({ exists: true, written: false });
    expect(await readFile(join(dir, "welcome.tsx"), "utf8")).toBe("local edit");
  });

  it("follows nextCursor across pages before writing", async () => {
    fetchMock
      .mockResolvedValueOnce(
        res(200, { templates: [pullRow()], nextCursor: "page_2" })
      )
      .mockResolvedValueOnce(
        res(200, {
          templates: [pullRow({ id: "tpl_2", slug: "receipt" })],
          nextCursor: null,
        })
      );

    await templatesPull({ outDir: dir, json: true });

    expectSuccess("email.templates.pull");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requestAt(1)[0]).toBe(
      `${API}/v1/templates/pull?limit=200&source=true&cursor=page_2`
    );
    expect((await readdir(dir)).sort()).toEqual(["receipt.tsx", "welcome.tsx"]);
  });

  it("skips rows that cannot become a file and reports them", async () => {
    fetchMock.mockResolvedValueOnce(
      res(200, {
        templates: [
          pullRow(),
          pullRow({ id: "tpl_nullslug", slug: null }),
          pullRow({ id: "tpl_evil", slug: "../escape" }),
          pullRow({ id: "tpl_dupe", slug: "welcome" }),
        ],
        nextCursor: null,
      })
    );

    await templatesPull({ outDir: dir, json: true });

    const env = expectSuccess("email.templates.pull");
    const skipped = env.data?.skipped as Array<Record<string, unknown>>;
    expect(skipped.map((s) => s.id).sort()).toEqual([
      "tpl_dupe",
      "tpl_evil",
      "tpl_nullslug",
    ]);
    expect(await readdir(dir)).toEqual(["welcome.tsx"]);
  });

  it("reports WRITE_FAILED when the output path is a file", async () => {
    const blocker = join(dir, "blocker");
    await writeFile(blocker, "not a folder", "utf8");
    fetchMock.mockResolvedValueOnce(
      res(200, { templates: [pullRow()], nextCursor: null })
    );

    await templatesPull({ outDir: blocker, json: true });

    expectFailure("email.templates.pull", "WRITE_FAILED");
  });

  it("maps a server error to SERVER_ERROR and writes nothing", async () => {
    fetchMock.mockResolvedValueOnce(res(503, { error: "Unavailable" }));

    await templatesPull({ outDir: dir, json: true });

    expectFailure("email.templates.pull", "SERVER_ERROR");
    expect(await readdir(dir)).toEqual([]);
  });

  it("reports NOT_AUTHENTICATED when no token is configured", async () => {
    vi.mocked(checkApiTarget).mockReturnValueOnce({
      ok: false,
      reason: "No API token",
      suggestion: "Run: wraps auth login",
    });

    await templatesPull({ outDir: dir, json: true });

    expectFailure("email.templates.pull", "NOT_AUTHENTICATED");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("templatesDelete", () => {
  const DELETE_KEYS = ["count", "deleted", "dryRun", "notFound", "route"];

  function headersAt(n: number): Record<string, string> {
    return (fetchMock.mock.calls[n][1] as { headers: Record<string, string> })
      .headers;
  }

  it("deletes one id on the single route with confirm=true and auth", async () => {
    fetchMock.mockResolvedValueOnce(res(200, { success: true, id: "tpl_1" }));

    await templatesDelete({
      ids: ["tpl_1"],
      yes: true,
      json: true,
      token: TOKEN,
    });

    const env = expectSuccess("email.templates.delete");
    expect(requestAt(0)[0]).toBe(`${API}/v1/templates/tpl_1?confirm=true`);
    expect(requestAt(0)[1]).toMatchObject({ method: "DELETE" });
    expect(requestAt(0)[1].body).toBeUndefined();
    expect(headersAt(0).Authorization).toBe(`Bearer ${TOKEN}`);
    expect(env.data).toEqual({
      dryRun: false,
      route: "single",
      deleted: ["tpl_1"],
      notFound: [],
      count: 1,
    });
  });

  it("sends repeated ids as one bulk body with confirm=true", async () => {
    fetchMock.mockResolvedValueOnce(
      res(200, { deleted: 2, notFound: ["tpl_gone"] })
    );

    await templatesDelete({
      ids: ["tpl_1", "tpl_2", "tpl_gone"],
      yes: true,
      json: true,
      token: TOKEN,
    });

    const env = expectSuccess("email.templates.delete");
    expect(requestAt(0)[0]).toBe(`${API}/v1/templates?confirm=true`);
    expect(requestAt(0)[1]).toMatchObject({ method: "DELETE" });
    expect(JSON.parse(requestAt(0)[1].body ?? "")).toEqual({
      ids: ["tpl_1", "tpl_2", "tpl_gone"],
    });
    expect(headersAt(0)["Content-Type"]).toBe("application/json");
    expect(env.data).toEqual({
      dryRun: false,
      route: "bulk",
      deleted: ["tpl_1", "tpl_2"],
      notFound: ["tpl_gone"],
      count: 2,
    });
  });

  it("refuses without --yes before any request", async () => {
    await templatesDelete({ ids: ["tpl_1"], json: true, token: TOKEN });

    const env = expectFailure(
      "email.templates.delete",
      "CONFIRMATION_REQUIRED"
    );
    expect(env.error?.suggestion).toContain("--yes");
    expect(env.error?.message).toContain("Nothing was deleted");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("dry run previews the ids and route and makes no request", async () => {
    await templatesDelete({
      ids: ["tpl_1", "tpl_2"],
      dryRun: true,
      json: true,
      token: TOKEN,
    });

    const env = expectSuccess("email.templates.delete");
    expect(env.data).toMatchObject({
      dryRun: true,
      route: "bulk",
      wouldDelete: ["tpl_1", "tpl_2"],
      count: 0,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows blocking ids on 409 and exits non-zero", async () => {
    fetchMock.mockResolvedValueOnce(
      res(409, {
        error:
          "Cannot delete: still in use by a scheduled broadcast. Nothing was deleted.",
        blockingIds: ["tpl_busy"],
      })
    );

    await templatesDelete({
      ids: ["tpl_1", "tpl_busy"],
      yes: true,
      json: true,
      token: TOKEN,
    });

    const env = expectFailure("email.templates.delete", "CONFLICT");
    expect(env.error?.message).toContain("tpl_busy");
    expect(env.error?.suggestion).toContain("broadcasts cancel");
    expect(env.error?.suggestion).toContain(
      "pause each enabled workflow in the dashboard, or, for a workflow defined in code, remove the template from its steps and run `wraps email workflows push` again (if the push reports a dashboard edit, ask the user before using `--force`, which overwrites those edits)"
    );
    expect(env.error?.suggestion).not.toContain("workflows disable");
  });

  it("reports a missing single id as NOT_FOUND", async () => {
    fetchMock.mockResolvedValueOnce(res(404, { error: "Template not found" }));

    await templatesDelete({
      ids: ["tpl_nope"],
      yes: true,
      json: true,
      token: TOKEN,
    });

    const env = expectFailure("email.templates.delete", "NOT_FOUND");
    expect(env.error?.message).toContain("tpl_nope");
  });

  it("keeps the same data keys for single and bulk output", async () => {
    fetchMock
      .mockResolvedValueOnce(res(200, { success: true, id: "tpl_1" }))
      .mockResolvedValueOnce(res(200, { deleted: 1, notFound: [] }));

    await templatesDelete({
      ids: ["tpl_1"],
      yes: true,
      json: true,
      token: TOKEN,
    });
    const single = JSON.parse(String(logSpy.mock.calls[0][0])) as Envelope;
    logSpy.mockClear();

    await templatesDelete({
      ids: ["tpl_1", "tpl_2"],
      yes: true,
      json: true,
      token: TOKEN,
    });
    const bulk = JSON.parse(String(logSpy.mock.calls[0][0])) as Envelope;

    expect(Object.keys(single.data ?? {}).sort()).toEqual(DELETE_KEYS);
    expect(Object.keys(bulk.data ?? {}).sort()).toEqual(DELETE_KEYS);
  });

  it("rejects more than 100 ids locally, before any request", async () => {
    const ids = Array.from({ length: 101 }, (_, i) => `tpl_${i}`);

    await templatesDelete({ ids, yes: true, json: true, token: TOKEN });

    const env = expectFailure("email.templates.delete", "VALIDATION_FAILED");
    expect(env.error?.message).toContain("at most 100");
    expect(env.error?.suggestion).toContain("batches");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the --token value for the target", async () => {
    fetchMock.mockResolvedValueOnce(res(200, { success: true, id: "tpl_1" }));

    await templatesDelete({
      ids: ["tpl_1"],
      yes: true,
      json: true,
      token: "wraps_flag_token",
    });

    expect(resolveApiTarget).toHaveBeenCalledWith({
      token: "wraps_flag_token",
    });
    expectSuccess("email.templates.delete");
  });
});

describe("templatesPull in a project, with shared library files", () => {
  const FOOTER = "components/footer.tsx";
  const footer = (text: string) =>
    `export function Footer() {\n  return <p>${text}</p>;\n}\n`;
  const welcome = (text: string) =>
    [
      'import { Footer } from "../components/footer";',
      'export const subject = "Hello";',
      `export default function Welcome() {\n  return <div>${text}<Footer /></div>;\n}`,
      "",
    ].join("\n");

  let api: FakeApi;
  let project: Project;
  let previousCwd: string;
  // Removed together at the end: esbuild's service process keeps the cwd it
  // started in, and every build fails once that directory is gone.
  const projects: Project[] = [];

  beforeEach(async () => {
    api = createFakeApi();
    vi.stubGlobal("fetch", vi.fn(api.fetch));
    project = await createProject();
    projects.push(project);
    previousCwd = process.cwd();
    process.chdir(project.root);
    api.templates.set("welcome", {
      id: "tpl_welcome",
      source: welcome("Welcome"),
      lastEditedFrom: "dashboard",
    });
    api.library.set(FOOTER, {
      source: footer("v1"),
      lastEditedFrom: "dashboard",
    });
  });

  afterEach(() => {
    process.chdir(previousCwd);
  });

  afterAll(() => Promise.all(projects.map((p) => p.remove())));

  type PullData = {
    files: Array<{ slug: string; written: boolean }>;
    skipped: Array<{ slug: string; reason: string }>;
    editedElsewhere: Array<{ slug: string; lastEditedFrom: string }>;
    localEdits: Array<{ path: string; action: string }>;
    library: {
      files: Array<{ path: string; exists: boolean; written: boolean }>;
      skipped: Array<{ path: string; reason: string }>;
    };
  };

  async function pull(options: Parameters<typeof templatesPull>[0] = {}) {
    logSpy.mockClear();
    process.exitCode = undefined;
    setJsonMode(true);
    await templatesPull(options);
    const env = envelope();
    return { ...env, data: env.data as unknown as PullData };
  }

  async function push() {
    process.exitCode = undefined;
    api.requests.length = 0;
    setJsonMode(true);
    await templatesPush({});
  }

  const exists = (path: string) => existsSync(join(project.wraps, path));

  it("writes library files under wraps/ and records what the server holds", async () => {
    const env = await pull();

    expect(env.success).toBe(true);
    expect(await project.read(FOOTER)).toBe(footer("v1"));
    expect(await project.read("templates/welcome.tsx")).toBe(
      welcome("Welcome")
    );
    expect(env.data.library).toEqual({
      files: [{ path: FOOTER, exists: false, written: true }],
      skipped: [],
    });
    const lockfile = await project.lockfile();
    expect(lockfile.org).toBe("acme");
    expect(lockfile.library).toEqual({
      [FOOTER]: { remoteHash: sha(footer("v1")), localHash: sha(footer("v1")) },
    });
    expect(lockfile.templates.welcome).toEqual({
      localHash: "",
      remoteHash: sha(welcome("Welcome")),
      sesTemplateName: "welcome",
      lastPushed: "",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
  });

  it("is followed by a push with no conflict, for templates and library files", async () => {
    await pull();

    await push();

    expect(process.exitCode).toBeUndefined();
    expect(api.requests.filter((r) => r.method === "PUT")).toEqual([]);
    expect(api.requests.find((r) => r.method === "POST")?.body).toMatchObject({
      slug: "welcome",
      ifMatch: sha(welcome("Welcome")),
      ifUpdatedAt: "2026-12-01T00:00:00.000Z",
    });
  });

  it("after a pull, a dashboard subject edit refuses a push of local changes", async () => {
    await pull();
    api.retitle("welcome", "Retitled");
    await project.write("templates/welcome.tsx", welcome("mine"));

    await push();

    expect(api.templates.get("welcome")).toMatchObject({
      subject: "Retitled",
      source: welcome("Welcome"),
    });
    expect(process.exitCode).toBe(1);
  });

  it("a pull after a dashboard edit lets the next push through", async () => {
    await pull();
    api.retitle("welcome", "Retitled");
    await pull();
    await project.write("templates/welcome.tsx", welcome("mine"));

    await push();

    expect(process.exitCode).toBeUndefined();
    expect(api.templates.get("welcome")?.source).toBe(welcome("mine"));
  });

  it("writes nothing and doesn't refuse when nothing changed", async () => {
    await pull();

    const env = await pull();

    expect(env.success).toBe(true);
    expect(env.data.files).toMatchObject([{ written: false }]);
    expect(env.data.library.files).toEqual([
      { path: FOOTER, exists: true, written: false },
    ]);
  });

  it("updates files that haven't been edited since the last sync, without --yes", async () => {
    await pull();
    api.templates.set("welcome", {
      id: "tpl_welcome",
      source: welcome("Server v2"),
      lastEditedFrom: "dashboard",
    });
    api.library.set(FOOTER, {
      source: footer("v2"),
      lastEditedFrom: "dashboard",
    });

    const env = await pull();

    expect(env.success).toBe(true);
    expect(await project.read(FOOTER)).toBe(footer("v2"));
    expect(await project.read("templates/welcome.tsx")).toBe(
      welcome("Server v2")
    );
  });

  for (const file of [FOOTER, "templates/welcome.tsx"]) {
    it(`needs --yes to overwrite a locally changed ${file}, and writes nothing without it`, async () => {
      await pull();
      const lockfile = await project.lockfile();
      api.library.set(FOOTER, {
        source: footer("server"),
        lastEditedFrom: "dashboard",
      });
      api.templates.set("welcome", {
        id: "tpl_welcome",
        source: welcome("server"),
        lastEditedFrom: "dashboard",
      });
      await project.write(file, "// my edit\n");

      const refused = await pull();

      expect(refused.success).toBe(false);
      expect(refused.error?.code).toBe("WOULD_OVERWRITE");
      expect(refused.error?.message).toContain(file);
      expect(await project.read(file)).toBe("// my edit\n");
      // The unedited file wasn't written either.
      expect(await project.read(FOOTER)).not.toBe(footer("server"));
      expect(await project.lockfile()).toEqual(lockfile);

      const forced = await pull({ yes: true });

      expect(forced.success).toBe(true);
      expect(await project.read(FOOTER)).toBe(footer("server"));
      expect(await project.read("templates/welcome.tsx")).toBe(
        welcome("server")
      );
    });
  }

  it("leaves a refused pull's server changes in conflict for the next push", async () => {
    await pull();
    await push();
    api.templates.set("welcome", {
      id: "tpl_welcome",
      source: welcome("server"),
      lastEditedFrom: "dashboard",
    });
    await project.write("templates/welcome.tsx", welcome("mine"));

    await pull();
    await push();

    expect(process.exitCode).toBe(1);
    expect(api.templates.get("welcome")?.source).toBe(welcome("server"));
  });

  it("after a refused push, pull keeps the local edit and the next push goes through", async () => {
    await pull();
    await push();
    api.retitle("welcome", "Retitled");
    await project.write("templates/welcome.tsx", welcome("mine"));
    await push();
    expect(process.exitCode).toBe(1);

    const env = await pull();

    expect(env.success).toBe(true);
    expect(env.data.files).toMatchObject([{ written: false }]);
    expect(await project.read("templates/welcome.tsx")).toBe(welcome("mine"));
    await push();
    expect(process.exitCode).toBeUndefined();
    expect(api.templates.get("welcome")?.source).toBe(welcome("mine"));
  });

  it("keeps a library file edited here when the server's copy is unchanged, unless --yes", async () => {
    await pull();
    await project.write(FOOTER, footer("mine"));

    const kept = await pull();

    expect(kept.success).toBe(true);
    expect(kept.data.library.files).toMatchObject([{ written: false }]);
    expect(await project.read(FOOTER)).toBe(footer("mine"));
    expect((await project.lockfile()).library[FOOTER]).toEqual({
      remoteHash: sha(footer("v1")),
      localHash: sha(footer("v1")),
    });

    await pull({ yes: true });

    expect(await project.read(FOOTER)).toBe(footer("v1"));
  });

  it("names the templates edited on the dashboard since the last sync, once", async () => {
    const warned = () => vi.mocked(log.warn).mock.calls.map(([m]) => String(m));
    await pull();
    await push();
    api.retitle("welcome", "Retitled");
    vi.mocked(log.warn).mockClear();

    setJsonMode(false);
    await templatesPull({});

    expect(warned()).toEqual([
      expect.stringContaining("your next push replaces"),
    ]);
    expect(warned()[0]).toContain("welcome");
    expect(warned()[0]).toContain(
      "subject, preview text, email type and variables"
    );
    vi.mocked(log.warn).mockClear();
    await templatesPull({});
    expect(warned()).toEqual([]);
  });

  for (const [status, message, suggestion] of [
    [403, "not allowed to read templates (403)", "template read access"],
    [404, "the server no longer has it (404)", "Run the command again."],
    [500, "the server failed (500)", "Run the command again."],
  ] as const) {
    it(`says what a pull can do about a ${status} on a library download`, async () => {
      api.on("GET", /library\/file/, () => new Response("{}", { status }));

      const env = await pull();

      expect(env.error).toMatchObject({
        message: expect.stringContaining(message),
        suggestion: expect.stringContaining(suggestion),
      });
    });
  }

  it("counts a dashboard row without updatedAt as not seen, every pull", async () => {
    api.state.old = true;
    await pull();
    await push();
    api.retitle("welcome", "Retitled");
    vi.mocked(log.warn).mockClear();
    setJsonMode(false);

    await templatesPull({});
    await templatesPull({});

    expect(vi.mocked(log.warn).mock.calls.map(([m]) => String(m))).toEqual([
      expect.stringContaining("your next push replaces"),
      expect.stringContaining("your next push replaces"),
    ]);
  });

  for (const dryRun of [false, true]) {
    it(`lists in --json the templates the dashboard wrote last${dryRun ? ", in a dry run too" : ", every time"}`, async () => {
      await pull();
      await push();
      expect((await pull({ dryRun })).data.editedElsewhere).toEqual([]);
      api.retitle("welcome", "Retitled");
      const listed = [{ slug: "welcome", lastEditedFrom: "dashboard" }];

      expect((await pull({ dryRun })).data.editedElsewhere).toEqual(listed);
      expect((await pull({ dryRun })).data.editedElsewhere).toEqual(listed);
    });
  }

  it("skips both of two template slugs that differ only in case", async () => {
    api.templates.set("Welcome", {
      id: "tpl_upper",
      source: welcome("Other"),
      lastEditedFrom: "api",
    });

    const env = await pull();

    expect(env.data.files).toEqual([]);
    expect(env.data.skipped).toMatchObject([
      { slug: "welcome", reason: expect.stringContaining("only in case") },
      { slug: "Welcome", reason: expect.stringContaining("only in case") },
    ]);
    expect(exists("templates/welcome.tsx")).toBe(false);
    expect(exists("templates/Welcome.tsx")).toBe(false);
  });

  it("doesn't overwrite a dashboard subject edit on an API that ignores ifUpdatedAt", async () => {
    api.state.noIfUpdatedAt = true;
    await pull();
    await push();
    api.retitle("welcome", "Retitled");
    await project.write("templates/welcome.tsx", welcome("mine"));

    await push();

    expect(api.templates.get("welcome")?.subject).toBe("Retitled");
    expect(process.exitCode).toBe(1);
  });

  describe("a refusal with a second file edited only here", () => {
    const WELCOME = "templates/welcome.tsx";
    const printed = (level: "error" | "info") =>
      vi
        .mocked(log[level])
        .mock.calls.map(([m]) => String(m))
        .join("\n");

    /** The footer changed on both sides; `welcome` changed only here. */
    beforeEach(async () => {
      await pull();
      await push();
      api.library.set(FOOTER, {
        source: footer("server"),
        lastEditedFrom: "dashboard",
      });
      await project.write(FOOTER, footer("mine"));
      await project.write(WELCOME, welcome("mine"));
      vi.mocked(log.error).mockClear();
      vi.mocked(log.info).mockClear();
    });

    const BLOCKS =
      /1 local file\(s\) have changes that would be overwritten\. Nothing was written: \S+components\/footer\.tsx\./;
    const ALSO =
      /--yes would also replace 1 file\(s\) with local edits the server has nothing new for, which are otherwise left as they are: \S+templates\/welcome\.tsx\./;

    it("names both files in --json", async () => {
      const env = await pull();

      expect(env.error?.code).toBe("WOULD_OVERWRITE");
      expect(env.error?.message).toMatch(BLOCKS);
      expect(env.error?.message).toMatch(ALSO);
      expect(env.error?.suggestion).toContain("replace the files named above");
      expect(await project.read(WELCOME)).toBe(welcome("mine"));
    });

    it("names both files in text", async () => {
      process.exitCode = undefined;
      setJsonMode(false);

      await templatesPull({});

      expect(printed("error")).toMatch(BLOCKS);
      expect(printed("error")).toMatch(ALSO);
      expect(process.exitCode).toBe(1);
    });

    it("still keeps the second file in a plain pull once nothing blocks", async () => {
      await project.write(FOOTER, footer("v1"));

      const env = await pull();

      expect(env.success).toBe(true);
      expect(await project.read(WELCOME)).toBe(welcome("mine"));
      expect(await project.read(FOOTER)).toBe(footer("server"));
      expect(env.data.localEdits).toEqual([
        { path: expect.stringContaining(WELCOME), action: "keep" },
      ]);
    });

    for (const yes of [false, true]) {
      it(`names the edited files in a dry run${yes ? " with --yes" : ""}`, async () => {
        const env = await pull({ dryRun: true, yes });

        expect(env.data.localEdits).toEqual(
          yes
            ? [
                { path: expect.stringContaining(WELCOME), action: "overwrite" },
                { path: expect.stringContaining(FOOTER), action: "overwrite" },
              ]
            : [
                { path: expect.stringContaining(FOOTER), action: "refuse" },
                { path: expect.stringContaining(WELCOME), action: "keep" },
              ]
        );
        setJsonMode(false);

        await templatesPull({ dryRun: true, yes });

        const said = printed("info");
        if (yes) {
          expect(said).toMatch(
            /--yes would replace 2 file\(s\) with local edits: \S+welcome\.tsx, \S+footer\.tsx\./
          );
        } else {
          expect(said).toMatch(
            /Without --yes this pull would be refused: 1 file\(s\) have local changes it would overwrite: \S+footer\.tsx\./
          );
          expect(said).toMatch(/Use --yes to replace them: \S+welcome\.tsx\./);
        }
        expect(await project.read(FOOTER)).toBe(footer("mine"));
      });
    }
  });

  it("needs --yes for a file that exists, differs and has no lockfile record", async () => {
    await project.write(FOOTER, footer("local"));

    const env = await pull();

    expect(env.error?.code).toBe("WOULD_OVERWRITE");
    expect(await project.read(FOOTER)).toBe(footer("local"));
    expect(exists("templates/welcome.tsx")).toBe(false);
  });

  it("skips a path from the server that would leave wraps/ or replace a template or the config", async () => {
    const bad = [
      "../escape.tsx",
      "/tmp/absolute.tsx",
      "components/../../escape.tsx",
      "Templates/welcome.tsx",
      "WRAPS.config.ts",
    ];
    for (const path of bad) {
      api.library.set(path, { source: "x", lastEditedFrom: "api" });
    }

    const env = await pull();

    expect(env.success).toBe(true);
    expect(env.data.library.skipped.map((s) => s.path).sort()).toEqual(
      [...bad].sort()
    );
    expect(env.data.library.files.map((f) => f.path)).toEqual([FOOTER]);
    expect(existsSync(join(project.root, "escape.tsx"))).toBe(false);
    expect(await project.read("wraps.config.ts")).toContain("acme");
    expect(await project.read("templates/welcome.tsx")).toBe(
      welcome("Welcome")
    );
  });

  it("skips two paths that differ only in case", async () => {
    api.library.set("components/Footer.tsx", {
      source: footer("other"),
      lastEditedFrom: "api",
    });

    const env = await pull();

    expect(env.data.library.skipped.map((s) => s.path).sort()).toEqual([
      "components/Footer.tsx",
      FOOTER,
    ]);
    expect(env.data.library.files).toEqual([]);
    expect(exists(FOOTER)).toBe(false);
  });

  it("hashes the source it downloaded, not the hash the server reports", async () => {
    api.on("GET", /library\/file/, () =>
      Response.json({ source: footer("v1"), sourceHash: "0".repeat(64) })
    );

    await pull();

    expect((await project.lockfile()).library[FOOTER].remoteHash).toBe(
      sha(footer("v1"))
    );
  });

  it("leaves the library and the lockfile alone with --out-dir", async () => {
    const out = join(project.root, "elsewhere");

    const env = await pull({ outDir: out });

    expect(env.success).toBe(true);
    expect(exists(FOOTER)).toBe(false);
    expect(api.calls().filter((c) => c.includes("library"))).toEqual([]);
    expect(existsSync(join(project.wraps, ".wraps", "lockfile.json"))).toBe(
      false
    );
  });

  it("says it skips the library with --out-dir", async () => {
    setJsonMode(false);

    await templatesPull({ outDir: join(project.root, "elsewhere") });

    expect(
      vi.mocked(log.info).mock.calls.map(([m]) => String(m))
    ).toContainEqual(expect.stringContaining("not pulled with --out-dir"));
  });

  it("pulls templates as before from an API without the library", async () => {
    api.state.hasLibrary = false;

    const env = await pull();

    expect(env.success).toBe(true);
    expect(env.data.library).toEqual({ files: [], skipped: [] });
    expect(await project.read("templates/welcome.tsx")).toBe(
      welcome("Welcome")
    );
  });

  it("writes nothing when a library file can't be downloaded", async () => {
    api.on("GET", /library\/file/, () => new Response("boom", { status: 500 }));

    const env = await pull();

    expect(env.success).toBe(false);
    expect(env.error?.code).toBe("LIBRARY_SERVER_ERROR");
    expect(exists("templates/welcome.tsx")).toBe(false);
  });

  it("writes nothing and records nothing in a dry run", async () => {
    const env = await pull({ dryRun: true });

    expect(env.data.library.files).toEqual([
      { path: FOOTER, exists: false, written: false },
    ]);
    expect(exists(FOOTER)).toBe(false);
    expect(existsSync(join(project.wraps, ".wraps", "lockfile.json"))).toBe(
      false
    );
  });

  it("asks the organization in wraps.config.ts and forgets another org's lockfile entries", async () => {
    vi.mocked(checkApiTarget).mockReturnValue({
      ok: true,
      target: {
        apiBase: API,
        appUrl: "https://app.test",
        token: TOKEN,
        selfhosted: false,
        loginCommand: "wraps auth login",
        tokenType: "session",
        organizations: [{ id: "org_2", slug: "acme", name: "Acme" }],
      },
    });
    await project.setLockfile({
      org: "other",
      templates: {
        gone: { localHash: "a", sesTemplateName: "gone", lastPushed: "" },
      },
      library: { "old.ts": { remoteHash: "h", localHash: "h" } },
    });

    await pull();

    expect(api.requests.map((r) => r.org)).toEqual(
      api.requests.map(() => "org_2")
    );
    const lockfile = await project.lockfile();
    expect(Object.keys(lockfile.templates)).toEqual(["welcome"]);
    expect(Object.keys(lockfile.library)).toEqual([FOOTER]);
  });

  it("records no template hash when push reads another templates folder", async () => {
    await project.write(
      "wraps.config.ts",
      'export default { org: "acme", templatesDir: "./emails" };\n'
    );

    await pull();

    expect((await project.lockfile()).templates).toEqual({});
  });

  it("records no template hash for a slug that also has a .ts file", async () => {
    await project.write("templates/welcome.ts", "// the other one\n");

    await pull();

    expect((await project.lockfile()).templates).toEqual({});
  });
});
