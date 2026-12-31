/**
 * Two organizations with a row of every type, for the tests that call every
 * route or action as organization A with organization B's ids. A caller seeds
 * them with `twoOrganizations(prefix)`, then checks that B's rows didn't
 * change, that no answer shows them, and that A's rows hold none of B's ids.
 *
 * Boundary mocks are the caller's: this file only touches the real database.
 */

import { createHash } from "node:crypto";
import path from "node:path";
import * as schema from "@wraps/db";
import { type Doc, type DocNode, parse } from "@wraps/template-engine";
import { applyTemplateOps, loadTemplateModuleSet } from "@wraps/template-store";
import { eq, getTableColumns, sql } from "drizzle-orm";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import {
  type BaseOrgIds,
  baseOrgIds,
  cleanupBaseOrg,
  seedBaseOrg,
} from "../../(ee)/__tests__/fixtures/real-db";

const { db } = schema;

// ── The rows of one organization ───────────────────────────────────────────

export const ROW_TYPES = [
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
  "tenant",
] as const;
export type RowType = (typeof ROW_TYPES)[number];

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
  /** The text node of each of its templates, and their hash from the store. */
  templateText: string;
  bundleHash: string;
  /** When its rows were created. B's are the newest, so first in any list. */
  createdAt: Date;
};

/** The ids a request can name: one set of rows, and what its owner shares. */
export type Ids = Record<RowType, string> & {
  set: string;
  user: string;
  accountNumber: string;
  /** Node ids and the bundle hash of the set's template source. */
  textNode: string;
  blockNode: string;
  bundleHash: string;
};

export const emailOf = (id: string) => `${id}@example.com`;
export const contactEmailOf = (ids: Ids) => emailOf(`${ids.set}-contact`);
export const externalIdOf = (ids: Ids) => `${ids.set}-external`;
/** A version 4 UUID, always the same one for `id`. */
export const uuidOf = (id: string) =>
  createHash("sha256")
    .update(id)
    .digest("hex")
    .replace(/^(.{8})(.{4})(.{3})(.{3})(.{12}).*$/, "$1-$2-4$3-8$4-$5");
export const slugOf = (id: string) => `${id}-slug`;
export const libraryPathOf = (id: string) => `templates/_components/${id}.tsx`;
export const sesIdOf = (message: string) => `${message}-ses`;
export const turnOf = (draft: string) => `${draft}-turn`;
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

export type Insert = readonly [PgTable, Record<string, unknown>];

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
            source: templateSource(owner.templateText),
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
    case "tenant":
      return [
        [
          schema.tenant,
          {
            ...own,
            name: slugOf(id),
            displayName: text(),
            defaultFrom: emailOf(id),
            defaultFromName: text(),
            defaultAwsAccountId: owner.accountId,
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

export const HAS_EMAIL = {
  logic: "AND",
  groups: [{ filters: [{ field: "email", operator: "exists", value: "" }] }],
};
export const inTopic = (topicId: string) => ({
  logic: "AND",
  groups: [
    { filters: [{ field: "topics", operator: "hasTopic", value: topicId }] },
  ],
});

export const OWN_TEXT = "own-text";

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
  owner.bundleHash = loaded.bundleHash;
  const { textNode } = nodesOf(templateSource(owner.templateText));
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
  path.resolve(import.meta.dirname, "../../../../../baseline/org-tables.ts")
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

/** One case for each row of a table that is keyed by route. */
export const casesOf = <T extends { id?: string }>(
  rows: Record<string, T | T[]>
) =>
  Object.entries(rows).flatMap(([key, value]) =>
    [value].flat().map((row) => ({
      name: row.id ? `${key} (${row.id})` : key,
      key,
      row: row as T,
    }))
  );

/**
 * A value in an audit row of A's that may be an id of B's: the row records
 * what the request named, and nothing looks the id up.
 */
export type Recorded = { action: string; path: [string, ...string[]] };

/** An audit-log export records the filter it was called with. */
export const EXPORT_FILTER: Recorded = {
  action: "audit_log.exported",
  path: ["filter", "actorId"],
};

function without(value: unknown, [key, ...rest]: string[]): unknown {
  if (value === null || typeof value !== "object" || key === undefined) {
    return value;
  }
  const { [key]: inner, ...others } = value as Record<string, unknown>;
  return rest.length === 0
    ? others
    : { ...others, [key]: without(inner, rest) };
}

/** A row of A's without the values in `recorded`. */
function searchable(
  { table, row }: StoredRow,
  recorded: readonly Recorded[]
): Record<string, unknown> {
  if (table !== "auditLog") return row;
  return recorded
    .filter(({ action }) => action === row.action)
    .reduce(
      (rest, { path: keys }) => ({
        ...rest,
        metadata: without(rest.metadata, keys),
      }),
      row
    );
}

/** One request's rows: `needs` for each run, and B's row it names. */
type Case = {
  row: { needs: readonly RowType[]; names?: RowType };
  set: string;
};

const NO_NEEDS = new Set<RowType>();

type Options = {
  /** The ids of the organizations and what `seedBaseOrg` makes for them. */
  base?: BaseOrgIds;
  /** Row types whose ids are UUIDs. A contact's always is. */
  uuidTypes?: readonly RowType[];
};

type SeedOptions = {
  runs?: readonly string[];
  more?: () => Insert[];
  then?: () => Promise<void>;
};

export function twoOrganizations(
  prefix: string,
  { base = baseOrgIds(prefix), uuidTypes = [] }: Options = {}
) {
  // Contact routes read an id that isn't a UUID as an external id.
  const uuids: ReadonlySet<RowType> = new Set(["contact", ...uuidTypes]);
  const needlePrefix = `${prefix}-needle-`;
  let needles = 0;
  const needle = () => {
    needles += 1;
    return `${needlePrefix}${needles}`;
  };

  const A: Owner = {
    org: base.org,
    user: base.user,
    accountId: base.awsAccount,
    accountNumber: "",
    text: () => OWN_TEXT,
    templateText: OWN_TEXT,
    bundleHash: "",
    createdAt: new Date(Date.now() - 3_600_000),
  };
  const B: Owner = {
    org: base.otherOrg,
    user: uuidOf(`${prefix}-b-user`),
    accountId: base.otherAwsAccount,
    accountNumber: "",
    text: needle,
    templateText: needle(),
    bundleHash: "",
    createdAt: new Date(),
  };

  function idsOf(set: string, owner: Owner, needs: ReadonlySet<RowType>): Ids {
    const ids = Object.fromEntries(
      ROW_TYPES.map((type) => {
        const id = `${prefix}-${set}-${type}`;
        return [type, uuids.has(type) ? uuidOf(id) : id];
      })
    ) as Record<RowType, string>;
    return {
      ...ids,
      account: needs.has("account") ? ids.account : owner.accountId,
      set: `${prefix}-${set}`,
      user: owner.user,
      accountNumber: owner.accountNumber,
      ...nodesOf(templateSource(owner.templateText)),
      bundleHash: owner.bundleHash,
    };
  }

  const all = new Set(ROW_TYPES);
  all.delete("account");
  /** B's own row for a request that names one. */
  const namedIds = (set: string) => idsOf(`b${set}`, B, NO_NEEDS);

  const orgs = {
    A,
    B,
    base,
    needle,
    /** B's rows as the last read left them. */
    theirRows: [] as StoredRow[],
    /** A's rows before the first request. */
    ourRows: [] as StoredRow[],
    /** The ids, names and hashes in B's rows. */
    theirValues: [] as string[],

    /** The ids of A's rows for one run of a request. */
    ownIds: (set: string, needs: readonly RowType[]) =>
      idsOf(set, A, withParents(needs)),

    /** The ids of B's rows, with the row of its own a request names. */
    theirIds(set: string, names?: RowType): Ids {
      const theirs = idsOf("b", B, all);
      if (!names) return theirs;
      const named = namedIds(set);
      return { ...theirs, [names]: named[names], set: named.set };
    },

    /**
     * Seeds B's rows once, and A's once for each of `runs` of each case: the
     * control may use its rows up, and the request after it needs its own.
     * `more` gives rows of the caller's own, and `then` runs last, before the
     * rows of both are read.
     */
    async seed(
      cases: readonly Case[],
      { runs = ["c", "r"], more, then }: SeedOptions = {}
    ) {
      const fixture = await seedBaseOrg(prefix, base);
      A.accountNumber = fixture.accountNumber;
      B.accountNumber = fixture.otherAccountNumber;
      const now = new Date();
      await db
        .update(schema.subscription)
        .set({ plan: "business" })
        .where(eq(schema.subscription.id, base.subscription));
      await db.insert(schema.user).values({
        id: B.user,
        email: emailOf(B.user),
        name: needle(),
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      });
      // Both accounts have an SES plan and an inbound bucket, so validation and
      // inbound requests get as far as AWS.
      for (const owner of [A, B]) {
        await db
          .update(schema.awsAccount)
          .set({
            name: owner.text(),
            features: {
              email: { inboundBucketName: "wraps-inbound" },
            } as never,
            healthDetail: {
              sesPricingPlan: { current: "PRO", next: null },
              reasons: [owner.text()],
            } as never,
          })
          .where(eq(schema.awsAccount.id, owner.accountId));
      }

      const copied = idsOf("copied", A, NO_NEEDS);
      const theirs = idsOf("b", B, all);
      const mine = cases.flatMap(({ row, set }) => {
        const needs = withParents(row.needs);
        return runs.map((run) => ({
          needs,
          ids: idsOf(`${set}${run}`, A, needs),
        }));
      });
      await insertAll([
        ...[...all].flatMap((type) => rowsOf(type, theirs, B)),
        ...cases.flatMap(({ row, set }) =>
          row.names ? rowsOf(row.names, namedIds(set), B) : []
        ),
        ...rowsOf("template", copied, A),
        ...ROW_TYPES.flatMap((type) =>
          mine
            .filter(({ needs }) => needs.has(type))
            .flatMap(({ ids }) => rowsOf(type, ids, A))
        ),
        ...(more?.() ?? []),
      ]);
      await openDraft(B, theirs.template, turnOf(theirs.draft));
      await openDraft(A, copied.template, turnOf(copied.draft));
      await copyDraft(
        copied.template,
        mine.filter(({ needs }) => needs.has("draft")).map(({ ids }) => ids)
      );
      await then?.();

      orgs.theirRows = await readRows(B.org);
      orgs.ourRows = await readRows(A.org);
      const ours = new Set(stringsIn(orgs.ourRows));
      orgs.theirValues = [
        ...new Set(
          stringsIn(orgs.theirRows).filter(
            (value) =>
              !ours.has(value) &&
              (value.includes(prefix) || /^[0-9a-f-]{36,64}$/.test(value))
          )
        ),
      ];
    },

    async cleanup() {
      await cleanupBaseOrg(prefix, base);
      await db.delete(schema.user).where(eq(schema.user.id, B.user));
    },

    /** Reads B's rows again: as they were, and as they are. */
    async rereadTheirs() {
      const before = byId(orgs.theirRows);
      orgs.theirRows = await readRows(B.org);
      return { before, after: byId(orgs.theirRows) };
    },

    /** What `answer` holds of B's, once the values in `request` are out. */
    shownOf(answer: unknown, request: unknown): string[] {
      const sent = stringsIn(request)
        .filter((value) =>
          orgs.theirValues.some((theirs) => value.includes(theirs))
        )
        .sort((a, b) => b.length - a.length);
      // Whole values only: a slug that was sent doesn't cover the id inside it.
      const text = sent.reduce(
        (rest, value) =>
          rest.replaceAll(JSON.stringify(value).slice(1, -1), ""),
        JSON.stringify(answer) ?? ""
      );
      return [
        ...(text.match(new RegExp(`${needlePrefix}\\d+`, "g")) ?? []),
        ...orgs.theirValues.filter((value) => text.includes(value)),
      ];
    },

    /** Each of B's ids that a row of A's holds, outside `recorded`. */
    async heldIds(recorded: readonly Recorded[]): Promise<string[]> {
      const theirs = idsOf("b", B, all);
      const ids = [
        ...new Set([
          B.org,
          B.user,
          ...orgs.theirRows.map(({ row }) => row.id),
          ...ROW_TYPES.map((type) => theirs[type]),
        ]),
      ].filter((id) => typeof id === "string");
      return (await readRows(A.org)).flatMap((stored) =>
        Object.entries(searchable(stored, recorded)).flatMap(
          ([column, value]) => {
            const text = JSON.stringify(value);
            return ids
              .filter((id) => text.includes(`"${id}"`))
              .map((id) => `${stored.table}.${column} holds ${id}`);
          }
        )
      );
    },
  };
  return orgs;
}
