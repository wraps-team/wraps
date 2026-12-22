/**
 * Every authenticated route requires an API key scope.
 *
 * An API-key caller reaches an authenticated route only when the key holds a
 * scope that route names; a key with no scopes is refused everywhere. Agent
 * routes check the key's own scopes, never its creator's member role.
 *
 * The route set is every route of every module built with
 * `createAuthenticatedRoutes`, read from the Elysia instances themselves, so a
 * new route joins this test without being listed. Requests go through the
 * real auth middleware with real `wraps_` keys and a real session token.
 *
 * File suffix `-db.test.ts` = real Neon test branch (no `@wraps/db` mocks).
 */

import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  apiKey,
  db,
  member,
  organization,
  session,
  subscription,
  user,
} from "@wraps/db";
import { eq, inArray, sql } from "drizzle-orm";
import { Elysia } from "elysia";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  baseOrgIds,
  cleanupBaseOrg,
  seedBaseOrg,
} from "../(ee)/__tests__/fixtures/real-db";
import { createErrorHarness } from "./error-handler-harness";

// AWS is never reached from this file: every client's `send` rejects.
const offline = vi.hoisted(
  () =>
    async <T extends Record<string, unknown>>(load: () => Promise<T>) => {
      const actual = await load();
      for (const value of Object.values(actual)) {
        if (
          typeof value === "function" &&
          /Client$/.test(value.name) &&
          value.prototype
        ) {
          value.prototype.send = () =>
            Promise.reject(new Error("AWS is offline in this test"));
        }
      }
      return actual;
    }
);
vi.mock("@aws-sdk/client-dynamodb", (load) => offline(load));
vi.mock("@aws-sdk/lib-dynamodb", (load) => offline(load));
vi.mock("@aws-sdk/client-lambda", (load) => offline(load));
vi.mock("@aws-sdk/client-s3", (load) => offline(load));
vi.mock("@aws-sdk/client-scheduler", (load) => offline(load));
vi.mock("@aws-sdk/client-sesv2", (load) => offline(load));
vi.mock("@aws-sdk/client-sqs", (load) => offline(load));
vi.mock("@aws-sdk/client-sts", (load) => offline(load));
vi.mock("@aws-sdk/client-cloudwatch", (load) => offline(load));

vi.mock("../middleware/rate-limit", () => ({
  rateLimitMiddleware: new Elysia(),
  incrementCounter: vi.fn(async () => 1),
  formatMinuteKey: () => "minute",
}));
vi.mock("../services/queue", () => ({
  enqueueJob: vi.fn(async () => {}),
}));
vi.mock("../services/scheduler", () => ({
  createBroadcastSchedule: vi.fn(async () => ({
    scheduleName: "unused",
    created: true,
  })),
  deleteBroadcastSchedule: vi.fn(async () => {}),
}));
vi.mock("../services/credentials", () => ({
  getCredentials: vi.fn(async () => {
    throw new Error("AWS is offline in this test");
  }),
  assumeRoleForValidation: vi.fn(async () => {
    throw new Error("AWS is offline in this test");
  }),
}));

const PREFIX = `ksc-${crypto.randomUUID().slice(0, 8)}`;
const ids = baseOrgIds(PREFIX);
const MEMBER_USER = `${PREFIX}-plain-user`;
const MEMBER_ROW = `${PREFIX}-plain-member`;
const OWNER_SESSION = `${PREFIX}-owner-session`;
const MEMBER_SESSION = `${PREFIX}-plain-session`;
const OWNER_SESSION_TOKEN = `${PREFIX}-owner-token-${randomBytes(8).toString("hex")}`;
const MEMBER_SESSION_TOKEN = `${PREFIX}-plain-token-${randomBytes(8).toString("hex")}`;
const MISSING = `${PREFIX}-missing`;
const PERMISSION_DENIED = "You don't have permission to perform this action";

// Template-ops routes answer 404 to orgs outside the template-editor rollout
// before any permission check. Org A is in it, so they reach the gate.
process.env.WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS = ids.org;

const { FULL_ACCESS_PERMISSIONS } = await import("../services/api-keys");

/** The full-access scope set before the scope grant migration (0105). */
const EARLIER_FULL = [
  "contacts:read",
  "contacts:write",
  "topics:read",
  "topics:write",
  "segments:read",
  "segments:write",
  "campaigns:read",
  "campaigns:write",
  "workflows:read",
  "workflows:write",
  "analytics:read",
  "send:email",
];

const ROLLBACK = new Error("rollback");

/**
 * What migration 0105 turns `permissions` into. Runs the migration file on a
 * scratch key inside a transaction that is rolled back, so no other file's
 * keys change.
 */
async function afterScopeGrant(permissions: string[]): Promise<string[]> {
  const dir = path.resolve(
    import.meta.dirname,
    "../../../../packages/db/src/migrations"
  );
  const file = readdirSync(dir).find((name) => name.startsWith("0105_"));
  if (!file) {
    throw new Error("migration 0105 not found");
  }
  const statements = readFileSync(path.join(dir, file), "utf8")
    .split("--> statement-breakpoint")
    .map((statement) =>
      statement
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .trim()
    )
    .filter((statement) => statement.length > 0);
  const id = `${PREFIX}-key-grant-probe`;
  return db
    .transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '10s'`);
      await tx.insert(apiKey).values({
        id,
        organizationId: ids.org,
        name: "grant probe",
        keyHash: `${PREFIX}-grant-probe`,
        prefix: "wraps_live_",
        permissions,
      });
      for (const statement of statements) {
        await tx.execute(sql.raw(statement));
      }
      const [row] = await tx
        .select({ permissions: apiKey.permissions })
        .from(apiKey)
        .where(eq(apiKey.id, id));
      throw Object.assign(ROLLBACK, { permissions: row?.permissions });
    })
    .catch((err: unknown) => {
      if (err === ROLLBACK) {
        return (err as Error & { permissions: string[] }).permissions;
      }
      throw err;
    });
}

/**
 * Every module that builds routes with `createAuthenticatedRoutes`, keyed by
 * its path under `apps/api/src`. The guard test below fails when a file is
 * added or removed without updating this list.
 */
const MODULES: Record<string, () => Promise<Record<string, unknown>>> = {
  "(ee)/routes/workflow-schedules.ts": () =>
    import("../(ee)/routes/workflow-schedules"),
  "(ee)/routes/workflows-read.ts": () =>
    import("../(ee)/routes/workflows-read"),
  "(ee)/routes/workflows-sync.ts": () =>
    import("../(ee)/routes/workflows-sync"),
  "(ee)/routes/workflows.ts": () => import("../(ee)/routes/workflows"),
  "routes/account.ts": () => import("../routes/account"),
  "routes/agents.ts": () => import("../routes/agents"),
  "routes/api-keys.ts": () => import("../routes/api-keys"),
  "routes/audit-logs.ts": () => import("../routes/audit-logs"),
  "routes/batch-drafts.ts": () => import("../routes/batch-drafts"),
  "routes/batch-lifecycle.ts": () => import("../routes/batch-lifecycle"),
  "routes/batch.ts": () => import("../routes/batch"),
  "routes/brand-kits.ts": () => import("../routes/brand-kits"),
  "routes/connections.ts": () => import("../routes/connections"),
  "routes/contacts-bulk.ts": () => import("../routes/contacts-bulk"),
  "routes/contacts-topics.ts": () => import("../routes/contacts-topics"),
  "routes/contacts.ts": () => import("../routes/contacts"),
  "routes/domains.ts": () => import("../routes/domains"),
  "routes/email-logs.ts": () => import("../routes/email-logs"),
  "routes/events-read.ts": () => import("../routes/events-read"),
  "routes/events.ts": () => import("../routes/events"),
  "routes/inbound-emails.ts": () => import("../routes/inbound-emails"),
  "routes/metrics.ts": () => import("../routes/metrics"),
  "routes/realtime.ts": () => import("../routes/realtime"),
  "routes/segments.ts": () => import("../routes/segments"),
  "routes/suppressions.ts": () => import("../routes/suppressions"),
  "routes/templates-compile.ts": () => import("../routes/templates-compile"),
  "routes/templates-library.ts": () => import("../routes/templates-library"),
  "routes/templates-migrate.ts": () => import("../routes/templates-migrate"),
  "routes/templates-ops.ts": () => import("../routes/templates-ops"),
  "routes/templates-sync.ts": () => import("../routes/templates-sync"),
  "routes/templates.ts": () => import("../routes/templates"),
  "routes/topics.ts": () => import("../routes/topics"),
};

/** Modules left out of the route walk, each with its reason. */
const EXEMPT_MODULES: Record<string, string> = {
  "routes/mcp.ts":
    "key-only; each tool call re-enters the app with the same bearer token and meets that route's own gate",
};

/** Routes no API key may call, refused by their own check before any scope is read. */
const SESSION_ONLY: Record<string, string> = {
  "GET /v1/api-keys/": "API keys cannot manage API keys",
  "POST /v1/api-keys/": "API keys cannot manage API keys",
  "DELETE /v1/api-keys/:id": "API keys cannot manage API keys",
  "POST /v1/contacts/events/updated":
    "only the dashboard reports contact updates",
  "POST /v1/templates/compile": "dashboard sessions only",
};

/** Routes no API key may call: their resource maps to no key scope. */
const NO_KEY_SCOPE: Record<string, string> = {
  "GET /v1/audit-logs/": "audit logs are for members only",
  "GET /v1/audit-logs/export": "audit logs are for members only",
  "POST /v1/account/console-policy/:awsAccountId/recheck":
    "AWS account settings are for members only",
};

type Fixture = {
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
};

/** A minimal valid request per route, so schema validation answers last. */
const FIXTURES: Record<string, Fixture> = {
  "POST /v1/workflow-schedules/:workflowId/enable": {
    body: { cronExpression: "0 9 * * *" },
  },
  "PUT /v1/workflow-schedules/:workflowId": {
    body: { cronExpression: "0 9 * * *" },
  },
  "POST /v1/workflows/push": { body: workflowDefinition() },
  "POST /v1/workflows/push/batch": {
    body: { workflows: [workflowDefinition()] },
  },
  "POST /v1/workflows/:workflowId/trigger": { body: {} },
  "POST /v1/workflows/:workflowId/trigger/batch": {
    body: { contacts: [{}] },
  },
  "POST /v1/agents/": {
    body: {
      name: "Coverage agent",
      emailAddress: `agent@${PREFIX}.example.com`,
      domain: `${PREFIX}.example.com`,
    },
  },
  "PATCH /v1/agents/:id/policy": {
    body: {
      maxPerHour: 1,
      maxPerDay: 1,
      allowedRecipients: [],
      allowedRecipientDomains: [],
    },
  },
  "POST /v1/agents/:id/policy-sync": { body: {} },
  "POST /v1/api-keys/": { body: { name: "Coverage key" } },
  "POST /v1/batch/drafts": { body: {} },
  "PATCH /v1/batch/:id": { body: {} },
  "POST /v1/batch/": { body: { awsAccountId: MISSING } },
  "POST /v1/batch/:id/send": {
    body: { awsAccountId: MISSING, totalRecipients: 1 },
  },
  "POST /v1/brand-kits/": { body: {} },
  "PATCH /v1/brand-kits/:id": { body: {} },
  "POST /v1/connections/": {
    body: { accountId: "000000000000", region: "us-east-1" },
  },
  "POST /v1/contacts/import": { body: { contacts: [{}] } },
  "POST /v1/contacts/validate": {
    body: { awsAccountId: MISSING, emails: ["nobody@example.com"] },
  },
  "PUT /v1/contacts/:id/topics": { body: {} },
  "POST /v1/contacts/": { body: {} },
  "PATCH /v1/contacts/:id": { body: {} },
  "DELETE /v1/contacts/": { body: { ids: [MISSING] } },
  "POST /v1/contacts/events/updated": {
    body: { contacts: [{ contactId: MISSING, updatedFields: ["email"] }] },
  },
  "POST /v1/events/": { body: { name: "coverage.event" } },
  "POST /v1/events/batch": { body: { events: [{ name: "coverage.event" }] } },
  "POST /v1/segments/": {
    body: { name: "Coverage segment", condition: {} },
  },
  "PATCH /v1/segments/:id": { body: {} },
  "POST /v1/segments/preview": { body: { condition: {} } },
  "POST /v1/suppressions/": {
    body: {
      awsAccountId: MISSING,
      email: "nobody@example.com",
      reason: "BOUNCE",
    },
  },
  "POST /v1/suppressions/bulk": {
    body: {
      entries: [
        {
          awsAccountId: MISSING,
          email: "nobody@example.com",
          reason: "BOUNCE",
        },
      ],
    },
  },
  "DELETE /v1/suppressions/:email": {
    params: { email: "nobody@example.com" },
    query: { awsAccountId: MISSING },
  },
  "POST /v1/templates/push": { body: templateDefinition() },
  "POST /v1/templates/push/batch": {
    body: { templates: [templateDefinition()] },
  },
  "POST /v1/templates/": { body: { name: "Coverage template" } },
  "PATCH /v1/templates/:id": { body: {} },
  "DELETE /v1/templates/": { body: { ids: [MISSING] } },
  "POST /v1/topics/": { body: { name: "Coverage topic" } },
  "PATCH /v1/topics/:id": { body: {} },
  "POST /v1/templates/:id/ops": { body: { ops: [] } },
  "GET /v1/templates/library/file": {
    query: { path: "templates/_components/coverage.tsx" },
  },
  "PUT /v1/templates/library/file": {
    body: {
      path: "templates/_components/coverage.tsx",
      source: "export const coverage = 1;\n",
      ifMatch: "empty",
    },
  },
  "POST /v1/templates/:id/drafts/:turnId/undo": { body: { seq: 1 } },
  "POST /v1/templates/migrate-variables": {
    body: {
      source: "export default () => null;\n",
      path: "templates/coverage.tsx",
    },
  },
  "GET /v1/domains/:identity": { params: { identity: "example.com" } },
  "POST /v1/realtime/tickets": { body: { templateId: MISSING } },
};

function workflowDefinition() {
  return {
    slug: `${PREFIX}-flow`,
    name: "Coverage workflow",
    sourceTs: "export default {}",
    sourceHash: "0",
    steps: [],
    transitions: [],
    triggerType: "manual",
  };
}

function templateDefinition() {
  return {
    slug: `${PREFIX}-template`,
    source: "export default () => null",
    compiledHtml: "<p>hi</p>",
    compiledText: "hi",
    subject: "Hi",
    emailType: "transactional",
    variables: [],
    sourceHash: "0",
    sesTemplateName: `${PREFIX}-template`,
  };
}

/** Routes where an API key needs the named scope. */
const SCOPED_ROWS: Record<string, string> = {
  "GET /v1/contacts/": "contacts:read",
  "GET /v1/contacts/:id": "contacts:read",
  "GET /v1/segments/": "segments:read",
  "GET /v1/segments/:id": "segments:read",
  "GET /v1/templates/": "campaigns:read",
  "GET /v1/templates/:id": "campaigns:read",
  "GET /v1/templates/pull": "campaigns:read",
  "POST /v1/templates/migrate-variables": "campaigns:read",
  "GET /v1/brand-kits/": "campaigns:read",
  "GET /v1/brand-kits/:id": "campaigns:read",
  "GET /v1/batch/": "campaigns:read",
  "GET /v1/batch/:id": "campaigns:read",
  "GET /v1/batch/:id/content": "campaigns:read",
  "GET /v1/batch/:id/recipients": "campaigns:read",
  "GET /v1/batch/:id/clicks": "campaigns:read",
  "POST /v1/realtime/tickets": "campaigns:read",
  "GET /v1/email/logs/": "analytics:read",
  "GET /v1/email/logs/:messageId": "analytics:read",
  "GET /v1/email/metrics/": "analytics:read",
  "GET /v1/email/inbound": "inbound:read",
  "GET /v1/email/inbound/:emailId": "inbound:read",
  "GET /v1/domains/": "connections:read",
  "GET /v1/domains/:identity": "connections:read",
  "GET /v1/account/health": "connections:read",
  "GET /v1/account/health/:awsAccountId": "connections:read",
  "GET /v1/connections/": "connections:read",
  "POST /v1/connections/": "connections:write",
  "DELETE /v1/connections/:id": "connections:write",
  "GET /v1/agents/": "agents:read",
  "GET /v1/agents/:id": "agents:read",
  "GET /v1/agents/approvals": "agents:read",
  "POST /v1/agents/": "agents:write",
  "POST /v1/agents/:id/kill": "agents:write",
  "PATCH /v1/agents/:id/policy": "agents:write",
  "POST /v1/agents/:id/policy-sync": "agents:write",
  "POST /v1/agents/approvals/:id/approve": "agents:write",
  "POST /v1/agents/approvals/:id/reject": "agents:write",
  "POST /v1/events/": "events:write",
  "POST /v1/events/batch": "events:write",
};

/** Scoped rows a plain member's session is refused today, by its role. */
const MEMBER_REFUSED = new Set([
  "POST /v1/connections/",
  "DELETE /v1/connections/:id",
  "POST /v1/agents/",
  "POST /v1/agents/:id/kill",
  "PATCH /v1/agents/:id/policy",
  "POST /v1/agents/:id/policy-sync",
  "POST /v1/agents/approvals/:id/approve",
  "POST /v1/agents/approvals/:id/reject",
]);

const AGENT_WRITES = Object.entries(SCOPED_ROWS)
  .filter(([, scope]) => scope === "agents:write")
  .map(([row]) => row);

type Route = {
  key: string;
  method: string;
  path: string;
  app: { handle: (req: Request) => Promise<Response> };
};

const routes: Route[] = [];
for (const load of Object.values(MODULES)) {
  const mod = await load();
  for (const value of Object.values(mod)) {
    if (!(value instanceof Elysia)) continue;
    for (const r of value.routes) {
      const { app } = createErrorHarness();
      routes.push({
        key: `${r.method} ${r.path}`,
        method: r.method,
        path: r.path,
        app: app.use(value),
      });
    }
  }
}

const tokens: Record<string, string> = {};
const keyIds: string[] = [];

async function insertKey(
  name: string,
  permissions: readonly string[],
  createdBy: string | null
): Promise<string> {
  const secret = `wraps_live_${randomBytes(20).toString("hex")}`;
  const id = `${PREFIX}-key-${name}`;
  await db.insert(apiKey).values({
    id,
    organizationId: ids.org,
    name,
    keyHash: createHash("sha256").update(secret).digest("hex"),
    prefix: secret.slice(0, 14),
    permissions: [...permissions],
    createdBy,
  });
  keyIds.push(id);
  return secret;
}

type Result = { status: number; body: unknown };

async function call(route: Route, token: string): Promise<Result> {
  const fixture = FIXTURES[route.key] ?? {};
  let url = route.path.replace(
    /:(\w+)/g,
    (_, name: string) => fixture.params?.[name] ?? MISSING
  );
  if (fixture.query) {
    url += `?${new URLSearchParams(fixture.query).toString()}`;
  }
  const hasBody = fixture.body !== undefined;
  const res = await route.app.handle(
    new Request(`http://localhost${url}`, {
      method: route.method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(hasBody ? { "content-type": "application/json" } : {}),
      },
      body: hasBody ? JSON.stringify(fixture.body) : undefined,
    })
  );
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON: keep the text.
  }
  return { status: res.status, body };
}

function isDenied(result: Result): boolean {
  return (
    result.status === 403 &&
    (result.body as { error?: unknown } | null)?.error === PERMISSION_DENIED
  );
}

/** The request never reached a handler, or reached the wrong one. */
function missedTheHandler(result: Result): boolean {
  const body = result.body as { error?: unknown; code?: unknown } | null;
  if (result.status === 401) return true;
  if (result.status === 422) return body?.code === "VALIDATION_FAILED";
  return result.status === 404 && body?.error === "Not found";
}

beforeAll(async () => {
  await seedBaseOrg(PREFIX);
  // The highest plan, so no plan gate answers before the scope check.
  await db
    .update(subscription)
    .set({ plan: "business" })
    .where(eq(subscription.id, ids.subscription));

  const now = new Date();
  await db
    .insert(user)
    .values({
      id: MEMBER_USER,
      email: `${PREFIX}-plain@example.com`,
      name: "Plain Member",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
      image: null,
    } as typeof user.$inferInsert)
    .onConflictDoNothing();
  await db.insert(member).values({
    id: MEMBER_ROW,
    organizationId: ids.org,
    userId: MEMBER_USER,
    role: "member",
    createdAt: now,
  });
  const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
  await db.insert(session).values([
    {
      id: OWNER_SESSION,
      token: OWNER_SESSION_TOKEN,
      userId: ids.user,
      activeOrganizationId: ids.org,
      expiresAt,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: MEMBER_SESSION,
      token: MEMBER_SESSION_TOKEN,
      userId: MEMBER_USER,
      activeOrganizationId: ids.org,
      expiresAt,
      createdAt: now,
      updatedAt: now,
    },
  ]);

  tokens.emptyKey = await insertKey("empty", [], ids.user);
  tokens.sendOnlyKey = await insertKey("send-only", ["send:email"], ids.user);
  tokens.fullKey = await insertKey("full", FULL_ACCESS_PERMISSIONS, ids.user);
  tokens.ownerKeyNoAgents = await insertKey(
    "owner-no-agents",
    FULL_ACCESS_PERMISSIONS.filter((scope) => !scope.startsWith("agents:")),
    ids.user
  );
  tokens.memberAgentsKey = await insertKey(
    "member-agents",
    ["agents:read", "agents:write"],
    MEMBER_USER
  );
  tokens.orphanAgentsKey = await insertKey(
    "orphan-agents",
    [...new Set([...FULL_ACCESS_PERMISSIONS, "agents:read", "agents:write"])],
    null
  );
  tokens.grantedKey = await insertKey(
    "granted",
    await afterScopeGrant(EARLIER_FULL),
    ids.user
  );
  for (const scope of new Set(Object.values(SCOPED_ROWS))) {
    tokens[`only:${scope}`] = await insertKey(
      `only-${scope}`,
      [scope],
      ids.user
    );
  }
  tokens.ownerSession = OWNER_SESSION_TOKEN;
  tokens.memberSession = MEMBER_SESSION_TOKEN;
}, 120_000);

afterAll(async () => {
  await db.delete(apiKey).where(inArray(apiKey.id, keyIds));
  await db
    .delete(session)
    .where(inArray(session.id, [OWNER_SESSION, MEMBER_SESSION]));
  await db.delete(member).where(eq(member.id, MEMBER_ROW));
  await cleanupBaseOrg(PREFIX);
  await db
    .delete(organization)
    .where(inArray(organization.id, [ids.org, ids.otherOrg]));
  await db.delete(user).where(eq(user.id, MEMBER_USER));
}, 120_000);

const SRC = path.resolve(import.meta.dirname, "..");

function filesBuildingAuthenticatedRoutes(): string[] {
  const found: string[] = [];
  for (const dir of ["routes", "(ee)/routes"]) {
    for (const name of readdirSync(path.join(SRC, dir))) {
      if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
      const text = readFileSync(path.join(SRC, dir, name), "utf8");
      if (text.includes("createAuthenticatedRoutes(")) {
        found.push(`${dir}/${name}`);
      }
    }
  }
  return found.sort();
}

describe("the route walk", () => {
  it("covers every module built with createAuthenticatedRoutes", () => {
    expect(
      [...Object.keys(MODULES), ...Object.keys(EXEMPT_MODULES)].sort()
    ).toEqual(filesBuildingAuthenticatedRoutes());
  });

  it("names only routes that exist", () => {
    const keys = new Set(routes.map((r) => r.key));
    for (const row of [
      ...Object.keys(SCOPED_ROWS),
      ...Object.keys(SESSION_ONLY),
      ...Object.keys(NO_KEY_SCOPE),
      ...Object.keys(FIXTURES),
    ]) {
      expect(keys, row).toContain(row);
    }
  });
});

function rows(keys: readonly string[]) {
  const wanted = new Set(keys);
  return routes
    .filter((route) => wanted.has(route.key))
    .map((route) => [route.key, route] as const);
}

const KEY_REFUSED = new Set([
  ...Object.keys(SESSION_ONLY),
  ...Object.keys(NO_KEY_SCOPE),
]);
const ALL = routes.map((route) => route.key);
const KEY_REACHABLE = ALL.filter((key) => !KEY_REFUSED.has(key));

function run(route: Route, caller: string): Promise<Result> {
  return call(route, tokens[caller]);
}

describe("a key with no scopes", () => {
  it.concurrent.each(rows(KEY_REACHABLE))(
    "is refused by the permission check: %s",
    async (_key, route) => {
      const result = await run(route, "emptyKey");
      expect(result).toEqual({
        status: 403,
        body: { error: PERMISSION_DENIED },
      });
    }
  );

  it.concurrent.each(rows([...KEY_REFUSED]))(
    "is refused as a key: %s",
    async (_key, route) => {
      expect((await run(route, "emptyKey")).status).toBe(403);
    }
  );
});

describe("a full-access key", () => {
  it.concurrent.each(rows(KEY_REACHABLE))(
    "reaches the handler: %s",
    async (_key, route) => {
      const result = await run(route, "fullKey");
      expect(isDenied(result), JSON.stringify(result)).toBe(false);
      expect(missedTheHandler(result), JSON.stringify(result)).toBe(false);
    }
  );

  it.concurrent.each(rows([...KEY_REFUSED]))(
    "is refused as a key: %s",
    async (_key, route) => {
      expect((await run(route, "fullKey")).status).toBe(403);
    }
  );
});

describe("an owner session", () => {
  it.concurrent.each(rows(ALL))(
    "reaches the handler: %s",
    async (_key, route) => {
      const result = await run(route, "ownerSession");
      expect(isDenied(result), JSON.stringify(result)).toBe(false);
      expect(missedTheHandler(result), JSON.stringify(result)).toBe(false);
    }
  );
});

describe("a key holding only the scope a route names", () => {
  it.concurrent.each(rows(Object.keys(SCOPED_ROWS)))(
    "reaches the handler: %s",
    async (key, route) => {
      const result = await run(route, `only:${SCOPED_ROWS[key]}`);
      expect(isDenied(result), JSON.stringify(result)).toBe(false);
      expect(missedTheHandler(result), JSON.stringify(result)).toBe(false);
    }
  );
});

describe("a full-access key carried over by the scope grant migration", () => {
  it.concurrent.each(rows(Object.keys(SCOPED_ROWS)))(
    "reaches the handler: %s",
    async (_key, route) => {
      const result = await run(route, "grantedKey");
      expect(isDenied(result), JSON.stringify(result)).toBe(false);
      expect(missedTheHandler(result), JSON.stringify(result)).toBe(false);
    }
  );
});

describe("a key holding only send:email", () => {
  it.concurrent.each(rows(Object.keys(SCOPED_ROWS)))(
    "is refused: %s",
    async (_key, route) => {
      const result = await run(route, "sendOnlyKey");
      expect(result).toEqual({
        status: 403,
        body: { error: PERMISSION_DENIED },
      });
    }
  );
});

describe("agent routes check the key's scopes, not its creator's role", () => {
  const agentRows = Object.entries(SCOPED_ROWS)
    .filter(([, scope]) => scope.startsWith("agents:"))
    .map(([row]) => row);

  it.concurrent.each(rows(agentRows))(
    "an owner's key with no agents scope is refused: %s",
    async (_key, route) => {
      const result = await run(route, "ownerKeyNoAgents");
      expect(result).toEqual({
        status: 403,
        body: { error: PERMISSION_DENIED },
      });
    }
  );

  it.concurrent.each(rows(AGENT_WRITES))(
    "a key a plain member created, holding agents:write, reaches the handler: %s",
    async (_key, route) => {
      const result = await run(route, "memberAgentsKey");
      expect(result.status, JSON.stringify(result)).not.toBe(403);
      expect(missedTheHandler(result), JSON.stringify(result)).toBe(false);
    }
  );

  it.concurrent.each(rows(AGENT_WRITES))(
    "a key with no creator on record is refused even with agents:write: %s",
    async (_key, route) => {
      expect(await run(route, "orphanAgentsKey")).toEqual({
        status: 403,
        body: {
          error:
            "This API key has no creator on record, so it cannot change agents. Create a new key with the agents:write scope.",
        },
      });
    }
  );
});

describe("a member session keeps its access on every scoped route", () => {
  it.concurrent.each(rows(Object.keys(SCOPED_ROWS)))(
    "%s",
    async (key, route) => {
      const result = await run(route, "memberSession");
      if (MEMBER_REFUSED.has(key)) {
        expect(result.status).toBe(403);
      } else {
        expect(result.status, JSON.stringify(result)).not.toBe(403);
        expect(missedTheHandler(result), JSON.stringify(result)).toBe(false);
      }
    }
  );
});
