/**
 * No API route reads, changes or stores another organization's rows.
 *
 * Organization A's owner calls every authenticated route that takes an id or
 * writes: first with A's own ids (the control, which has to get past the
 * lookup), then with organization B's. After the second call every row of B's
 * is as it was, and the answer holds nothing of B's. After the last route, no
 * row of A's holds one of B's ids.
 *
 * The routes come from the shared walk in `route-walk.ts`, so a new route
 * fails this file until it has a row in `ISOLATION_ROWS` or a reason in
 * `EXCEPTIONS`.
 *
 * File suffix `-db.test.ts` = real Neon test branch (no `@wraps/db` mocks).
 */

import { randomBytes } from "node:crypto";
import * as schema from "@wraps/db";
import { and, eq } from "drizzle-orm";
import { Elysia } from "elysia";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  casesOf,
  contactEmailOf,
  EXPORT_FILTER,
  emailOf,
  externalIdOf,
  HAS_EMAIL,
  type Ids,
  inTopic,
  libraryPathOf,
  OWN_TEXT,
  type RowType,
  sesIdOf,
  slugOf,
  turnOf,
  twoOrganizations,
} from "./fixtures/two-organizations";
import {
  call,
  collectRoutes,
  type Fixture,
  missedTheHandler,
  type Result,
  type Route,
  templateDefinition,
  workflowDefinition,
} from "./route-walk";

const { db } = schema;

// AWS is never reached from this file: every client's `send` rejects. Each
// attempt, and each queued job or schedule, is counted.
const { outside, offline } = vi.hoisted(() => {
  const outside = { calls: 0 };
  const offline = async <T extends Record<string, unknown>>(
    load: () => Promise<T>
  ) => {
    const actual = await load();
    for (const value of Object.values(actual)) {
      if (
        typeof value === "function" &&
        /Client$/.test(value.name) &&
        value.prototype
      ) {
        value.prototype.send = () => {
          outside.calls += 1;
          return Promise.reject(new Error("AWS is offline in this test"));
        };
      }
    }
    return actual;
  };
  return { outside, offline };
});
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
  enqueueJob: vi.fn(async () => {
    outside.calls += 1;
  }),
}));
vi.mock("../services/scheduler", () => ({
  createBroadcastSchedule: vi.fn(async () => {
    outside.calls += 1;
    return { scheduleName: "unused", created: true };
  }),
  deleteBroadcastSchedule: vi.fn(async () => {
    outside.calls += 1;
  }),
}));
vi.mock("../services/credentials", () => {
  const refuse = async () => {
    outside.calls += 1;
    throw new Error("AWS is offline in this test");
  };
  return { getCredentials: refuse, assumeRoleForValidation: refuse };
});

const PREFIX = `iso-${crypto.randomUUID().slice(0, 8)}`;
const orgs = twoOrganizations(PREFIX);
const { base } = orgs;
const SESSION_TOKEN = `${PREFIX}-token-${randomBytes(8).toString("hex")}`;
const MISSING = `${PREFIX}-missing`;

// Template-ops routes answer 404 to orgs outside the template-editor rollout.
process.env.WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS = base.org;
process.env.WRAPS_ROLLOUT_TENANTS_ORGS = base.org;
// Unset, these make the workflow queue and scheduler skip their AWS call, and
// a request that got past a lookup would leave no trace.
process.env.WORKFLOW_QUEUE_URL = "https://sqs.invalid/queue";
process.env.WORKFLOW_QUEUE_ARN = "arn:aws:sqs:us-east-1:000000000000:queue";
process.env.SCHEDULER_ROLE_ARN = "arn:aws:iam::000000000000:role/scheduler";
process.env.REALTIME_TICKET_SECRET = randomBytes(32).toString("hex");
process.env.REALTIME_URL = "wss://realtime.invalid";

const routes = await collectRoutes();

// ── The requests ───────────────────────────────────────────────────────────

type Row = {
  /** Which id is the other organization's, when a route has several rows. */
  id?: string;
  needs: RowType[];
  /** `own` is always the caller's; `other` is A's in the control, then B's. */
  request: (own: Ids, other: Ids) => Fixture;
  /**
   * The type of B's row whose slug, path, email or external id the request
   * names. Names are per organization, so the answer has the control's status.
   * A keeps a row with that name afterwards, so each such request gets a row
   * of its own.
   */
  names?: RowType;
  /**
   * Past the lookup the route calls AWS, which is offline here. So the control
   * may fail, with a 5xx too, but has to make that call.
   */
  needsAws?: true;
  /** The control found its row, where the status doesn't show it. */
  found?: (
    body: Record<string, unknown>,
    own: Ids
  ) => boolean | Promise<boolean>;
  /** What B's ids must get, where neither a row nor the answer would show it. */
  refused?: (result: Result) => boolean;
};

/** A request whose one path parameter is the other set's id. */
const oneId = (
  name: string,
  type: RowType,
  rest: Omit<Fixture, "params"> = {}
) =>
  ({
    needs: [type],
    request: (_own: Ids, other: Ids) => ({
      params: { [name]: other[type] },
      ...rest,
    }),
  }) satisfies Row;

/** A row whose route needs AWS: see `Row.needsAws`. */
const withAws = (row: Row): Row => ({ ...row, needsAws: true });

/** The control subscribed a contact to its topic. */
const subscribes: Row["found"] = async (_body, own) =>
  (await db.$count(
    schema.contactTopic,
    // biome-ignore lint/plugin: the topic id is unique to one set of A's rows.
    eq(schema.contactTopic.topicId, own.topic)
  )) === 1;

/** The control stored the id of its own template in the workflow's step. */
const storesTemplateId: Row["found"] = async (_body, own) => {
  const [stored] = await db
    .select({ steps: schema.workflow.steps })
    .from(schema.workflow)
    .where(
      and(
        eq(schema.workflow.organizationId, base.org),
        eq(schema.workflow.slug, slugOf(own.workflow))
      )
    );
  return JSON.stringify(stored?.steps).includes(`"${own.template}"`);
};

const newEmailOf = (own: Ids) => emailOf(`${own.set}-new`);

const CONFIRM = { query: { confirm: "true" } };
const CRON = { body: { cronExpression: "0 9 * * *" } };

/** One row for each id a broadcast can name, each sent on its own. */
function broadcastRefs(
  needs: RowType[],
  request: (own: Ids, refs: Record<string, unknown>) => Fixture
): Row[] {
  const refs: [string, RowType, (other: Ids) => Record<string, unknown>][] = [
    ["templateId", "template", (other) => ({ templateId: other.template })],
    [
      "topicId",
      "topic",
      (other) => ({ audienceType: "topic", topicId: other.topic }),
    ],
    [
      "segmentId",
      "segment",
      (other) => ({ audienceType: "segment", segmentId: other.segment }),
    ],
    ["awsAccountId", "batch", (other) => ({ awsAccountId: other.account })],
  ];
  return refs.map(([id, type, ref]) => ({
    id,
    needs: [...needs, type],
    request: (own, other) => request(own, ref(other)),
  }));
}

/** One row for each way an event can name its contact. */
function contactRefs(request: (ref: Record<string, string>) => Fixture): Row[] {
  const refs: Record<string, (other: Ids) => string> = {
    contactId: (other) => other.contact,
    contactExternalId: externalIdOf,
    contactEmail: contactEmailOf,
  };
  return Object.entries(refs).map(([id, ref]) => ({
    id,
    needs: ["contact"],
    request: (_own, other) => request({ [id]: ref(other) }),
  }));
}

const newBroadcast = (own: Ids, refs: Record<string, unknown>) => ({
  name: "Isolation broadcast",
  subject: "Hi",
  from: "sender@example.com",
  htmlContent: "<p>hi</p>",
  totalRecipients: 1,
  awsAccountId: own.account,
  ...refs,
});

const ISOLATION_ROWS: Record<string, Row | Row[]> = {
  // Workflow schedules
  "POST /v1/workflow-schedules/:workflowId/enable": withAws(
    oneId("workflowId", "workflow", CRON)
  ),
  "POST /v1/workflow-schedules/:workflowId/disable": withAws(
    oneId("workflowId", "workflow")
  ),
  "PUT /v1/workflow-schedules/:workflowId": withAws(
    oneId("workflowId", "workflow", CRON)
  ),

  // Workflows
  "GET /v1/workflows/:workflowId": oneId("workflowId", "workflow"),
  "GET /v1/workflows/:workflowId/executions": {
    needs: ["failedExecution"],
    request: (_own, other) => ({ params: { workflowId: other.workflow } }),
  },
  "GET /v1/workflows/executions/:executionId": oneId(
    "executionId",
    "failedExecution"
  ),
  // A push stores `steps` and `triggerConfig` as sent, on purpose, except that
  // a template slug in a step becomes the id of the organization's own template.
  // So these rows send the other workflow's and template's slugs, and no id.
  "POST /v1/workflows/push": {
    needs: ["template"],
    names: "workflow",
    found: storesTemplateId,
    request: (_own, other) => ({
      body: { ...pushedWorkflow(other), force: true },
    }),
  },
  "POST /v1/workflows/push/batch": {
    needs: ["template"],
    names: "workflow",
    found: storesTemplateId,
    request: (_own, other) => ({
      body: { workflows: [{ ...pushedWorkflow(other), force: true }] },
    }),
  },
  "POST /v1/workflows/:workflowId/trigger": [
    {
      id: "workflowId",
      needs: ["workflow", "contact"],
      needsAws: true,
      request: (own, other) => ({
        params: { workflowId: other.workflow },
        body: { contactId: own.contact },
      }),
    },
    {
      id: "contactId",
      needs: ["workflow", "contact"],
      needsAws: true,
      request: (own, other) => ({
        params: { workflowId: own.workflow },
        body: { contactId: other.contact },
      }),
    },
    {
      id: "contactEmail",
      needs: ["workflow", "contact"],
      needsAws: true,
      request: (own, other) => ({
        params: { workflowId: own.workflow },
        body: { contactEmail: contactEmailOf(other) },
      }),
    },
  ],
  "POST /v1/workflows/:workflowId/trigger/batch": [
    {
      id: "workflowId",
      needs: ["workflow", "contact"],
      needsAws: true,
      request: (own, other) => ({
        params: { workflowId: other.workflow },
        body: { contacts: [{ contactId: own.contact }] },
      }),
    },
    {
      id: "contactId",
      needs: ["workflow", "contact"],
      needsAws: true,
      request: (own, other) => ({
        params: { workflowId: own.workflow },
        body: { contacts: [{ contactId: other.contact }] },
      }),
    },
    {
      id: "contactEmail",
      needs: ["workflow", "contact"],
      needsAws: true,
      request: (own, other) => ({
        params: { workflowId: own.workflow },
        body: { contacts: [{ contactEmail: contactEmailOf(other) }] },
      }),
    },
  ],
  "POST /v1/workflows/executions/:executionId/retry": withAws(
    oneId("executionId", "failedExecution")
  ),
  "POST /v1/workflows/executions/:executionId/cancel": oneId(
    "executionId",
    "waitingExecution"
  ),

  // AWS accounts
  "POST /v1/account/console-policy/:awsAccountId/recheck": {
    needs: [],
    needsAws: true,
    request: (_own, other) => ({ params: { awsAccountId: other.account } }),
  },
  "GET /v1/account/health/:awsAccountId": {
    needs: [],
    request: (_own, other) => ({ params: { awsAccountId: other.account } }),
  },
  "DELETE /v1/connections/:id": oneId("id", "account"),

  // Agents
  "POST /v1/agents/": {
    needs: [],
    names: "agent",
    request: (own, other) => ({
      body: {
        name: own.set,
        emailAddress: emailOf(other.agent),
        domain: "example.com",
      },
    }),
  },
  "GET /v1/agents/:id": oneId("id", "agent"),
  "POST /v1/agents/:id/kill": oneId("id", "agent"),
  "PATCH /v1/agents/:id/policy": oneId("id", "agent", {
    body: {
      maxPerHour: 9,
      maxPerDay: 9,
      allowedRecipients: [],
      allowedRecipientDomains: [],
    },
  }),
  "POST /v1/agents/:id/policy-sync": [
    {
      id: "id",
      needs: ["agent"],
      request: (own, other) => ({
        params: { id: other.agent },
        body: { awsAccountId: own.accountNumber },
      }),
    },
    {
      id: "awsAccountId",
      needs: ["agent"],
      request: (own, other) => ({
        params: { id: own.agent },
        body: { awsAccountId: other.accountNumber },
      }),
    },
  ],
  "POST /v1/agents/approvals/:id/approve": oneId("id", "approval"),
  "POST /v1/agents/approvals/:id/reject": oneId("id", "approval"),

  // API keys
  "POST /v1/api-keys/": {
    needs: [],
    request: () => ({ body: { name: "Isolation key" } }),
  },
  "DELETE /v1/api-keys/:id": oneId("id", "apiKey", CONFIRM),

  // Audit logs
  "GET /v1/audit-logs/": {
    needs: ["auditLog"],
    request: (_own, other) => ({ query: { actorId: other.user } }),
  },
  "GET /v1/audit-logs/export": {
    needs: ["auditLog"],
    request: (_own, other) => ({ query: { actorId: other.user } }),
  },

  // Broadcasts
  "POST /v1/batch/drafts": broadcastRefs(
    [],
    (_own, { audienceType, topicId, segmentId, ...refs }) => ({
      body: {
        name: "Isolation draft",
        ...refs,
        ...(audienceType
          ? { recipientFilter: { audienceType, topicId, segmentId } }
          : {}),
      },
    })
  ),
  "POST /v1/batch/": broadcastRefs([], (own, refs) => ({
    body: newBroadcast(own, refs),
  })),
  "GET /v1/batch/:id": oneId("id", "batch"),
  "GET /v1/batch/:id/content": oneId("id", "batch"),
  "GET /v1/batch/:id/recipients": {
    needs: ["message"],
    request: (_own, other) => ({ params: { id: other.batch } }),
  },
  "GET /v1/batch/:id/clicks": {
    needs: ["message"],
    request: (_own, other) => ({ params: { id: other.batch } }),
  },
  "POST /v1/batch/:id/duplicate": oneId("id", "batch"),
  "PATCH /v1/batch/:id": [
    {
      id: "id",
      ...oneId("id", "batch", { body: { name: "Changed" } }),
    },
    ...broadcastRefs(["batch"], (own, refs) => ({
      params: { id: own.batch },
      body: refs,
    })),
    ...broadcastRefs(["scheduledBatch"], (own, refs) => ({
      params: { id: own.scheduledBatch },
      body: refs,
    })).map((row) => ({ ...row, id: `${row.id}, scheduled` })),
  ],
  "POST /v1/batch/:id/send": [
    {
      id: "id",
      needs: ["batch"],
      request: (own, other) => ({
        params: { id: other.batch },
        body: newBroadcast(own, {}),
      }),
    },
    ...broadcastRefs(["batch"], (own, refs) => ({
      params: { id: own.batch },
      body: newBroadcast(own, refs),
    })),
  ],
  "DELETE /v1/batch/:id": oneId("id", "scheduledBatch"),
  "POST /v1/batch/:id/resume": oneId("id", "failedBatch", { body: {} }),

  // Brand kits
  "GET /v1/brand-kits/:id": oneId("id", "brandKit"),
  // A new default kit clears the flag on the organization's other kits.
  "POST /v1/brand-kits/": {
    needs: [],
    request: () => ({ body: { name: "Isolation kit", isDefault: true } }),
  },
  "POST /v1/brand-kits/:id/default": oneId("id", "brandKit"),
  "PATCH /v1/brand-kits/:id": oneId("id", "brandKit", {
    body: { name: "Changed" },
  }),
  "DELETE /v1/brand-kits/:id": oneId("id", "brandKit", CONFIRM),

  // Contacts
  "GET /v1/contacts/export": {
    needs: ["subscription"],
    request: (_own, other) => ({ query: { topicId: other.topic } }),
    found: (body) => body.total === 1,
  },
  "GET /v1/contacts/:id": oneId("id", "contact"),
  "POST /v1/contacts/": [
    {
      id: "email",
      needs: ["topic"],
      names: "contact",
      request: (own, other) => ({
        body: { email: contactEmailOf(other), topicIds: [own.topic] },
      }),
      found: subscribes,
    },
    {
      id: "externalId",
      needs: [],
      names: "contact",
      request: (own, other) => ({
        body: { email: newEmailOf(own), externalId: externalIdOf(other) },
      }),
    },
    {
      id: "topicIds",
      needs: ["topic"],
      request: (own, other) => ({
        body: { email: newEmailOf(own), topicIds: [other.topic] },
      }),
      found: subscribes,
    },
    {
      id: "topicSlugs",
      needs: ["topic"],
      request: (own, other) => ({
        body: { email: newEmailOf(own), topicSlugs: [slugOf(other.topic)] },
      }),
      found: subscribes,
    },
  ],
  "PATCH /v1/contacts/:id": [
    {
      id: "id",
      needs: ["contact", "topic"],
      request: (own, other) => ({
        params: { id: other.contact },
        body: { firstName: "Changed", topicIds: [own.topic] },
      }),
      found: subscribes,
    },
    {
      id: "externalId",
      needs: ["contact"],
      names: "contact",
      request: (own, other) => ({
        params: { id: own.contact },
        body: { externalId: externalIdOf(other) },
      }),
    },
    {
      id: "topicIds",
      needs: ["contact", "topic"],
      request: (own, other) => ({
        params: { id: own.contact },
        body: { topicIds: [other.topic] },
      }),
      found: subscribes,
    },
    {
      id: "topicSlugs",
      needs: ["contact", "topic"],
      request: (own, other) => ({
        params: { id: own.contact },
        body: { topicSlugs: [slugOf(other.topic)] },
      }),
      found: subscribes,
    },
  ],
  "PUT /v1/contacts/:id/topics": [
    {
      id: "id",
      needs: ["contact", "topic"],
      request: (own, other) => ({
        params: { id: other.contact },
        body: { topicIds: [own.topic] },
      }),
      found: subscribes,
    },
    {
      id: "topicIds",
      needs: ["contact", "topic"],
      request: (own, other) => ({
        params: { id: own.contact },
        body: { topicIds: [other.topic] },
      }),
      found: subscribes,
    },
    {
      id: "topicSlugs",
      needs: ["contact", "topic"],
      request: (own, other) => ({
        params: { id: own.contact },
        body: { topicSlugs: [slugOf(other.topic)] },
      }),
      found: subscribes,
    },
  ],
  "DELETE /v1/contacts/:id": oneId("id", "contact"),
  "DELETE /v1/contacts/": {
    needs: ["contact"],
    request: (_own, other) => ({ body: { ids: [other.contact] } }),
    found: (body) => body.deleted === 1,
  },
  "POST /v1/contacts/events/updated": {
    needs: ["contact"],
    request: (_own, other) => ({
      body: {
        contacts: [{ contactId: other.contact, updatedFields: ["email"] }],
      },
    }),
    // Each contact found gets a `contact_updated` event.
    found: async (_body, own) =>
      (await db.$count(
        schema.contactEvent,
        and(
          eq(schema.contactEvent.organizationId, base.org),
          eq(schema.contactEvent.contactId, own.contact)
        )
      )) === 1,
  },
  "POST /v1/contacts/import": [
    {
      id: "email",
      needs: ["topic"],
      names: "contact",
      request: (own, other) => ({
        body: {
          contacts: [{ email: contactEmailOf(other), firstName: "Changed" }],
          topicIds: [own.topic],
          duplicateStrategy: "update",
        },
      }),
      found: subscribes,
    },
    {
      id: "topicIds",
      needs: ["topic"],
      request: (own, other) => ({
        body: {
          contacts: [{ email: newEmailOf(own) }],
          topicIds: [other.topic],
        },
      }),
      found: subscribes,
    },
    {
      id: "sesValidation.awsAccountId",
      needs: [],
      needsAws: true,
      request: (own, other) => ({
        body: {
          contacts: [{ email: newEmailOf(own) }],
          sesValidation: { awsAccountId: other.account },
        },
      }),
    },
  ],
  "POST /v1/contacts/validate": {
    needs: [],
    needsAws: true,
    request: (_own, other) => ({
      body: { awsAccountId: other.account, emails: ["nobody@example.com"] },
    }),
  },

  // Domains
  "GET /v1/domains/": {
    needs: [],
    needsAws: true,
    request: (_own, other) => ({ query: { awsAccountId: other.account } }),
  },
  "GET /v1/domains/:identity": {
    needs: [],
    needsAws: true,
    request: (_own, other) => ({
      params: { identity: "example.com" },
      query: { awsAccountId: other.account },
    }),
  },

  // Email logs, inbound mail and metrics
  "GET /v1/email/logs/:messageId": {
    needs: ["message"],
    request: (_own, other) => ({
      params: { messageId: sesIdOf(other.message) },
    }),
  },
  "GET /v1/email/inbound": {
    needs: [],
    needsAws: true,
    request: (_own, other) => ({ query: { awsAccountId: other.account } }),
  },
  "GET /v1/email/inbound/:emailId": {
    needs: [],
    needsAws: true,
    request: (_own, other) => ({
      params: { emailId: "message" },
      query: { awsAccountId: other.account },
    }),
  },
  // Filters, not lookups: the ids name one message together.
  "GET /v1/email/metrics/": {
    needs: ["message"],
    request: (_own, other) => ({
      query: {
        dimensions: "domain",
        broadcast_id: other.batch,
        template_id: other.template,
        aws_account_id: other.account,
      },
    }),
    found: ({ totals }) => {
      const { sent, costUsd } = totals as Record<string, number>;
      return sent === 1 && (costUsd as number) > 0;
    },
    refused: ({ body }) => {
      const { totals } = body as { totals: Record<string, unknown> };
      return totals.sent === 0 && totals.costUsd === 0;
    },
  },

  // Events
  "GET /v1/events/:id": oneId("id", "event"),
  "GET /v1/events/": {
    id: "contactEmail",
    needs: ["event"],
    request: (_own, other) => ({
      query: { contactEmail: contactEmailOf(other) },
    }),
    found: (body, own) => JSON.stringify(body).includes(`"${own.event}"`),
  },
  "POST /v1/events/": contactRefs((ref) => ({
    body: { name: "isolation.sent", ...ref },
  })),
  "POST /v1/events/batch": contactRefs((ref) => ({
    body: { events: [{ name: "isolation.sent", ...ref }] },
  })),

  // Segments
  "POST /v1/segments/": {
    needs: ["topic"],
    request: (_own, other) => ({
      body: { name: "Isolation segment", condition: inTopic(other.topic) },
    }),
  },
  "PATCH /v1/segments/:id": [
    {
      id: "id",
      ...oneId("id", "segment", {
        body: { name: "Changed", condition: HAS_EMAIL },
      }),
    },
    {
      id: "condition",
      needs: ["segment", "topic"],
      request: (own, other) => ({
        params: { id: own.segment },
        body: { condition: inTopic(other.topic) },
      }),
    },
  ],
  "GET /v1/segments/:id": oneId("id", "segment"),
  "DELETE /v1/segments/:id": oneId("id", "segment"),
  // Only the topic owner's contact is subscribed to it.
  "POST /v1/segments/preview": {
    needs: ["subscription"],
    request: (_own, other) => ({ body: { condition: inTopic(other.topic) } }),
    found: (body) => body.count === 1,
    refused: ({ body }) => (body as { count?: unknown }).count === 0,
  },

  // Suppressions
  "GET /v1/suppressions/": {
    needs: [],
    needsAws: true,
    request: (_own, other) => ({ query: { awsAccountId: other.account } }),
  },
  "POST /v1/suppressions/": {
    needs: [],
    needsAws: true,
    request: (_own, other) => ({ body: suppression(other) }),
  },
  "POST /v1/suppressions/bulk": {
    needs: [],
    needsAws: true,
    request: (_own, other) => ({ body: { entries: [suppression(other)] } }),
  },
  "DELETE /v1/suppressions/:email": {
    needs: [],
    needsAws: true,
    request: (_own, other) => ({
      params: { email: "nobody@example.com" },
      query: { awsAccountId: other.account, confirm: "true" },
    }),
  },

  // Templates
  "GET /v1/templates/:id": oneId("id", "template", {
    query: { source: "true" },
  }),
  "POST /v1/templates/": {
    needs: [],
    names: "template",
    request: (_own, other) => ({
      body: { name: "Isolation template", slug: slugOf(other.template) },
    }),
  },
  "PATCH /v1/templates/:id": oneId("id", "template", {
    body: { name: "Changed" },
  }),
  "POST /v1/templates/:id/publish": [
    { id: "id", ...withAws(oneId("id", "template", { body: {} })) },
    {
      id: "awsAccountId",
      needs: ["template"],
      needsAws: true,
      request: (own, other) => ({
        params: { id: own.template },
        body: { awsAccountId: other.account },
      }),
    },
  ],
  "POST /v1/templates/:id/duplicate": oneId("id", "template"),
  "DELETE /v1/templates/:id": oneId("id", "template", CONFIRM),
  "DELETE /v1/templates/": {
    needs: ["template"],
    request: (_own, other) => ({
      ...CONFIRM,
      body: { ids: [other.template] },
    }),
    found: (body) => body.deleted === 1,
  },
  "POST /v1/templates/push": {
    needs: [],
    names: "template",
    request: (_own, other) => ({
      body: { ...pushedTemplate(other), force: true },
    }),
  },
  "POST /v1/templates/push/batch": {
    needs: [],
    names: "template",
    request: (_own, other) => ({
      body: { templates: [{ ...pushedTemplate(other), force: true }] },
    }),
  },
  "GET /v1/templates/library/file": {
    needs: ["libraryFile"],
    request: (_own, other) => ({
      query: { path: libraryPathOf(other.libraryFile) },
    }),
  },
  "PUT /v1/templates/library/file": {
    needs: [],
    names: "libraryFile",
    request: (_own, other) => ({
      body: {
        path: libraryPathOf(other.libraryFile),
        source: "export const changed = 1;\n",
      },
    }),
  },

  // Template edits
  "GET /v1/templates/:id/tree": oneId("id", "template"),
  "GET /v1/templates/:id/inline": {
    needs: ["template"],
    request: (_own, other) => ({
      params: { id: other.template },
      query: { nodeId: other.blockNode },
    }),
  },
  "POST /v1/templates/:id/ops": {
    needs: ["template"],
    request: (_own, other) => ({
      params: { id: other.template },
      body: {
        ops: [{ op: "setText", id: other.textNode, text: "Changed" }],
        bundleHash: other.bundleHash,
      },
    }),
  },
  "GET /v1/templates/:id/ops": {
    needs: ["draft"],
    request: (_own, other) => ({ params: { id: other.template } }),
  },
  "GET /v1/templates/:id/ops/head": {
    needs: ["draft"],
    request: (_own, other) => ({ params: { id: other.template } }),
  },
  "GET /v1/templates/:id/drafts": {
    needs: ["draft"],
    request: (_own, other) => ({ params: { id: other.template } }),
  },
  "POST /v1/templates/:id/render": oneId("id", "template", { body: {} }),
  "POST /v1/templates/:id/drafts/:turnId/keep": draftRow({}),
  "POST /v1/templates/:id/drafts/:turnId/undo": draftRow({ body: { seq: 1 } }),
  "DELETE /v1/templates/:id/drafts/:turnId": draftRow({}),
  // The ticket opens the template's live connection, so only the status shows a
  // refusal.
  "POST /v1/realtime/tickets": {
    needs: ["template"],
    request: (_own, other) => ({ body: { templateId: other.template } }),
    refused: ({ status }) => status === 404,
  },

  // Tenants
  "GET /v1/tenants/:name": {
    needs: ["tenant"],
    request: (_own, other) => ({ params: { name: slugOf(other.tenant) } }),
  },
  "POST /v1/tenants/": [
    {
      id: "name",
      needs: [],
      names: "tenant",
      request: (_own, other) => ({ body: { name: slugOf(other.tenant) } }),
    },
    {
      id: "defaultAwsAccountId",
      needs: [],
      request: (own, other) => ({
        body: {
          name: `${own.set}-new`,
          defaultAwsAccountId: other.account,
        },
      }),
    },
  ],
  "PATCH /v1/tenants/:name": [
    {
      id: "name",
      needs: ["tenant"],
      request: (_own, other) => ({
        params: { name: slugOf(other.tenant) },
        body: { displayName: "Changed" },
      }),
    },
    {
      id: "defaultAwsAccountId",
      needs: ["tenant"],
      request: (own, other) => ({
        params: { name: slugOf(own.tenant) },
        body: { defaultAwsAccountId: other.account },
      }),
    },
  ],
  "DELETE /v1/tenants/:name": {
    needs: ["tenant"],
    request: (_own, other) => ({ params: { name: slugOf(other.tenant) } }),
  },

  // Topics
  "GET /v1/topics/:id": oneId("id", "topic"),
  "GET /v1/topics/:id/subscribers": {
    needs: ["subscription"],
    request: (_own, other) => ({ params: { id: other.topic } }),
  },
  "POST /v1/topics/": {
    needs: [],
    names: "topic",
    request: (_own, other) => ({
      body: { name: "Isolation topic", slug: slugOf(other.topic) },
    }),
  },
  "PATCH /v1/topics/:id": [
    { id: "id", ...oneId("id", "topic", { body: { name: "Changed" } }) },
    {
      id: "slug",
      needs: ["topic"],
      names: "topic",
      request: (own, other) => ({
        params: { id: own.topic },
        body: { slug: slugOf(other.topic) },
      }),
    },
  ],
  "DELETE /v1/topics/:id": oneId("id", "topic", CONFIRM),

  // Last: afterwards A holds an account with B's 12-digit AWS account number,
  // which is allowed, and a row that sends that number would find it.
  "POST /v1/connections/": {
    needs: [],
    request: (_own, other) => ({
      body: { accountId: other.accountNumber, region: "us-east-1" },
    }),
  },
};

function pushedWorkflow(other: Ids) {
  return {
    ...workflowDefinition(PREFIX),
    slug: slugOf(other.workflow),
    steps: [
      {
        id: "step-1",
        type: "send_email",
        name: "Step",
        position: { x: 0, y: 0 },
        config: { type: "send_email", templateId: slugOf(other.template) },
      },
    ],
  };
}

function pushedTemplate(other: Ids) {
  return { ...templateDefinition(PREFIX), slug: slugOf(other.template) };
}

function suppression(other: Ids) {
  return {
    awsAccountId: other.account,
    email: "nobody@example.com",
    reason: "BOUNCE",
  };
}

function draftRow(rest: Omit<Fixture, "params">): Row {
  return {
    needs: ["draft"],
    request: (_own, other) => ({
      params: { id: other.template, turnId: turnOf(other.draft) },
      ...rest,
    }),
  };
}

type List = {
  id?: string;
  query?: Record<string, string>;
  /** The answer holds A's own rows: by default a row of this table. */
  shows: string | ((body: Record<string, unknown>) => boolean);
};

/**
 * Routes that take no id: they show A's rows, and nothing of B's. B's rows are
 * the newest, so a page of the longest size would start with them.
 */
const LISTS: Record<string, List | List[]> = {
  "GET /v1/workflows/": { query: { pageSize: "100" }, shows: "workflow" },
  "GET /v1/workflows/pull": { shows: "workflow" },
  "GET /v1/account/health": { shows: "awsAccount" },
  "GET /v1/agents/": { shows: "agent" },
  "GET /v1/agents/approvals": { shows: "agentApprovalQueue" },
  "GET /v1/api-keys/": { shows: "apiKey" },
  "GET /v1/batch/": { query: { pageSize: "100" }, shows: "batchSend" },
  "GET /v1/brand-kits/": { shows: "brandKit" },
  "GET /v1/connections/": { shows: "awsAccount" },
  "GET /v1/contacts/": { query: { pageSize: "100" }, shows: "contact" },
  "GET /v1/email/logs/": { query: { limit: "100" }, shows: "messageSend" },
  "GET /v1/events/": { query: { pageSize: "100" }, shows: "contactEvent" },
  // Counts, not rows: they are exactly A's.
  "GET /v1/events/analytics": {
    shows: (body) => {
      const count = orgs.ourRows.filter(
        (r) => r.table === "contactEvent"
      ).length;
      return (
        count > 0 &&
        body.totalEvents === count &&
        body.eventsThisPeriod === count &&
        body.activeContacts === count &&
        JSON.stringify(body.topEventNames) ===
          JSON.stringify([{ name: OWN_TEXT, count }])
      );
    },
  },
  "GET /v1/events/names": {
    shows: (body) =>
      JSON.stringify(body.eventNames) === JSON.stringify([OWN_TEXT]),
  },
  "GET /v1/segments/": { query: { limit: "100" }, shows: "segment" },
  "GET /v1/templates/library": { shows: "templateLibraryFile" },
  "GET /v1/templates/pull": [
    { shows: "template" },
    { id: "paged", query: { limit: "200" }, shows: "template" },
  ],
  "GET /v1/templates/": { query: { limit: "100" }, shows: "template" },
  // The answer holds no id, so look for the name.
  "GET /v1/tenants/": {
    query: { limit: "100" },
    shows: (body) => {
      const names = (body.tenants as { name: string }[]).map((t) => t.name);
      return orgs.ourRows.some(
        ({ table, row }) =>
          table === "tenant" && names.includes(row.name as string)
      );
    },
  },
  "GET /v1/topics/": { shows: "topic" },
};

/** Routes that read no organization's rows, each with its reason. */
const EXCEPTIONS: Record<string, string> = {
  "POST /v1/templates/compile":
    "compiles the source it is sent; no id, no write",
  "POST /v1/templates/migrate-variables":
    "rewrites the source it is sent; reads no rows, no id, no write",
};

const CASES = casesOf(ISOLATION_ROWS)
  // Some routes take ids of at most 36 characters, so a set's name is short.
  .map((row, index) => ({ ...row, set: `a${index}` }));

// ── The test ───────────────────────────────────────────────────────────────

beforeAll(async () => {
  await orgs.seed(CASES);
  const now = new Date();
  await db.insert(schema.session).values({
    id: `${PREFIX}-session`,
    token: SESSION_TOKEN,
    userId: base.user,
    activeOrganizationId: base.org,
    expiresAt: new Date(now.getTime() + 3_600_000),
    // Creating an API key needs a sign-in from the last 10 minutes.
    verifiedAt: now,
    createdAt: now,
    updatedAt: now,
  });
}, 120_000);

afterAll(async () => {
  await db
    .delete(schema.session)
    .where(eq(schema.session.id, `${PREFIX}-session`));
  await orgs.cleanup();
}, 120_000);

function routeOf(key: string): Route {
  const route = routes.find((r) => r.key === key);
  if (!route) throw new Error(`no route ${key}`);
  return route;
}

describe("the rows", () => {
  it("cover every route, and name only routes that exist", () => {
    const named = new Set(
      [ISOLATION_ROWS, LISTS, EXCEPTIONS].flatMap((rows) => Object.keys(rows))
    );
    expect([...named].sort()).toEqual(routes.map((route) => route.key).sort());
  });
});

// Before the requests below, which add rows to A's lists.
describe("a list of organization A's", () => {
  it.each(casesOf(LISTS).map((list) => [list.name, list] as const))(
    "%s",
    async (_name, { key, row: list }) => {
      const request = { query: list.query };
      const result = await call(routeOf(key), SESSION_TOKEN, request, MISSING);
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(orgs.shownOf(result.body, request)).toEqual([]);
      const { shows } = list;
      const answer = JSON.stringify(result.body);
      const showsOurs =
        typeof shows === "string"
          ? orgs.ourRows.some(
              ({ table, row }) =>
                table === shows && answer.includes(`"${row.path ?? row.id}"`)
            )
          : shows(result.body as Record<string, unknown>);
      expect(showsOurs, answer.slice(0, 1000)).toBe(true);
    }
  );
});

describe("organization A with organization B's ids", () => {
  it.each(CASES.map((row) => [row.name, row] as const))(
    "%s",
    async (_name, { key, row, set }) => {
      const route = routeOf(key);
      const mine = orgs.ownIds(`${set}c`, row.needs);
      const spare = orgs.ownIds(`${set}r`, row.needs);

      const callsAtStart = outside.calls;
      const control = await call(
        route,
        SESSION_TOKEN,
        row.request(mine, mine),
        MISSING
      );
      const answer = control.body as Record<string, unknown> | null;
      const says = `the control answered ${control.status} ${JSON.stringify(answer)}`;
      expect(missedTheHandler(control), says).toBe(false);
      if (row.needsAws) {
        expect(outside.calls, `${says}, AWS calls`).toBeGreaterThan(
          callsAtStart
        );
      } else {
        expect(control.status, says).toBeLessThan(300);
        expect(answer?.success, says).not.toBe(false);
      }
      if (row.found) {
        expect(await row.found(answer ?? {}, mine), says).toBe(true);
      }

      const request = row.request(spare, orgs.theirIds(set, row.names));
      const callsBefore = outside.calls;
      const result = await call(route, SESSION_TOKEN, request, MISSING);
      const theirs = await orgs.rereadTheirs();
      const got = `answered ${result.status}`;
      expect(theirs.after, got).toEqual(theirs.before);
      expect(orgs.shownOf(result.body, request), got).toEqual([]);
      expect(missedTheHandler(result), got).toBe(false);
      expect(outside.calls - callsBefore, `${got}, AWS calls`).toBe(0);
      expect(result.status, got).toBeLessThan(500);
      if (row.names) {
        expect(result.status, "the control's status").toBe(control.status);
      }
      if (row.refused) {
        expect(row.refused(result), got).toBe(true);
      }
    }
  );

  it("leaves none of B's ids in A's rows", async () => {
    const held = await orgs.heldIds([EXPORT_FILTER]);
    expect(held, held.join("\n")).toEqual([]);
  });
});
