import {
  and,
  count,
  desc,
  eq,
  gt,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { db, escapeIlike } from "../index";
import { localTime } from "../local-time";
import { contact } from "../schema/contacts";
import { contactEvent } from "../schema/events";
import { workflow, workflowExecution } from "../schema/workflows";
import { contactInScope, inScope, type TenantScope } from "../tenant-scope";

type DrizzleTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type DbClient = typeof db | DrizzleTransaction;

export type ContactEventRecord = typeof contactEvent.$inferSelect;
export type WorkflowExecutionRecord = typeof workflowExecution.$inferSelect;

export type EventFilters = {
  eventName?: string;
  search?: string;
  contactEmail?: string;
  dateFrom?: Date;
  dateTo?: Date;
};

const EVENT_CONTACT_FIELDS = {
  id: contactEvent.id,
  eventName: contactEvent.eventName,
  eventData: contactEvent.eventData,
  createdAt: contactEvent.createdAt,
  contactId: contactEvent.contactId,
  contactEmail: contact.email,
  contactFirstName: contact.firstName,
  contactLastName: contact.lastName,
};

function buildEventConditions(scope: TenantScope, filters: EventFilters) {
  const { search, eventName, contactEmail, dateFrom, dateTo } = filters;
  const conditions: ReturnType<typeof eq>[] = [
    eq(contactEvent.organizationId, scope.organizationId),
  ];

  if (eventName) {
    conditions.push(eq(contactEvent.eventName, eventName));
  }
  if (dateFrom) {
    conditions.push(gte(contactEvent.createdAt, dateFrom) as never);
  }
  if (dateTo) {
    conditions.push(lte(contactEvent.createdAt, dateTo) as never);
  }
  if (search) {
    const pattern = `%${escapeIlike(search)}%`;
    conditions.push(
      sql`(
        "contact_event"."event_name" ILIKE ${pattern}
        OR "contact_event"."event_data"::text ILIKE ${pattern}
        OR "contact"."email" ILIKE ${pattern}
        OR COALESCE("contact"."first_name", '') ILIKE ${pattern}
        OR COALESCE("contact"."last_name", '') ILIKE ${pattern}
      )` as never
    );
  }
  if (contactEmail) {
    conditions.push(
      ilike(contact.email, `%${escapeIlike(contactEmail)}%`) as never
    );
  }

  return conditions;
}

// ─── Web Dashboard Queries ────────────────────────────────────────────────────

export async function listContactEvents(
  scope: TenantScope,
  filters: EventFilters,
  pagination: { page: number; pageSize: number },
  dbClient: DbClient = db
) {
  const { page, pageSize } = pagination;
  const offset = (page - 1) * pageSize;
  const conditions = buildEventConditions(scope, filters);
  const joinOn = and(
    eq(contactEvent.contactId, contact.id),
    inScope(contact, scope)
  );

  // biome-ignore lint/plugin: buildEventConditions always starts with eq(contactEvent.organizationId, scope.organizationId).
  const [totalResult] = await dbClient
    .select({ count: count() })
    .from(contactEvent)
    .innerJoin(contact, joinOn)
    .where(and(...conditions));

  const total = totalResult?.count ?? 0;

  // biome-ignore lint/plugin: buildEventConditions always starts with eq(contactEvent.organizationId, scope.organizationId).
  const events = await dbClient
    .select(EVENT_CONTACT_FIELDS)
    .from(contactEvent)
    .innerJoin(contact, joinOn)
    .where(and(...conditions))
    .orderBy(desc(contactEvent.createdAt))
    .limit(pageSize)
    .offset(offset);

  return { events, total };
}

export async function getContactEvent(
  eventId: string,
  scope: TenantScope,
  dbClient: DbClient = db
) {
  const [event] = await dbClient
    .select(EVENT_CONTACT_FIELDS)
    .from(contactEvent)
    .innerJoin(
      contact,
      and(eq(contactEvent.contactId, contact.id), inScope(contact, scope))
    )
    .where(
      and(
        eq(contactEvent.id, eventId),
        eq(contactEvent.organizationId, scope.organizationId)
      )
    )
    .limit(1);

  return event ?? null;
}

export async function listDistinctEventNames(
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<string[]> {
  const results = await dbClient
    .selectDistinct({ eventName: contactEvent.eventName })
    .from(contactEvent)
    .where(
      and(
        eq(contactEvent.organizationId, scope.organizationId),
        contactInScope(contactEvent.contactId, scope)
      )
    )
    .orderBy(contactEvent.eventName);

  return results.map((r) => r.eventName);
}

export async function exportContactEvents(
  scope: TenantScope,
  filters: EventFilters,
  limit: number,
  dbClient: DbClient = db
) {
  const conditions = buildEventConditions(scope, filters);

  // biome-ignore lint/plugin: buildEventConditions always starts with eq(contactEvent.organizationId, scope.organizationId).
  return dbClient
    .select(EVENT_CONTACT_FIELDS)
    .from(contactEvent)
    .innerJoin(
      contact,
      and(eq(contactEvent.contactId, contact.id), inScope(contact, scope))
    )
    .where(and(...conditions))
    .orderBy(desc(contactEvent.createdAt))
    .limit(limit);
}

/**
 * The newest events of the scope's contacts, at most `limit`, without a count.
 *
 * Postgres reads the organization's events from the newest, looks each contact
 * up by its id and stops after `limit`. The whole scope condition is in a
 * `case`, so it can only check a contact it has already found: as a plain
 * condition, or in the join, Postgres could start from all contacts of the
 * scope and sort all their events.
 */
export async function listRecentContactEvents(
  scope: TenantScope,
  limit: number,
  dbClient: DbClient = db
) {
  return dbClient
    .select({
      id: contactEvent.id,
      eventName: contactEvent.eventName,
      createdAt: contactEvent.createdAt,
      contact: { email: contact.email, firstName: contact.firstName },
    })
    .from(contactEvent)
    .innerJoin(contact, eq(contactEvent.contactId, contact.id))
    .where(
      and(
        eq(contactEvent.organizationId, scope.organizationId),
        sql`case when ${inScope(contact, scope)} then true else false end`
      )
    )
    .orderBy(desc(contactEvent.createdAt))
    .limit(limit);
}

/**
 * The contact's events that have not expired at `now`, newest first. Nothing
 * for a contact outside the scope.
 */
export async function listContactTimelineEvents(
  contactId: string,
  scope: TenantScope,
  limit: number,
  now: Date,
  dbClient: DbClient = db
) {
  return dbClient
    .select({
      id: contactEvent.id,
      eventName: contactEvent.eventName,
      eventData: contactEvent.eventData,
      createdAt: contactEvent.createdAt,
    })
    .from(contactEvent)
    .where(
      and(
        eq(contactEvent.contactId, contactId),
        eq(contactEvent.organizationId, scope.organizationId),
        contactInScope(contactId, scope),
        or(isNull(contactEvent.expiresAt), gt(contactEvent.expiresAt, now))
      )
    )
    .orderBy(desc(contactEvent.createdAt))
    .limit(limit);
}

/** How many of the contact's events have expired at `now`. */
export async function countExpiredContactEvents(
  contactId: string,
  scope: TenantScope,
  now: Date,
  dbClient: DbClient = db
): Promise<number> {
  const [result] = await dbClient
    .select({ count: count() })
    .from(contactEvent)
    .where(
      and(
        eq(contactEvent.contactId, contactId),
        eq(contactEvent.organizationId, scope.organizationId),
        contactInScope(contactId, scope),
        sql`${contactEvent.expiresAt} IS NOT NULL`,
        sql`${contactEvent.expiresAt} <= ${now}`
      )
    );

  return result?.count ?? 0;
}

// ─── Retention ────────────────────────────────────────────────────────────────

/** An event without an expiry is from before events had one, and is kept. */
const expiredBefore = (now: Date) =>
  and(isNotNull(contactEvent.expiresAt), lt(contactEvent.expiresAt, now));

/** All tenants: an event's expiry is the only condition. */
export async function countExpiredEventsAllTenants(
  now: Date,
  dbClient: DbClient = db
): Promise<number> {
  // biome-ignore lint/plugin: an event's expiry is the only condition.
  const [row] = await dbClient
    .select({ n: count() })
    .from(contactEvent)
    .where(expiredBefore(now));
  return row?.n ?? 0;
}

/**
 * Deletes up to `limit` events that expired before `now`, and returns how many
 * it found.
 *
 * All tenants: an event's expiry is the only condition.
 */
export async function deleteExpiredEventsAllTenants(
  now: Date,
  limit: number,
  dbClient: DbClient = db
): Promise<number> {
  // biome-ignore lint/plugin: an event's expiry is the only condition.
  const expired = await dbClient
    .select({ id: contactEvent.id })
    .from(contactEvent)
    .where(expiredBefore(now))
    .limit(limit);
  if (expired.length === 0) return 0;

  const ids = expired.map((row) => row.id);
  // biome-ignore lint/plugin: the ids are of the expired events found above, and an event's expiry is the only condition.
  await dbClient.delete(contactEvent).where(inArray(contactEvent.id, ids));
  return ids.length;
}

// ─── Analytics Queries ────────────────────────────────────────────────────────

export async function countAllContactEvents(
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<number> {
  const [result] = await dbClient
    .select({ count: count() })
    .from(contactEvent)
    .where(
      and(
        eq(contactEvent.organizationId, scope.organizationId),
        contactInScope(contactEvent.contactId, scope)
      )
    );

  return result?.count ?? 0;
}

const makeLocalTs = (tz: string) => localTime(contactEvent.createdAt, tz);

export async function countContactEventsInPeriod(
  scope: TenantScope,
  startDateStr: string,
  tz: string,
  dbClient: DbClient = db
): Promise<number> {
  const createdAtLocal = makeLocalTs(tz);
  const [result] = await dbClient
    .select({ count: count() })
    .from(contactEvent)
    .where(
      and(
        eq(contactEvent.organizationId, scope.organizationId),
        contactInScope(contactEvent.contactId, scope),
        sql`${contactEvent.createdAt} >= ${startDateStr}::date - interval '1 day'`,
        sql`DATE(${createdAtLocal}) >= ${startDateStr}::date`
      )
    );

  return result?.count ?? 0;
}

export async function countActiveContactsWithEvents(
  scope: TenantScope,
  startDateStr: string,
  tz: string,
  dbClient: DbClient = db
): Promise<number> {
  const createdAtLocal = makeLocalTs(tz);
  const [result] = await dbClient
    .select({
      count: sql<number>`COUNT(DISTINCT ${contactEvent.contactId})`,
    })
    .from(contactEvent)
    .where(
      and(
        eq(contactEvent.organizationId, scope.organizationId),
        contactInScope(contactEvent.contactId, scope),
        sql`${contactEvent.createdAt} >= ${startDateStr}::date - interval '1 day'`,
        sql`DATE(${createdAtLocal}) >= ${startDateStr}::date`
      )
    );

  return Number(result?.count ?? 0);
}

export async function getDailyContactEventCounts(
  scope: TenantScope,
  startDateStr: string,
  tz: string,
  dbClient: DbClient = db
): Promise<{ date: string; count: number }[]> {
  const createdAtLocal = makeLocalTs(tz);
  const rows = await dbClient
    .select({
      date: sql<string>`DATE(${createdAtLocal})::text`,
      count: count(),
    })
    .from(contactEvent)
    .where(
      and(
        eq(contactEvent.organizationId, scope.organizationId),
        contactInScope(contactEvent.contactId, scope),
        sql`${contactEvent.createdAt} >= ${startDateStr}::date - interval '1 day'`,
        sql`DATE(${createdAtLocal}) >= ${startDateStr}::date`
      )
    )
    .groupBy(sql`DATE(${createdAtLocal})`)
    .orderBy(sql`DATE(${createdAtLocal})`);

  return rows.map((r) => ({
    date: String(r.date).split("T")[0],
    count: Number(r.count),
  }));
}

export async function getTopContactEventNames(
  scope: TenantScope,
  startDateStr: string,
  tz: string,
  limit: number,
  dbClient: DbClient = db
): Promise<{ name: string; count: number }[]> {
  const createdAtLocal = makeLocalTs(tz);
  const rows = await dbClient
    .select({
      name: contactEvent.eventName,
      count: count(),
    })
    .from(contactEvent)
    .where(
      and(
        eq(contactEvent.organizationId, scope.organizationId),
        contactInScope(contactEvent.contactId, scope),
        sql`${contactEvent.createdAt} >= ${startDateStr}::date - interval '1 day'`,
        sql`DATE(${createdAtLocal}) >= ${startDateStr}::date`
      )
    )
    .groupBy(contactEvent.eventName)
    .orderBy(desc(count()))
    .limit(limit);

  return rows.map((r) => ({ name: r.name, count: Number(r.count) }));
}

// ─── Event Ingestion (API Route) ──────────────────────────────────────────────

export async function findContactByEmailInOrg(
  email: string,
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<typeof contact.$inferSelect | null> {
  const [result] = await dbClient
    .select()
    .from(contact)
    .where(and(eq(contact.email, email), inScope(contact, scope)))
    .limit(1);

  return result ?? null;
}

export async function findContactByExternalIdInOrg(
  externalId: string,
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<typeof contact.$inferSelect | null> {
  const [result] = await dbClient
    .select()
    .from(contact)
    .where(and(eq(contact.externalId, externalId), inScope(contact, scope)))
    .limit(1);

  return result ?? null;
}

export type InsertContactEventData = typeof contactEvent.$inferInsert;

export async function insertContactEvent(
  values: InsertContactEventData,
  dbClient: DbClient = db
): Promise<void> {
  await dbClient.insert(contactEvent).values(values);
}

export async function insertContactEventsBatch(
  values: InsertContactEventData[],
  dbClient: DbClient = db
): Promise<void> {
  if (values.length === 0) return;
  await dbClient.insert(contactEvent).values(values);
}

export async function findEventWorkflows(
  scope: TenantScope,
  eventName: string,
  dbClient: DbClient = db
): Promise<(typeof workflow.$inferSelect)[]> {
  return dbClient
    .select()
    .from(workflow)
    .where(
      and(
        inScope(workflow, scope),
        eq(workflow.status, "enabled"),
        eq(workflow.triggerType, "event"),
        sql`${workflow.triggerConfig}->>'eventName' = ${eventName}`
      )
    );
}

export async function findEventWorkflowsBatch(
  scope: TenantScope,
  eventNames: string[],
  dbClient: DbClient = db
): Promise<{ id: string; triggerConfig: unknown }[]> {
  if (eventNames.length === 0) return [];
  return dbClient
    .select({ id: workflow.id, triggerConfig: workflow.triggerConfig })
    .from(workflow)
    .where(
      and(
        inScope(workflow, scope),
        eq(workflow.status, "enabled"),
        eq(workflow.triggerType, "event"),
        inArray(sql`${workflow.triggerConfig}->>'eventName'`, eventNames)
      )
    );
}

export async function findWaitingExecutions(
  scope: TenantScope,
  contactId: string,
  eventName: string,
  dbClient: DbClient = db
): Promise<(typeof workflowExecution.$inferSelect)[]> {
  return dbClient
    .select()
    .from(workflowExecution)
    .where(
      and(
        eq(workflowExecution.organizationId, scope.organizationId),
        contactInScope(workflowExecution.contactId, scope),
        eq(workflowExecution.contactId, contactId),
        eq(workflowExecution.status, "waiting"),
        eq(workflowExecution.waitingForEvent, eventName)
      )
    );
}

export async function findWaitingExecutionsBatch(
  scope: TenantScope,
  contactIds: string[],
  eventNames: string[],
  dbClient: DbClient = db
): Promise<(typeof workflowExecution.$inferSelect)[]> {
  if (contactIds.length === 0 || eventNames.length === 0) return [];
  return dbClient
    .select()
    .from(workflowExecution)
    .where(
      and(
        eq(workflowExecution.organizationId, scope.organizationId),
        contactInScope(workflowExecution.contactId, scope),
        inArray(workflowExecution.contactId, contactIds),
        eq(workflowExecution.status, "waiting"),
        inArray(workflowExecution.waitingForEvent, eventNames)
      )
    );
}

export async function touchContactLastActivity(
  contactId: string,
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<void> {
  await dbClient
    .update(contact)
    .set({ lastActivityAt: new Date() })
    .where(and(eq(contact.id, contactId), inScope(contact, scope)));
}

export async function findContactsByIdsInOrg(
  scope: TenantScope,
  ids: string[],
  dbClient: DbClient = db
): Promise<(typeof contact.$inferSelect)[]> {
  if (ids.length === 0) return [];
  return dbClient
    .select()
    .from(contact)
    .where(and(inArray(contact.id, ids), inScope(contact, scope)));
}

export async function findContactsByExternalIdsInOrg(
  scope: TenantScope,
  externalIds: string[],
  dbClient: DbClient = db
): Promise<(typeof contact.$inferSelect)[]> {
  if (externalIds.length === 0) return [];
  return dbClient
    .select()
    .from(contact)
    .where(
      and(inArray(contact.externalId, externalIds), inScope(contact, scope))
    );
}

export async function findContactsByEmailsInOrg(
  scope: TenantScope,
  emails: string[],
  dbClient: DbClient = db
): Promise<(typeof contact.$inferSelect)[]> {
  if (emails.length === 0) return [];
  return dbClient
    .select()
    .from(contact)
    .where(and(inArray(contact.email, emails), inScope(contact, scope)));
}
