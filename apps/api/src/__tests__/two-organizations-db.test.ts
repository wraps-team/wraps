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

import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import * as schema from "@wraps/db";
import { type Doc, type DocNode, parse } from "@wraps/template-engine";
import { applyTemplateOps, loadTemplateModuleSet } from "@wraps/template-store";
import { and, eq, getTableColumns, sql } from "drizzle-orm";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { Elysia } from "elysia";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  baseOrgIds,
  cleanupBaseOrg,
  seedBaseOrg,
} from "../(ee)/__tests__/fixtures/real-db";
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
const base = baseOrgIds(PREFIX);
const B_USER = `${PREFIX}-b-user`;
const SESSION_TOKEN = `${PREFIX}-token-${randomBytes(8).toString("hex")}`;
const MISSING = `${PREFIX}-missing`;

// Template-ops routes answer 404 to orgs outside the template-editor rollout.
process.env.WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS = base.org;
// Unset, these make the workflow queue and scheduler skip their AWS call, and
// a request that got past a lookup would leave no trace.
process.env.WORKFLOW_QUEUE_URL = "https://sqs.invalid/queue";
process.env.WORKFLOW_QUEUE_ARN = "arn:aws:sqs:us-east-1:000000000000:queue";
process.env.SCHEDULER_ROLE_ARN = "arn:aws:iam::000000000000:role/scheduler";
process.env.REALTIME_TICKET_SECRET = randomBytes(32).toString("hex");
process.env.REALTIME_URL = "wss://realtime.invalid";

const routes = await collectRoutes();

// ── The rows of one organization ───────────────────────────────────────────

const ROW_TYPES = [
  "account",
  "contact",
  "topic",
  "subscription",
  "segment",
  "template",
  "draft",
  "batch",
  "scheduledBatch",
  "failedBatch",
  "brandKit",
  "defaultBrandKit",
  "workflow",
  "failedExecution",
  "waitingExecution",
  "agent",
  "approval",
  "apiKey",
  "event",
  "message",
  "libraryFile",
  "auditLog",
] as const;
type RowType = (typeof ROW_TYPES)[number];

/** Row types whose rows point at rows of another type. */
const PARENTS: Partial<Record<RowType, RowType[]>> = {
  subscription: ["contact", "topic"],
  draft: ["template"],
  failedExecution: ["workflow", "contact"],
  waitingExecution: ["workflow", "contact"],
  approval: ["agent"],
  event: ["contact"],
  message: ["contact", "batch", "template"],
};

type Owner = {
  org: string;
  user: string;
  accountId: string;
  /** The 12-digit AWS account number. */
  accountNumber: string;
  /** A value for a free-text column: unique in each of B's columns. */
  text: () => string;
  /** When its rows were created. B's are the newest, so first in any list. */
  createdAt: Date;
};

/** The ids a request can name: one set of rows, and what its owner shares. */
type Ids = Record<RowType, string> & {
  set: string;
  user: string;
  accountNumber: string;
  /** Node ids and the bundle hash of the set's template source. */
  textNode: string;
  blockNode: string;
  bundleHash: string;
};

const emailOf = (id: string) => `${id}@example.com`;
const contactEmailOf = (ids: Ids) => emailOf(`${ids.set}-contact`);
const externalIdOf = (ids: Ids) => `${ids.set}-external`;
/** Contact routes read an id that isn't a UUID as an external id. */
const uuidOf = (id: string) =>
  createHash("sha256")
    .update(id)
    .digest("hex")
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5");
const slugOf = (id: string) => `${id}-slug`;
const libraryPathOf = (id: string) => `templates/_components/${id}.tsx`;
const sesIdOf = (message: string) => `${message}-ses`;
const turnOf = (draft: string) => `${draft}-turn`;
/** One path for every template, so a draft can be copied between templates. */
const ENTRY = "templates/entry.tsx";

const templateSource = (text: string) =>
  `import { Html, Text } from "@react-email/components";
export default function T() {
  return (
    <Html>
      <Text>${text}</Text>
    </Html>
  );
}
`;

function nodesOf(source: string) {
  const doc: Doc = parse({ entry: ENTRY, files: { [ENTRY]: source } });
  const nodes: DocNode[] = [...doc.nodes.values()];
  const textNode = nodes.find((n) => n.kind === "text")?.id;
  const blockNode = nodes.find(
    (n) => n.kind === "element" && n.tag === "Text"
  )?.id;
  if (!(textNode && blockNode)) {
    throw new Error("the template source has no text node");
  }
  return { textNode, blockNode };
}

const WORKFLOW_STEPS = [
  {
    id: "step-1",
    type: "exit",
    name: "Step",
    position: { x: 0, y: 0 },
    config: {},
  },
];

type Insert = readonly [PgTable, Record<string, unknown>];

/** The rows of each type, in the order `PARENTS` needs. */
function rowsOf(type: RowType, ids: Ids, owner: Owner): Insert[] {
  const id = ids[type];
  const { org, text } = owner;
  const { createdAt } = owner;
  const own = { id, organizationId: org, createdAt, updatedAt: createdAt };
  const batch = {
    ...own,
    awsAccountId: owner.accountId,
    channel: "email",
    name: text(),
    subject: text(),
    previewText: text(),
    from: "sender@example.com",
    fromName: text(),
    htmlContent: `<p>${text()}</p>`,
    body: text(),
    totalRecipients: 1,
  };
  const execution = {
    ...own,
    workflowId: ids.workflow,
    contactId: ids.contact,
    allowReentry: true,
    currentStepId: "step-1",
    definitionSnapshot: {
      steps: WORKFLOW_STEPS,
      transitions: [],
      workflowVersion: 1,
    },
    triggerData: { note: text() },
  };
  switch (type) {
    case "account":
      // B's is the base fixture's; A's is a second one, for the route that
      // deletes it.
      return id === owner.accountId
        ? []
        : [
            [
              schema.awsAccount,
              {
                ...own,
                name: text(),
                accountId: "000000000001",
                region: "us-east-1",
                roleArn: "arn:aws:iam::000000000001:role/wraps",
                externalId: `${id}-external`,
              },
            ],
          ];
    case "contact":
      return [
        [
          schema.contact,
          {
            ...own,
            email: contactEmailOf(ids),
            emailHash: schema.hashContactValue(contactEmailOf(ids)),
            emailStatus: "active",
            externalId: externalIdOf(ids),
            firstName: text(),
            lastName: text(),
            company: text(),
            jobTitle: text(),
            properties: { note: text() },
          },
        ],
      ];
    case "topic":
      return [
        [
          schema.topic,
          { ...own, name: text(), slug: slugOf(id), description: text() },
        ],
      ];
    case "subscription":
      return [
        [
          schema.contactTopic,
          {
            id,
            contactId: ids.contact,
            topicId: ids.topic,
            status: "subscribed",
            channel: "email",
          },
        ],
      ];
    case "segment":
      return [
        [
          schema.segment,
          {
            ...own,
            name: text(),
            description: text(),
            condition: HAS_EMAIL,
          },
        ],
      ];
    case "template":
      return [
        [
          schema.template,
          {
            ...own,
            name: text(),
            slug: slugOf(id),
            description: text(),
            subject: text(),
            previewText: text(),
            content: { note: text() },
            source: templateSource(TEMPLATE_TEXT[org] as string),
            sourceFormat: "react-email",
            cliProjectPath: ENTRY,
            compiledHtml: `<p>${text()}</p>`,
            compiledText: text(),
            channel: "email",
          },
        ],
      ];
    case "batch":
      return [[schema.batchSend, { ...batch, status: "draft" }]];
    case "scheduledBatch":
      return [
        [
          schema.batchSend,
          {
            ...batch,
            status: "scheduled",
            scheduledFor: new Date(Date.now() + 7 * 24 * 3_600_000),
          },
        ],
      ];
    case "failedBatch":
      return [
        [
          schema.batchSend,
          { ...batch, status: "failed", errorMessage: text() },
        ],
      ];
    case "brandKit":
    case "defaultBrandKit":
      return [
        [
          schema.brandKit,
          {
            ...own,
            name: text(),
            companyName: text(),
            companyAddress: text(),
            isDefault: type === "defaultBrandKit",
          },
        ],
      ];
    case "workflow":
      return [
        [
          schema.workflow,
          {
            ...own,
            name: text(),
            description: text(),
            slug: slugOf(id),
            status: "enabled",
            triggerType: "api",
            triggerConfig: {},
            steps: WORKFLOW_STEPS,
            transitions: [],
            sourceTs: text(),
            pushedFromCli: true,
            sourceHash: "0",
            allowReentry: true,
          },
        ],
      ];
    case "failedExecution":
      return [
        [
          schema.workflowExecution,
          {
            ...execution,
            status: "failed",
            error: text(),
            errorStepId: "step-1",
          },
        ],
      ];
    case "waitingExecution":
      return [[schema.workflowExecution, { ...execution, status: "waiting" }]];
    case "agent":
      return [
        [
          schema.agent,
          {
            ...own,
            name: `${id} ${text()}`,
            emailAddress: emailOf(id),
            domain: "example.com",
            policy: {
              maxPerHour: 1,
              maxPerDay: 1,
              allowedRecipients: [`${text()}@example.com`],
              allowedRecipientDomains: [],
            },
          },
        ],
      ];
    case "approval":
      return [
        [
          schema.agentApprovalQueue,
          {
            ...own,
            agentId: ids.agent,
            payload: {
              from: "sender@example.com",
              to: "to@example.com",
              subject: text(),
              text: text(),
            },
            reason: text(),
          },
        ],
      ];
    case "apiKey":
      return [
        [
          schema.apiKey,
          {
            ...own,
            name: text(),
            keyHash: `${id}-hash`,
            prefix: "wraps_live_",
          },
        ],
      ];
    case "event":
      return [
        [
          schema.contactEvent,
          {
            ...own,
            contactId: ids.contact,
            eventName: text(),
            eventData: { note: text() },
          },
        ],
      ];
    case "message":
      return [
        [
          schema.messageSend,
          {
            ...own,
            awsAccountId: owner.accountId,
            contactId: ids.contact,
            batchSendId: ids.batch,
            emailTemplateId: ids.template,
            channel: "email",
            sourceType: "batch",
            recipient: contactEmailOf(ids),
            messageId: sesIdOf(id),
            subject: text(),
            from: `sender@${text()}.example.com`,
            fromName: text(),
            body: text(),
            status: "clicked",
            sentAt: new Date(),
            deliveredAt: new Date(),
            openedAt: new Date(),
            clickedAt: new Date(),
            clickedUrl: `https://example.com/${text()}`,
          },
        ],
      ];
    case "libraryFile":
      return [
        [
          schema.templateLibraryFile,
          {
            ...own,
            path: libraryPathOf(id),
            source: `export const text = "${text()}";\n`,
            sourceHash: "0",
          },
        ],
      ];
    case "auditLog":
      return [
        [
          schema.auditLog,
          {
            ...own,
            userId: owner.user,
            actorEmail: emailOf(id),
            action: "isolation.seeded",
            resource: "isolation",
            metadata: { note: text() },
          },
        ],
      ];
    case "draft":
      // Copied from the draft `openDraft` makes through the store.
      return [];
    default:
      return type satisfies never;
  }
}

const HAS_EMAIL = {
  logic: "AND",
  groups: [{ filters: [{ field: "email", operator: "exists", value: "" }] }],
};
const inTopic = (topicId: string) => ({
  logic: "AND",
  groups: [
    { filters: [{ field: "topics", operator: "hasTopic", value: topicId }] },
  ],
});

const OWN_TEXT = "own-text";
const NEEDLE = `${PREFIX}-needle-`;
let needles = 0;
const needle = () => {
  needles += 1;
  return `${NEEDLE}${needles}`;
};
/** The text node of each organization's templates. */
const TEMPLATE_TEXT: Record<string, string> = {
  [base.org]: OWN_TEXT,
  [base.otherOrg]: needle(),
};

/** The bundle hash of those templates, computed by the store. */
const BUNDLE_HASH: Record<string, string> = {};

function idsOf(set: string, owner: Owner, needs: ReadonlySet<RowType>): Ids {
  const ids = Object.fromEntries(
    ROW_TYPES.map((type) => [type, `${PREFIX}-${set}-${type}`])
  ) as Record<RowType, string>;
  return {
    ...ids,
    contact: uuidOf(ids.contact),
    account: needs.has("account") ? ids.account : owner.accountId,
    set: `${PREFIX}-${set}`,
    user: owner.user,
    accountNumber: owner.accountNumber,
    ...nodesOf(templateSource(TEMPLATE_TEXT[owner.org] as string)),
    bundleHash: BUNDLE_HASH[owner.org] ?? "",
  };
}

/** `needs` and the types their rows point at. */
function withParents(needs: readonly RowType[]): Set<RowType> {
  const all = new Set<RowType>();
  const add = (type: RowType) => {
    for (const parent of PARENTS[type] ?? []) add(parent);
    all.add(type);
  };
  for (const type of needs) add(type);
  return all;
}

/** Inserts every row of `inserts`, one statement a table. */
async function insertAll(inserts: Insert[]) {
  const byTable = new Map<PgTable, Record<string, unknown>[]>();
  for (const [table, row] of inserts) {
    byTable.set(table, [...(byTable.get(table) ?? []), row]);
  }
  for (const [table, rows] of byTable) {
    await db.insert(table).values(rows as never);
  }
}

/** Stages one change on `template` through the store, as the editor does. */
async function openDraft(owner: Owner, template: string, turnId: string) {
  const ctx = {
    db,
    organizationId: owner.org,
    userId: null,
    apiKeyId: null,
    origin: "api",
    compile: () => Promise.reject(new Error("a draft is not compiled")),
  } as unknown as Parameters<typeof applyTemplateOps>[0];
  const loaded = await loadTemplateModuleSet(ctx, template, {});
  if (loaded.kind !== "ok") {
    throw new Error(`the seeded template is ${loaded.kind}`);
  }
  BUNDLE_HASH[owner.org] = loaded.bundleHash;
  const { textNode } = nodesOf(
    templateSource(TEMPLATE_TEXT[owner.org] as string)
  );
  const applied = await applyTemplateOps(ctx, {
    id: template,
    ops: [{ op: "setText", id: textNode, text: owner.text() }],
    bundleHash: loaded.bundleHash,
    turnId,
    commit: false,
    source: "dashboard",
  });
  if (applied.kind !== "ok") {
    throw new Error(`the seeded draft is ${applied.kind}`);
  }
}

// ── What an organization holds ─────────────────────────────────────────────

type Tables = {
  orgScoped: readonly string[];
  child: Record<string, string>;
};
// The list the organization checks use: a new table joins this test with it.
const tables: Tables = await import(
  path.resolve(import.meta.dirname, "../../../../baseline/org-tables.ts")
);

function tableOf(name: string): PgTable {
  const table = (schema as unknown as Record<string, PgTable>)[name];
  if (!table) {
    throw new Error(`@wraps/db exports no table ${name}`);
  }
  return table;
}

/** Every row of `org`, in every table that holds an organization's rows. */
function everyRowOf(org: string) {
  const selects = tables.orgScoped.map((name) => {
    const table = tableOf(name);
    const { organizationId } = getTableColumns(table);
    return sql`select ${name} as "table", to_jsonb(${table}) as "row" from ${table} where ${organizationId} = ${org}`;
  });
  for (const [name, parentName] of Object.entries(tables.child)) {
    const table = tableOf(name);
    const parent = tableOf(parentName);
    const link = getTableConfig(table)
      .foreignKeys.map((key) => key.reference())
      .find((ref) => ref.foreignTable === parent);
    const [column] = link?.columns ?? [];
    const [target] = link?.foreignColumns ?? [];
    if (!(column && target)) {
      throw new Error(`${name} has no foreign key to ${parentName}`);
    }
    const { organizationId } = getTableColumns(parent);
    selects.push(
      sql`select ${name} as "table", to_jsonb(${table}) as "row" from ${table} join ${parent} on ${column} = ${target} where ${organizationId} = ${org}`
    );
  }
  selects.push(
    sql`select 'organization' as "table", to_jsonb(${schema.organization}) as "row" from ${schema.organization} where ${schema.organization.id} = ${org}`,
    sql`select 'subscription' as "table", to_jsonb(${schema.subscription}) as "row" from ${schema.subscription} where ${schema.subscription.referenceId} = ${org}`
  );
  return selects;
}

type StoredRow = { table: string; row: Record<string, unknown> };

/** Reads them in one statement, so one round trip. */
async function readRows(org: string): Promise<StoredRow[]> {
  const { rows } = await db.execute(
    sql`${sql.join(everyRowOf(org), sql` union all `)} order by 1`
  );
  return rows as StoredRow[];
}

/** The rows by table and id, to compare and to print a readable difference. */
function byId(rows: StoredRow[]): Record<string, unknown> {
  return Object.fromEntries(
    rows.map(({ table, row }) => [
      `${table} ${row.id ?? JSON.stringify(row)}`,
      row,
    ])
  );
}

function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object") return [];
  return Object.values(value).flatMap(stringsIn);
}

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

  // Segments. A condition stores a topic id as sent, on purpose: it is only
  // ever read inside the organization's own contacts, which the preview row
  // checks. So the first two rows send a condition without one.
  "POST /v1/segments/": {
    needs: [],
    request: () => ({
      body: { name: "Isolation segment", condition: HAS_EMAIL },
    }),
  },
  "PATCH /v1/segments/:id": oneId("id", "segment", {
    body: { name: "Changed", condition: HAS_EMAIL },
  }),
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
      const count = ourRows.filter((r) => r.table === "contactEvent").length;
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
  "GET /v1/topics/": { shows: "topic" },
};

/** Routes that read no organization's rows, each with its reason. */
const EXCEPTIONS: Record<string, string> = {
  "POST /v1/templates/compile":
    "compiles the source it is sent; no id, no write",
  "POST /v1/templates/migrate-variables":
    "rewrites the source it is sent; reads no rows, no id, no write",
};

/**
 * A row of A's without the one value that may be an id of B's: an audit-log
 * export records the filter it was called with, and nothing looks the id up.
 */
function searchable({ table, row }: StoredRow): Record<string, unknown> {
  if (table !== "auditLog" || row.action !== "audit_log.exported") return row;
  const metadata = row.metadata as { filter: Record<string, unknown> };
  const { actorId: _recorded, ...filter } = metadata.filter;
  return { ...row, metadata: { ...metadata, filter } };
}

/** One case for each row of a table that is keyed by route. */
const casesOf = <T extends { id?: string }>(rows: Record<string, T | T[]>) =>
  Object.entries(rows).flatMap(([key, value]) =>
    [value].flat().map((row) => ({
      name: row.id ? `${key} (${row.id})` : key,
      key,
      row: row as T,
    }))
  );

const CASES = casesOf(ISOLATION_ROWS)
  // Some routes take ids of at most 36 characters, so a set's name is short.
  .map((row, index) => ({ ...row, set: `a${index}` }));

// ── The test ───────────────────────────────────────────────────────────────

const A: Owner = {
  org: base.org,
  user: base.user,
  accountId: base.awsAccount,
  accountNumber: "",
  text: () => OWN_TEXT,
  createdAt: new Date(Date.now() - 3_600_000),
};
const B: Owner = {
  org: base.otherOrg,
  user: B_USER,
  accountId: base.otherAwsAccount,
  accountNumber: "",
  text: needle,
  createdAt: new Date(),
};
const NO_NEEDS = new Set<RowType>();
let theirs: Ids;
/** B's own row for a request that names one: see `Row.names`. */
const namedIds = (set: string) => idsOf(`b${set}`, B, NO_NEEDS);
/** B's rows as the last test left them, and the ids, names and hashes in them. */
let theirRows: StoredRow[] = [];
/** A's rows before the first request. */
let ourRows: StoredRow[] = [];
let theirValues: string[] = [];

beforeAll(async () => {
  const fixture = await seedBaseOrg(PREFIX);
  A.accountNumber = fixture.accountNumber;
  B.accountNumber = fixture.otherAccountNumber;
  const now = new Date();
  await db
    .update(schema.subscription)
    .set({ plan: "business" })
    .where(eq(schema.subscription.id, base.subscription));
  await db.insert(schema.user).values({
    id: B_USER,
    email: emailOf(B_USER),
    name: needle(),
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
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
  // Both accounts have an SES plan and an inbound bucket, so validation and
  // inbound routes get as far as AWS.
  for (const owner of [A, B]) {
    await db
      .update(schema.awsAccount)
      .set({
        name: owner.text(),
        features: { email: { inboundBucketName: "wraps-inbound" } } as never,
        healthDetail: {
          sesPricingPlan: { current: "PRO", next: null },
          reasons: [owner.text()],
        } as never,
      })
      .where(eq(schema.awsAccount.id, owner.accountId));
  }

  // B's rows, once. A's, twice for each request: the control may use its rows
  // up, and the request after it needs its own.
  const all = new Set(ROW_TYPES);
  all.delete("account");
  const copied = idsOf("copied", A, NO_NEEDS);
  theirs = idsOf("b", B, all);
  const mine = CASES.flatMap(({ row, set }) => {
    const needs = withParents(row.needs);
    return ["c", "r"].map((run) => ({
      needs,
      ids: idsOf(`${set}${run}`, A, needs),
    }));
  });
  await insertAll([
    ...[...all].flatMap((type) => rowsOf(type, theirs, B)),
    ...CASES.flatMap(({ row, set }) =>
      row.names ? rowsOf(row.names, namedIds(set), B) : []
    ),
    ...rowsOf("template", copied, A),
    ...ROW_TYPES.flatMap((type) =>
      mine
        .filter(({ needs }) => needs.has(type))
        .flatMap(({ ids }) => rowsOf(type, ids, A))
    ),
  ]);
  await openDraft(B, theirs.template, turnOf(theirs.draft));
  await openDraft(A, copied.template, turnOf(copied.draft));
  theirs.bundleHash = BUNDLE_HASH[B.org] as string;
  await copyDraft(
    copied.template,
    mine.filter(({ needs }) => needs.has("draft")).map(({ ids }) => ids)
  );

  theirRows = await readRows(B.org);
  ourRows = await readRows(A.org);
  const ours = new Set(stringsIn(ourRows));
  theirValues = [
    ...new Set(
      stringsIn(theirRows).filter(
        (value) =>
          !ours.has(value) &&
          (value.includes(PREFIX) || /^[0-9a-f-]{36,64}$/.test(value))
      )
    ),
  ];
}, 120_000);

afterAll(async () => {
  await db
    .delete(schema.session)
    .where(eq(schema.session.id, `${PREFIX}-session`));
  await cleanupBaseOrg(PREFIX);
  await db.delete(schema.user).where(eq(schema.user.id, B_USER));
}, 120_000);

/** Gives each of `sets` the draft that `from` holds. */
async function copyDraft(from: string, sets: Ids[]) {
  const [draft] = await db
    .select()
    .from(schema.templateDraft)
    .where(eq(schema.templateDraft.templateId, from));
  const ops = await db
    .select()
    .from(schema.templateOp)
    .where(eq(schema.templateOp.templateId, from));
  await insertAll(
    sets.flatMap((ids): Insert[] => [
      [
        schema.templateDraft,
        {
          ...draft,
          id: ids.draft,
          templateId: ids.template,
          turnId: turnOf(ids.draft),
        },
      ],
      ...ops.map(
        (op): Insert => [
          schema.templateOp,
          {
            ...op,
            id: `${ids.draft}-op-${op.seq}`,
            templateId: ids.template,
            draftId: ids.draft,
            turnId: turnOf(ids.draft),
          },
        ]
      ),
    ])
  );
}

/** What the answer holds of B's, once the values the request sent are out. */
function shownOf(result: Result, request: Fixture): string[] {
  const sent = stringsIn(request)
    .filter((value) => theirValues.some((theirs) => value.includes(theirs)))
    .sort((a, b) => b.length - a.length);
  // Whole values only: a slug that was sent doesn't cover the id inside it.
  const answer = sent.reduce(
    (text, value) => text.replaceAll(JSON.stringify(value).slice(1, -1), ""),
    JSON.stringify(result.body)
  );
  return [
    ...(answer.match(new RegExp(`${NEEDLE}\\d+`, "g")) ?? []),
    ...theirValues.filter((value) => answer.includes(value)),
  ];
}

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
      expect(shownOf(result, request)).toEqual([]);
      const { shows } = list;
      const answer = JSON.stringify(result.body);
      const showsOurs =
        typeof shows === "string"
          ? ourRows.some(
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
      const needs = withParents(row.needs);
      const mine = idsOf(`${set}c`, A, needs);
      const spare = idsOf(`${set}r`, A, needs);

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

      const named = namedIds(set);
      const other = row.names
        ? { ...theirs, [row.names]: named[row.names], set: named.set }
        : theirs;
      const request = row.request(spare, other);
      const callsBefore = outside.calls;
      const result = await call(route, SESSION_TOKEN, request, MISSING);
      const untouched = theirRows;
      theirRows = await readRows(B.org);
      const got = `answered ${result.status}`;
      expect(byId(theirRows), got).toEqual(byId(untouched));
      expect(shownOf(result, request), got).toEqual([]);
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
    const ids = [
      ...new Set([
        B.org,
        B.user,
        ...theirRows.map(({ row }) => row.id),
        ...ROW_TYPES.map((type) => theirs[type]),
      ]),
    ].filter((id) => typeof id === "string");
    const held = (await readRows(A.org)).flatMap((stored) =>
      Object.entries(searchable(stored)).flatMap(([column, value]) => {
        const text = JSON.stringify(value);
        return ids
          .filter((id) => text.includes(`"${id}"`))
          .map((id) => `${stored.table}.${column} holds ${id}`);
      })
    );
    expect(held, held.join("\n")).toEqual([]);
  });
});
