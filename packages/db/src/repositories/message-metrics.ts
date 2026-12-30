import type { Column, SQL } from "drizzle-orm";
import {
  and,
  eq,
  gte,
  inArray,
  isNotNull,
  lt,
  lte,
  notInArray,
  sql,
} from "drizzle-orm";
import { BOT_UA_KEYWORDS } from "../email-bot-detection";
import { db } from "../index";
import { awsAccount } from "../schema/app";
import { batchSend, messageSend, messageSendDiagnostic } from "../schema/batch";
import { template } from "../schema/templates";
import { workflow, workflowExecution } from "../schema/workflows";
import type { DbClient } from "./api-keys";

export type MetricsDimension =
  | "period"
  | "domain"
  | "broadcast"
  | "template"
  | "source"
  | "account"
  | "region";

export type MetricsGranularity = "hourly" | "daily" | "weekly" | "monthly";

export type MetricsQuery = {
  organizationId: string;
  startTime: Date;
  endTime: Date;
  timezone?: string; // IANA, default "UTC"
  granularity?: MetricsGranularity; // default "daily"; only used with "period"
  dimensions?: MetricsDimension[]; // default [] -> totals only
  broadcastId?: string[];
  templateId?: string[];
  awsAccountId?: string[];
  domain?: string[];
  maxRows?: number; // default 10_000
};

export type MetricsRow = {
  // Dimension keys, present only when requested.
  period?: string;
  domain?: string | null;
  broadcastId?: string | null;
  templateId?: string | null;
  source?: string;
  awsAccountId?: string;
  region?: string | null;
  // Counts — always present.
  sent: number;
  delivered: number;
  bounced: number;
  bouncedPermanent: number;
  bouncedTransient: number;
  bouncedUndetermined: number;
  complained: number;
  suppressed: number;
  opened: number; // bot-filtered
  openedRaw: number; // unfiltered
  clicked: number;
  failed: number;
};

export class MetricsQueryError extends Error {
  constructor(
    public readonly code: "invalid_timezone" | "row_cap_exceeded",
    message: string
  ) {
    super(message);
    this.name = "MetricsQueryError";
  }
}

const DEFAULT_MAX_ROWS = 10_000;

// Charset gate before the timezone ever reaches sql.raw: anything outside
// this set (quotes, spaces, semicolons) can't be a real IANA zone and can't
// break out of the single-quoted literal it gets interpolated into below.
const TIMEZONE_CHARSET = /^[A-Za-z0-9_+\-/]+$/;

/**
 * Validates an IANA timezone name. Throws MetricsQueryError("invalid_timezone")
 * rather than falling back to UTC — this is a public API, and silently
 * answering in a different zone than the caller asked for is wrong for it.
 *
 * Deliberately does NOT build an allowlist from Intl's list of every known
 * timezone name: verified on Node 22.22 that list has 418 entries and
 * contains neither "UTC" nor "Etc/UTC", nor common aliases browsers send. The
 * Intl.DateTimeFormat probe below accepts all of those and still throws on
 * garbage.
 */
export function assertValidTimezone(timezone: string): string {
  if (!TIMEZONE_CHARSET.test(timezone)) {
    throw new MetricsQueryError(
      "invalid_timezone",
      `Invalid timezone: "${timezone}"`
    );
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    throw new MetricsQueryError(
      "invalid_timezone",
      `Invalid timezone: "${timezone}"`
    );
  }
  return timezone;
}

/**
 * SQL fragment that returns TRUE when the open_user_agent is NOT a bot.
 * Derives from the same BOT_UA_KEYWORDS list as the TypeScript `isBotOpen()`.
 * null, empty, and whitespace-only UAs are considered bots.
 */
const botPattern = BOT_UA_KEYWORDS.join("|");
const isNotBotOpen = sql`(
  ${messageSend.openUserAgent} IS NOT NULL
  AND btrim(${messageSend.openUserAgent}) != ''
  AND ${messageSend.openUserAgent} !~* ${botPattern}
)`;

// Aggregate `count(*) filter (...)` expressions. Copied verbatim from
// apps/web/src/lib/analytics-fallback.ts (the readers this repository is
// replacing) — these are the numbers the dashboard already reports, and they
// must not move.
const AGGREGATE_FIELDS = {
  // 'skipped' rows never get sentAt, so the sentAt-windowed callers already
  // exclude them; the explicit exclusion is defence in depth.
  sent: sql<number>`count(*) filter (where ${messageSend.status} not in ('failed', 'skipped'))::int`,
  delivered: sql<number>`count(*) filter (where ${messageSend.deliveredAt} is not null)::int`,
  bounced: sql<number>`count(*) filter (where ${messageSend.bouncedAt} is not null)::int`,
  bouncedPermanent: sql<number>`count(*) filter (where ${messageSend.bounceType} = 'Permanent')::int`,
  bouncedTransient: sql<number>`count(*) filter (where ${messageSend.bounceType} = 'Transient')::int`,
  bouncedUndetermined: sql<number>`count(*) filter (where ${messageSend.bouncedAt} is not null and (${messageSend.bounceType} is null or ${messageSend.bounceType} not in ('Permanent', 'Transient')))::int`,
  complained: sql<number>`count(*) filter (where ${messageSend.complainedAt} is not null)::int`,
  suppressed: sql<number>`count(*) filter (where ${messageSend.suppressedAt} is not null)::int`,
  opened: sql<number>`count(*) filter (where ${messageSend.openedAt} is not null and ${isNotBotOpen})::int`,
  openedRaw: sql<number>`count(*) filter (where ${messageSend.openedAt} is not null)::int`,
  // Unfiltered, unlike `opened` above. Plan 107 records this as a known
  // asymmetry between opens (bot-filtered) and clicks (not) in the product's
  // open/click-rate definitions and owns whether it changes — do not add a
  // bot filter here without that plan's sign-off.
  clicked: sql<number>`count(*) filter (where ${messageSend.clickedAt} is not null)::int`,
  failed: sql<number>`count(*) filter (where ${messageSend.status} = 'failed')::int`,
};

type DimensionColumn = SQL<unknown> | Column;

/**
 * The period bucket expression for a granularity, in the caller's timezone.
 * Postgres requires every non-aggregated SELECT expression to match its
 * GROUP BY expression structurally, so this is called twice per query (once
 * for the SELECT list, once for GROUP BY) rather than reused — a bound
 * parameter would emit as two non-matching `$n` placeholders, but `tzLiteral`
 * is a raw literal, so the two calls produce identical SQL text.
 */
function periodExpr(
  granularity: MetricsGranularity,
  tzLiteral: SQL
): SQL<string> {
  const localTs = sql`${messageSend.sentAt} AT TIME ZONE 'UTC' AT TIME ZONE ${tzLiteral}`;
  switch (granularity) {
    case "hourly":
      return sql<string>`to_char(${localTs}, 'YYYY-MM-DD"T"HH24:00:00')`;
    case "weekly":
      return sql<string>`to_char(date_trunc('week', ${localTs}), 'YYYY-MM-DD')`;
    case "monthly":
      return sql<string>`to_char(${localTs}, 'YYYY-MM')`;
    default:
      return sql<string>`to_char(${localTs}, 'YYYY-MM-DD')`;
  }
}

/**
 * Sending domain of `from`. Display-form "Name <a@b.com>" (SDK and broadcast
 * sends) reduces to the bracketed address first; a plain split_part would
 * yield "b.com>" and split one domain into two groups. Literal regex text, not
 * a bound parameter, so SELECT and GROUP BY stay identical.
 */
function domainExpr(): SQL<string | null> {
  return sql<
    string | null
  >`lower(btrim(split_part(coalesce(substring(${messageSend.from} from '<([^>]+)>'), ${messageSend.from}), '@', 2)))`;
}

function buildWhereConditions(query: MetricsQuery): SQL[] {
  const conditions: SQL[] = [
    eq(messageSend.organizationId, query.organizationId),
    eq(messageSend.channel, "email"),
    isNotNull(messageSend.sentAt),
    gte(messageSend.sentAt, query.startTime),
    lte(messageSend.sentAt, query.endTime),
  ];

  if (query.broadcastId?.length) {
    conditions.push(inArray(messageSend.batchSendId, query.broadcastId));
  }
  if (query.templateId?.length) {
    conditions.push(inArray(messageSend.emailTemplateId, query.templateId));
  }
  if (query.awsAccountId?.length) {
    conditions.push(inArray(messageSend.awsAccountId, query.awsAccountId));
  }
  if (query.domain?.length) {
    conditions.push(
      inArray(
        domainExpr(),
        query.domain.map((d) => d.toLowerCase())
      )
    );
  }

  return conditions;
}

function buildDimensionSelect(
  dimensions: MetricsDimension[],
  granularity: MetricsGranularity,
  tzLiteral: SQL
): {
  columns: Record<string, DimensionColumn>;
  groupBy: DimensionColumn[];
  needsAccountJoin: boolean;
} {
  const columns: Record<string, DimensionColumn> = {};
  const groupBy: DimensionColumn[] = [];
  let needsAccountJoin = false;

  for (const dim of dimensions) {
    switch (dim) {
      case "period":
        columns.period = periodExpr(granularity, tzLiteral);
        groupBy.push(periodExpr(granularity, tzLiteral));
        break;
      case "domain":
        columns.domain = domainExpr();
        groupBy.push(domainExpr());
        break;
      case "broadcast":
        columns.broadcastId = messageSend.batchSendId;
        groupBy.push(messageSend.batchSendId);
        break;
      case "template":
        columns.templateId = messageSend.emailTemplateId;
        groupBy.push(messageSend.emailTemplateId);
        break;
      case "source":
        columns.source = messageSend.sourceType;
        groupBy.push(messageSend.sourceType);
        break;
      case "account":
        columns.awsAccountId = messageSend.awsAccountId;
        groupBy.push(messageSend.awsAccountId);
        break;
      case "region":
        columns.region = awsAccount.region;
        groupBy.push(awsAccount.region);
        needsAccountJoin = true;
        break;
      default:
        break;
    }
  }

  return { columns, groupBy, needsAccountJoin };
}

/**
 * The bucketed rows only — one aggregate query, no totals. What apps/web's
 * daily-chart adapters need: making them pay for a totals query they'd
 * discard would double their load on the largest table in the database.
 */
export async function queryMessageMetricBuckets(
  query: MetricsQuery,
  dbClient: DbClient = db
): Promise<MetricsRow[]> {
  const timezone = assertValidTimezone(query.timezone ?? "UTC");
  const dimensions = query.dimensions ?? [];

  // Matches Resend's contract: no dimensions requested means totals only,
  // and `data` is empty rather than a single ungrouped bucket.
  if (dimensions.length === 0) {
    return [];
  }

  const granularity = query.granularity ?? "daily";
  const maxRows = query.maxRows ?? DEFAULT_MAX_ROWS;
  const tzLiteral = sql.raw(`'${timezone}'`);

  const conditions = buildWhereConditions(query);
  const { columns, groupBy, needsAccountJoin } = buildDimensionSelect(
    dimensions,
    granularity,
    tzLiteral
  );

  const baseQuery = dbClient
    .select({ ...columns, ...AGGREGATE_FIELDS })
    .from(messageSend)
    .$dynamic();

  // The region dimension is the only one needing a join — add it only when
  // requested so a totals-only or non-region query never pays for it.
  const joined = needsAccountJoin
    ? baseQuery.leftJoin(
        awsAccount,
        eq(messageSend.awsAccountId, awsAccount.id)
      )
    : baseQuery;

  const orderByExprs = dimensions.includes("period")
    ? [periodExpr(granularity, tzLiteral)]
    : [];

  // LIMIT maxRows + 1 so the cap is enforced in SQL (bounding what Postgres
  // materialises) rather than after the fact.
  const rows = await joined
    .where(and(...conditions))
    .groupBy(...groupBy)
    .orderBy(...orderByExprs)
    .limit(maxRows + 1);

  if (rows.length > maxRows) {
    throw new MetricsQueryError(
      "row_cap_exceeded",
      `Metrics query returned more than ${maxRows} rows; narrow the time window, add filters, or use a coarser granularity`
    );
  }

  return rows as unknown as MetricsRow[];
}

async function queryTotals(
  query: MetricsQuery,
  dbClient: DbClient
): Promise<MetricsRow> {
  const conditions = buildWhereConditions(query);

  // A real aggregate query with the same WHERE and no GROUP BY — not a
  // client-side sum of the bucketed rows, which would be wrong for any
  // distinct-count metric added later.
  // biome-ignore lint/plugin: buildWhereConditions above always returns eq(messageSend.organizationId, query.organizationId) as its first entry — the plugin can't trace `organizationId` through the `...conditions` spread.
  const [row] = await dbClient
    .select({ ...AGGREGATE_FIELDS })
    .from(messageSend)
    .where(and(...conditions));

  return row as unknown as MetricsRow;
}

/**
 * Buckets plus a separate totals query. What the API route returns.
 */
export async function getMessageMetrics(
  query: MetricsQuery,
  dbClient: DbClient = db
): Promise<{ totals: MetricsRow; data: MetricsRow[] }> {
  // Validated here too (not only inside queryMessageMetricBuckets) so an
  // invalid timezone rejects before either query runs, not just the bucket
  // one.
  assertValidTimezone(query.timezone ?? "UTC");

  const [data, totals] = await Promise.all([
    queryMessageMetricBuckets(query, dbClient),
    queryTotals(query, dbClient),
  ]);

  return { totals, data };
}

// ─── Cost attribution inputs ────────────────────────────────────────────────
// The repository returns billable volumes only. Pricing lives in apps/api
// (packages/db must not depend on @wraps/core).

export type BillableCell = {
  dimensionKey: string;
  awsAccountId: string | null;
  billingMonth: string; // 'YYYY-MM', UTC
  billable: number;
};

export type AccountMonthVolume = {
  awsAccountId: string;
  billingMonth: string; // 'YYYY-MM', UTC
  billable: number;
};

const DIMENSION_FIELD = {
  period: "period",
  domain: "domain",
  broadcast: "broadcastId",
  template: "templateId",
  source: "source",
  account: "awsAccountId",
  region: "region",
} as const satisfies Record<MetricsDimension, string>;

type DimensionKeyRow = Partial<
  Record<(typeof DIMENSION_FIELD)[MetricsDimension], string | null | undefined>
>;

/**
 * Stable key identifying a row's dimension values. The single implementation
 * shared by the repository (cells) and apps/api (MetricsRow), so both sides
 * join on the identical string. With no dimensions the key is "[]".
 */
export function metricsDimensionKey(
  row: DimensionKeyRow,
  dimensions: MetricsDimension[]
): string {
  return JSON.stringify(
    dimensions.map((dim) => row[DIMENSION_FIELD[dim]] ?? null)
  );
}

/**
 * Billable (non-failed) sends in the query window, split by the requested
 * dimensions x sending account x UTC calendar month.
 */
export async function queryBillableCells(
  query: MetricsQuery,
  dbClient: DbClient = db
): Promise<BillableCell[]> {
  const timezone = assertValidTimezone(query.timezone ?? "UTC");
  const dimensions = query.dimensions ?? [];
  const granularity = query.granularity ?? "daily";
  const maxRows = query.maxRows ?? DEFAULT_MAX_ROWS;
  const tzLiteral = sql.raw(`'${timezone}'`);

  const conditions = [
    ...buildWhereConditions(query),
    // A 'skipped' row has no sentAt and is excluded by the window; the status
    // exclusion is defence in depth.
    notInArray(messageSend.status, ["failed", "skipped"]),
  ];
  const { columns, groupBy, needsAccountJoin } = buildDimensionSelect(
    dimensions,
    granularity,
    tzLiteral
  );

  // AWS bills in UTC, so the month a send is tiered in is fixed to UTC and
  // deliberately ignores the caller's timezone (which only moves `period`).
  // sent_at is `timestamp` without time zone holding UTC wall-clock, so a plain
  // to_char is correct; `AT TIME ZONE 'UTC'` would make it a timestamptz that
  // to_char formats in the session zone.
  const billingMonthExpr = () =>
    sql<string>`to_char(${messageSend.sentAt}, 'YYYY-MM')`;

  const baseQuery = dbClient
    .select({
      ...columns,
      costAccountId: messageSend.awsAccountId,
      billingMonth: billingMonthExpr(),
      billable: sql<number>`count(*)::int`,
    })
    .from(messageSend)
    .$dynamic();

  const joined = needsAccountJoin
    ? baseQuery.leftJoin(
        awsAccount,
        eq(messageSend.awsAccountId, awsAccount.id)
      )
    : baseQuery;

  // biome-ignore lint/plugin: buildWhereConditions above always returns eq(messageSend.organizationId, query.organizationId) as its first entry — the plugin can't trace `organizationId` through the `...conditions` spread.
  const rows = await joined
    .where(and(...conditions))
    .groupBy(...groupBy, messageSend.awsAccountId, billingMonthExpr())
    .limit(maxRows * 20 + 1);

  if (rows.length > maxRows * 20) {
    throw new MetricsQueryError(
      "row_cap_exceeded",
      `Metrics query returned more than ${maxRows * 20} cost cells; narrow the time window, add filters, or use a coarser granularity`
    );
  }

  return rows.map((row) => {
    const { costAccountId, billingMonth, billable, ...dims } = row as Record<
      string,
      unknown
    >;
    return {
      dimensionKey: metricsDimensionKey(dims as DimensionKeyRow, dimensions),
      awsAccountId: (costAccountId as string | null) ?? null,
      billingMonth: billingMonth as string,
      billable: billable as number,
    };
  });
}

/**
 * Each account's billable sends over the WHOLE UTC months touched by
 * [startTime, endTime]. Tiering depends on the account's full month, so the
 * broadcast/template/domain filters and the window itself are ignored here;
 * only the account filter applies.
 */
export async function queryAccountMonthVolumes(
  query: MetricsQuery,
  dbClient: DbClient = db
): Promise<AccountMonthVolume[]> {
  const rangeStart = new Date(
    Date.UTC(query.startTime.getUTCFullYear(), query.startTime.getUTCMonth(), 1)
  );
  const rangeEnd = new Date(
    Date.UTC(query.endTime.getUTCFullYear(), query.endTime.getUTCMonth() + 1, 1)
  );

  const conditions = [
    eq(messageSend.organizationId, query.organizationId),
    eq(messageSend.channel, "email"),
    isNotNull(messageSend.sentAt),
    // 'skipped' rows have no sentAt (so the line above already excludes them);
    // the status exclusion is defence in depth.
    notInArray(messageSend.status, ["failed", "skipped"]),
    gte(messageSend.sentAt, rangeStart),
    lt(messageSend.sentAt, rangeEnd),
    isNotNull(messageSend.awsAccountId),
  ];
  if (query.awsAccountId?.length) {
    conditions.push(inArray(messageSend.awsAccountId, query.awsAccountId));
  }

  // UTC month: see queryBillableCells.
  const billingMonthExpr = () =>
    sql<string>`to_char(${messageSend.sentAt}, 'YYYY-MM')`;

  // biome-ignore lint/plugin: conditions[0] is eq(messageSend.organizationId, query.organizationId) — the plugin can't trace `organizationId` through the `...conditions` spread.
  const rows = await dbClient
    .select({
      awsAccountId: messageSend.awsAccountId,
      billingMonth: billingMonthExpr(),
      billable: sql<number>`count(*)::int`,
    })
    .from(messageSend)
    .where(and(...conditions))
    .groupBy(messageSend.awsAccountId, billingMonthExpr());

  return rows as AccountMonthVolume[];
}

// ─── Bounce drill-down: attribution ─────────────────────────────────────────
// Groups one window's email sends by a single attribution dimension. Appended
// for the analytics drill-down. The counts are the AGGREGATE_FIELDS expressions
// above, so the drill-down cannot drift from the charts.

export type AttributionBy = "broadcast" | "workflow" | "template" | "from";

export type AttributionQuery = {
  organizationId: string;
  startTime: Date;
  endTime: Date;
  timezone: string; // IANA, validated by assertValidTimezone
  by: AttributionBy;
  day?: string; // YYYY-MM-DD, a local date in `timezone`
  maxRows?: number; // default 10_000
};

export type AttributionRow = {
  key: string | null; // null = not attributed to this dimension
  label: string | null; // batch/workflow/template name, or the from address
  sourceTypes: (string | null)[]; // distinct source_type values in the group
  sent: number;
  bounced: number;
  bouncedPermanent: number;
  bouncedTransient: number;
  bouncedUndetermined: number;
  complained: number;
  suppressed: number;
};

function attributionKey(by: AttributionBy): DimensionColumn {
  switch (by) {
    case "broadcast":
      return messageSend.batchSendId;
    case "workflow":
      // Grouped by workflow, not execution: one execution per contact would
      // give one row per contact.
      return workflow.id;
    case "template":
      return messageSend.emailTemplateId;
    default:
      // Display-form "Name <addr>" from SDK sends reduces to the address, as
      // in domainExpr. Literal regex text, not a bound parameter: a `$n` would
      // differ between SELECT and GROUP BY and Postgres rejects the query.
      return sql`lower(coalesce(substring(${messageSend.from} from '<([^>]+)>'), ${messageSend.from}))`;
  }
}

function attributionLabel(by: AttributionBy, key: DimensionColumn): SQL {
  switch (by) {
    case "broadcast":
      return sql`max(${batchSend.name})`;
    case "workflow":
      return sql`max(${workflow.name})`;
    case "template":
      return sql`max(${template.name})`;
    default:
      return sql`${key}`;
  }
}

/**
 * One aggregate row per group for the window, with the group's counts. Every
 * send in the window lands in exactly one group, null included, so the sum of
 * all rows equals the window totals.
 *
 * Org scoping: the WHERE carries organization_id, and every join repeats the
 * org predicate in its ON clause. A joined name is taken only from a row that
 * belongs to the requesting org. A predicate in WHERE would turn each LEFT JOIN
 * into an inner join and drop the null group.
 *
 * All tenants: it reports on all mail the organization's AWS accounts sent.
 */
export async function queryMessageAttributionRows(
  query: AttributionQuery,
  dbClient: DbClient = db
): Promise<AttributionRow[]> {
  const timezone = assertValidTimezone(query.timezone);
  const maxRows = query.maxRows ?? DEFAULT_MAX_ROWS;
  const tzLiteral = sql.raw(`'${timezone}'`);
  const orgId = query.organizationId;

  const conditions = buildWhereConditions({
    organizationId: orgId,
    startTime: query.startTime,
    endTime: query.endTime,
  });
  if (query.day) {
    // Same expression the daily chart buckets by, so a clicked day selects
    // exactly the chart's bucket. The day is a bound parameter, in WHERE only.
    conditions.push(sql`${periodExpr("daily", tzLiteral)} = ${query.day}`);
  }

  const key = attributionKey(query.by);
  const label = attributionLabel(query.by, key);

  // biome-ignore lint/plugin: buildWhereConditions always starts with eq(messageSend.organizationId, query.organizationId).
  const rows = await dbClient
    .select({
      key,
      label,
      sourceTypes: sql<
        (string | null)[]
      >`array_agg(distinct ${messageSend.sourceType}::text)`,
      sent: AGGREGATE_FIELDS.sent,
      bounced: AGGREGATE_FIELDS.bounced,
      bouncedPermanent: AGGREGATE_FIELDS.bouncedPermanent,
      bouncedTransient: AGGREGATE_FIELDS.bouncedTransient,
      bouncedUndetermined: AGGREGATE_FIELDS.bouncedUndetermined,
      complained: AGGREGATE_FIELDS.complained,
      suppressed: AGGREGATE_FIELDS.suppressed,
    })
    .from(messageSend)
    .leftJoin(
      workflowExecution,
      and(
        eq(messageSend.workflowExecutionId, workflowExecution.id),
        eq(workflowExecution.organizationId, orgId)
      )
    )
    .leftJoin(
      workflow,
      and(
        eq(workflowExecution.workflowId, workflow.id),
        eq(workflow.organizationId, orgId)
      )
    )
    .leftJoin(
      batchSend,
      and(
        eq(messageSend.batchSendId, batchSend.id),
        eq(batchSend.organizationId, orgId)
      )
    )
    .leftJoin(
      template,
      and(
        eq(messageSend.emailTemplateId, template.id),
        eq(template.organizationId, orgId)
      )
    )
    .where(and(...conditions))
    .groupBy(key)
    // LIMIT maxRows + 1 so the cap is enforced in SQL, as the bucket query does.
    .limit(maxRows + 1);

  if (rows.length > maxRows) {
    throw new MetricsQueryError(
      "row_cap_exceeded",
      `Attribution query returned more than ${maxRows} groups; narrow the time window`
    );
  }

  return rows as unknown as AttributionRow[];
}

// ─── Bounce and complaint reasons (drill-down "Reasons" tab) ────────────────
// Appended for the drill-down reasons view. Every read starts from
// buildWhereConditions, so its org and window predicates are the bounce and
// complaint charts' own. message_send_diagnostic is LEFT JOINed on its primary
// key (message_send_id, event_type), so the join cannot fan out, and a bounce
// with no diagnostic row (pre-M1, or a best-effort write that failed) stays in
// the result with has_detail = false.

const REASON_GROUP_LIMIT = 500;
// Bounce sub-types where SES refused the send itself (no delivery attempt).
// A copy of SUPPRESSION_BOUNCE_SUBTYPES in packages/core/src/bounce-classification.ts,
// which this package cannot import. Change both together.
const SUPPRESSION_SUBTYPES = [
  "Suppressed",
  "OnAccountSuppressionList",
  "OnTenantSuppressionList",
  "EmailValidationSuppressed",
];
/** `bounce_sub_type` is not a suppression. COALESCE so a NULL subtype (a real bounce) is kept. */
const notSuppressionSubtype = () =>
  sql`COALESCE(${messageSend.bounceSubType}, '') NOT IN (${sql.join(
    SUPPRESSION_SUBTYPES.map((subType) => sql`${subType}`),
    sql`, `
  )})`;

export type ReasonsMetric = "bounce" | "complaint";

export type ReasonsQuery = {
  organizationId: string;
  startTime: Date;
  endTime: Date;
  timezone: string; // IANA, validated by assertValidTimezone
  day?: string | null; // YYYY-MM-DD, a local date in `timezone`; null = rolling
};

export type BounceReasonRow = {
  receiverDomain: string;
  reasonKey: string | null;
  hasDetail: boolean;
  bounceType: string | null;
  bounceSubType: string | null;
  sampleStatus: string | null;
  sampleCode: string | null;
  count: number;
  distinctRecipients: number; // a count; no address is selected
  firstSeen: Date | null;
  lastSeen: Date | null;
};

export type ComplaintReasonRow = {
  receiverDomain: string;
  feedbackType: string | null;
  hasDetail: boolean;
  count: number;
  distinctRecipients: number;
  firstSeen: Date | null;
  lastSeen: Date | null;
};

// Existing columns only. Used when the diagnostic table is not migrated yet.
export type LegacyReasonRow = {
  receiverDomain: string;
  bounceType: string | null; // always null for complaints
  bounceSubType: string | null; // always null for complaints
  count: number;
  distinctRecipients: number;
  firstSeen: Date | null;
  lastSeen: Date | null;
};

export type ReasonTotals = {
  totalCount: number;
  withoutDetail: number; // rows in the window with no diagnostic row
};

/**
 * Receiver domain as written, lower-cased, with no collapsing of subdomains.
 * The text is fixed: no bound parameter, so SELECT and GROUP BY match.
 */
function receiverDomainExpr(): SQL<string> {
  return sql<string>`lower(btrim(split_part(${messageSend.recipient}, '@', 2)))`;
}

/** True when a diagnostic row exists for the bounce or complaint. */
function hasDetailExpr(): SQL<boolean> {
  return sql<boolean>`(${messageSendDiagnostic.messageSendId} IS NOT NULL)`;
}

function diagnosticJoinOn(metric: ReasonsMetric) {
  return and(
    eq(messageSendDiagnostic.messageSendId, messageSend.id),
    eq(messageSendDiagnostic.eventType, metric),
    eq(messageSendDiagnostic.organizationId, messageSend.organizationId)
  );
}

/** Org and window predicates, plus the day filter in day mode. */
function reasonWindowConditions(query: ReasonsQuery): SQL[] {
  const timezone = assertValidTimezone(query.timezone);
  const conditions = buildWhereConditions({
    organizationId: query.organizationId,
    startTime: query.startTime,
    endTime: query.endTime,
  });
  if (query.day) {
    // The same bucket the daily chart uses, so a clicked day selects its bucket.
    const tzLiteral = sql.raw(`'${timezone}'`);
    conditions.push(sql`${periodExpr("daily", tzLiteral)} = ${query.day}`);
  }
  return conditions;
}

/** Window plus the metric's own predicate. Bounces exclude suppression subtypes. */
function reasonConditions(query: ReasonsQuery, metric: ReasonsMetric): SQL[] {
  const conditions = reasonWindowConditions(query);
  if (metric === "bounce") {
    conditions.push(isNotNull(messageSend.bouncedAt));
    conditions.push(notSuppressionSubtype());
  } else {
    conditions.push(isNotNull(messageSend.complainedAt));
  }
  return conditions;
}

/**
 * Bounce groups for the window, grouped by receiver domain, stored reason and
 * subtype. Ordered by count, capped at 500 groups. The sample status and code
 * come from the same row: both arrays are ordered by message_send.id, so
 * element 1 of each is one row.
 */
export async function queryBounceReasonRows(
  query: ReasonsQuery,
  dbClient: DbClient = db
): Promise<BounceReasonRow[]> {
  const domain = receiverDomainExpr();
  // biome-ignore lint/plugin: reasonConditions starts from buildWhereConditions, whose first entry is eq(messageSend.organizationId, query.organizationId).
  const rows = await dbClient
    .select({
      receiverDomain: domain,
      reasonKey: messageSendDiagnostic.reasonKey,
      hasDetail: hasDetailExpr(),
      bounceType: messageSend.bounceType,
      bounceSubType: messageSend.bounceSubType,
      sampleStatus: sql<
        string | null
      >`(array_agg(${messageSendDiagnostic.enhancedStatus} ORDER BY ${messageSend.id}))[1]`,
      sampleCode: sql<
        string | null
      >`(array_agg(${messageSendDiagnostic.diagnosticCode} ORDER BY ${messageSend.id}))[1]`,
      count: sql<number>`count(*)::int`,
      distinctRecipients: sql<number>`count(DISTINCT ${messageSend.recipient})::int`,
      firstSeen: sql<Date | null>`min(${messageSend.bouncedAt})`.mapWith(
        messageSend.bouncedAt
      ),
      lastSeen: sql<Date | null>`max(${messageSend.bouncedAt})`.mapWith(
        messageSend.bouncedAt
      ),
    })
    .from(messageSend)
    .leftJoin(messageSendDiagnostic, diagnosticJoinOn("bounce"))
    .where(and(...reasonConditions(query, "bounce")))
    .groupBy(
      domain,
      messageSendDiagnostic.reasonKey,
      hasDetailExpr(),
      messageSend.bounceType,
      messageSend.bounceSubType
    )
    .orderBy(
      sql`count(*) DESC`,
      domain,
      messageSendDiagnostic.reasonKey,
      messageSend.bounceType,
      messageSend.bounceSubType
    )
    .limit(REASON_GROUP_LIMIT);

  return rows as unknown as BounceReasonRow[];
}

/** Complaint groups, grouped by receiver domain and feedback type. */
export async function queryComplaintReasonRows(
  query: ReasonsQuery,
  dbClient: DbClient = db
): Promise<ComplaintReasonRow[]> {
  const domain = receiverDomainExpr();
  // biome-ignore lint/plugin: reasonConditions starts from buildWhereConditions, whose first entry is eq(messageSend.organizationId, query.organizationId).
  const rows = await dbClient
    .select({
      receiverDomain: domain,
      feedbackType: messageSendDiagnostic.feedbackType,
      hasDetail: hasDetailExpr(),
      count: sql<number>`count(*)::int`,
      distinctRecipients: sql<number>`count(DISTINCT ${messageSend.recipient})::int`,
      firstSeen: sql<Date | null>`min(${messageSend.complainedAt})`.mapWith(
        messageSend.complainedAt
      ),
      lastSeen: sql<Date | null>`max(${messageSend.complainedAt})`.mapWith(
        messageSend.complainedAt
      ),
    })
    .from(messageSend)
    .leftJoin(messageSendDiagnostic, diagnosticJoinOn("complaint"))
    .where(and(...reasonConditions(query, "complaint")))
    .groupBy(domain, messageSendDiagnostic.feedbackType, hasDetailExpr())
    .orderBy(sql`count(*) DESC`, domain, messageSendDiagnostic.feedbackType)
    .limit(REASON_GROUP_LIMIT);

  return rows as unknown as ComplaintReasonRow[];
}

/**
 * Totals for the metric in the window, with the same predicates as the groups
 * but no GROUP BY, so the total is not capped at 500 groups. The LEFT JOIN is on
 * the primary key, so it does not change the count.
 */
export async function queryReasonTotals(
  query: ReasonsQuery,
  metric: ReasonsMetric,
  dbClient: DbClient = db
): Promise<ReasonTotals> {
  // biome-ignore lint/plugin: reasonConditions starts from buildWhereConditions, whose first entry is eq(messageSend.organizationId, query.organizationId).
  const [row] = await dbClient
    .select({
      totalCount: sql<number>`count(*)::int`,
      withoutDetail: sql<number>`count(*) filter (where ${messageSendDiagnostic.messageSendId} is null)::int`,
    })
    .from(messageSend)
    .leftJoin(messageSendDiagnostic, diagnosticJoinOn(metric))
    .where(and(...reasonConditions(query, metric)));

  return {
    totalCount: row?.totalCount ?? 0,
    withoutDetail: row?.withoutDetail ?? 0,
  };
}

/**
 * The earliest event this org has with a stored diagnostic, across the whole
 * org and not only the window. Suppression subtypes are excluded for bounces,
 * so a suppression row cannot set the date the reasons view says it is
 * recorded from.
 */
export async function queryReasonsFallbackSince(
  organizationId: string,
  metric: ReasonsMetric,
  dbClient: DbClient = db
): Promise<Date | null> {
  const eventAt =
    metric === "bounce" ? messageSend.bouncedAt : messageSend.complainedAt;
  const conditions: SQL[] = [
    eq(messageSend.organizationId, organizationId),
    isNotNull(eventAt),
  ];
  if (metric === "bounce") {
    conditions.push(notSuppressionSubtype());
  }

  // biome-ignore lint/plugin: the first entry in `conditions` is always eq(messageSend.organizationId, organizationId).
  const [row] = await dbClient
    .select({
      since: sql<Date | null>`min(${eventAt})`.mapWith(eventAt),
    })
    .from(messageSend)
    .innerJoin(messageSendDiagnostic, diagnosticJoinOn(metric))
    .where(and(...conditions));

  return row?.since ?? null;
}

/**
 * Bounces in the window that the bounce chart counts and the reasons view
 * excludes: SDK-path suppression rows (spec section 12, Q3). Bounce metric only.
 */
export async function queryReasonsSuppressionCount(
  query: ReasonsQuery,
  dbClient: DbClient = db
): Promise<number> {
  const conditions = [
    ...reasonWindowConditions(query),
    isNotNull(messageSend.bouncedAt),
    inArray(messageSend.bounceSubType, SUPPRESSION_SUBTYPES),
  ];

  // biome-ignore lint/plugin: reasonWindowConditions always starts with eq(messageSend.organizationId, query.organizationId) — the plugin can't trace it through the `...conditions` spread.
  const [row] = await dbClient
    .select({ count: sql<number>`count(*)::int` })
    .from(messageSend)
    .where(and(...conditions));

  return row?.count ?? 0;
}

/**
 * Legacy reasons: existing columns only, so it still runs when the diagnostic
 * table or its columns are missing. Bounces group by subtype; complaints by
 * domain alone.
 */
export async function queryLegacyReasonRows(
  query: ReasonsQuery,
  metric: ReasonsMetric,
  dbClient: DbClient = db
): Promise<LegacyReasonRow[]> {
  const domain = receiverDomainExpr();
  const conditions = reasonConditions(query, metric);

  if (metric === "bounce") {
    // biome-ignore lint/plugin: reasonConditions always starts with eq(messageSend.organizationId, query.organizationId) — the plugin can't trace it through the `...conditions` spread.
    const rows = await dbClient
      .select({
        receiverDomain: domain,
        bounceType: messageSend.bounceType,
        bounceSubType: messageSend.bounceSubType,
        count: sql<number>`count(*)::int`,
        distinctRecipients: sql<number>`count(DISTINCT ${messageSend.recipient})::int`,
        firstSeen: sql<Date | null>`min(${messageSend.bouncedAt})`.mapWith(
          messageSend.bouncedAt
        ),
        lastSeen: sql<Date | null>`max(${messageSend.bouncedAt})`.mapWith(
          messageSend.bouncedAt
        ),
      })
      .from(messageSend)
      .where(and(...conditions))
      .groupBy(domain, messageSend.bounceType, messageSend.bounceSubType)
      .orderBy(
        sql`count(*) DESC`,
        domain,
        messageSend.bounceType,
        messageSend.bounceSubType
      )
      .limit(REASON_GROUP_LIMIT);
    return rows as unknown as LegacyReasonRow[];
  }

  // biome-ignore lint/plugin: reasonConditions always starts with eq(messageSend.organizationId, query.organizationId) — the plugin can't trace it through the `...conditions` spread.
  const rows = await dbClient
    .select({
      receiverDomain: domain,
      bounceType: sql<string | null>`null`,
      bounceSubType: sql<string | null>`null`,
      count: sql<number>`count(*)::int`,
      distinctRecipients: sql<number>`count(DISTINCT ${messageSend.recipient})::int`,
      firstSeen: sql<Date | null>`min(${messageSend.complainedAt})`.mapWith(
        messageSend.complainedAt
      ),
      lastSeen: sql<Date | null>`max(${messageSend.complainedAt})`.mapWith(
        messageSend.complainedAt
      ),
    })
    .from(messageSend)
    .where(and(...conditions))
    .groupBy(domain)
    .orderBy(sql`count(*) DESC`, domain)
    .limit(REASON_GROUP_LIMIT);
  return rows as unknown as LegacyReasonRow[];
}

/** Legacy total: the same predicates, existing columns only. */
export async function queryLegacyReasonTotals(
  query: ReasonsQuery,
  metric: ReasonsMetric,
  dbClient: DbClient = db
): Promise<number> {
  const conditions = reasonConditions(query, metric);

  // biome-ignore lint/plugin: reasonConditions always starts with eq(messageSend.organizationId, query.organizationId) — the plugin can't trace it through the `...conditions` spread.
  const [row] = await dbClient
    .select({ count: sql<number>`count(*)::int` })
    .from(messageSend)
    .where(and(...conditions));

  return row?.count ?? 0;
}
