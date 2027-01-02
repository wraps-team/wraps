import { createHash } from "node:crypto";
import {
  type AnyColumn,
  and,
  asc,
  count,
  desc,
  exists,
  ilike,
  inArray,
  isNull,
  lt,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { db, eq, escapeIlike } from "../index";
import { localTime } from "../local-time";
import {
  contact,
  contactTopic,
  type EmailStatus,
  topic,
} from "../schema/contacts";
import { inScope, type TenantScope } from "../tenant-scope";

type DrizzleTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type DbClient = typeof db | DrizzleTransaction;

export type ContactRecord = typeof contact.$inferSelect;
export type ContactTopicRecord = {
  topicId: string;
  topicName: string;
  status: string;
  subscribedAt: Date | null;
};
export type TopicSubscriptionInfo = {
  id: string;
  name: string;
  description: string | null;
  doubleOptIn: boolean;
};
export type ExistingSubscription = {
  topicId: string;
  status: string;
  confirmedAt: Date | null;
};
export type ContactListFilters = {
  emailStatus?: string;
  smsStatus?: string;
  preferredChannel?: string;
  search?: string;
};
export type ContactListResult = {
  contacts: ContactRecord[];
  total: number;
};

export function hashContactValue(value: string): string {
  return createHash("sha256").update(value.toLowerCase().trim()).digest("hex");
}

/**
 * Hash of a phone number's digits, so every spelling of one number
 * ("+1 555 123 4567", "1-555-123-4567") gives the same hash. Returns null when
 * no digit is left: such values are not a number and must not collide.
 */
export function hashPhone(phone: string): string | null {
  const digits = phone.replace(/\D/g, "");
  if (!digits) {
    return null;
  }
  return createHash("sha256").update(digits).digest("hex");
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Partial unique indexes on `contact`, keyed by the field that collided. */
const CONTACT_UNIQUE_CONSTRAINTS = {
  externalId: [
    "contact_unique_org_external_id_idx",
    "contact_unique_own_external_id_idx",
    "contact_unique_tenant_external_id_idx",
  ],
  email: [
    "contact_unique_org_email_idx",
    "contact_unique_own_email_idx",
    "contact_unique_tenant_email_idx",
  ],
  phone: [
    "contact_unique_org_phone_idx",
    "contact_unique_own_phone_idx",
    "contact_unique_tenant_phone_idx",
  ],
} as const;

export type ContactUniqueField = keyof typeof CONTACT_UNIQUE_CONSTRAINTS;

/**
 * Composite primary key on `contact_topic`. Named by Drizzle rather than
 * Postgres, so it is not `contact_topic_pkey`.
 */
const CONTACT_TOPIC_PK = "contact_topic_contact_id_topic_id_pk";

/**
 * Finds the Postgres uniqueness violation in a thrown error, if there is one.
 *
 * Drizzle wraps driver errors in DrizzleQueryError, so the Postgres `code` and
 * `constraint` sit on `.cause` rather than on the thrown error itself.
 */
function uniqueViolationConstraint(error: unknown): string | null {
  let current: unknown = error;
  let depth = 0;

  while (typeof current === "object" && current !== null && depth < 5) {
    const { code, constraint, cause } = current as {
      code?: string;
      constraint?: string;
      cause?: unknown;
    };

    if (code === "23505") {
      return constraint ?? null;
    }

    current = cause;
    depth += 1;
  }

  return null;
}

/**
 * The contact field a unique index guards, by the index's name. Null for any
 * other name, so callers keep their generic handling.
 */
export function contactUniqueFieldForConstraint(
  constraint: string | null | undefined
): ContactUniqueField | null {
  if (!constraint) {
    return null;
  }
  const match = Object.entries(CONTACT_UNIQUE_CONSTRAINTS).find(
    ([, indexNames]) => indexNames.some((name) => name === constraint)
  );
  return match ? (match[0] as ContactUniqueField) : null;
}

/**
 * Identifies which contact field a Postgres unique violation came from, so
 * callers can answer 409 instead of 500. Returns null for anything else —
 * including unique violations on other indexes — so callers re-throw rather
 * than reporting a conflict that did not happen.
 */
export function contactUniqueViolationField(
  error: unknown
): ContactUniqueField | null {
  return contactUniqueFieldForConstraint(uniqueViolationConstraint(error));
}

/**
 * True when the error is a collision on an existing topic subscription, so
 * callers can answer 409 instead of 500. Reachable by racing two subscribe
 * requests: both read the contact's subscriptions before either writes.
 */
export function isContactTopicConflict(error: unknown): boolean {
  return uniqueViolationConstraint(error) === CONTACT_TOPIC_PK;
}

export function detectContactIdType(
  id: string
): "uuid" | "email" | "externalId" {
  if (id.includes("@")) return "email";
  if (UUID_RE.test(id)) return "uuid";
  return "externalId";
}

export async function listContacts(
  scope: TenantScope,
  filters: ContactListFilters,
  pagination: { page: number; pageSize: number },
  dbClient: DbClient = db
): Promise<ContactListResult> {
  const { page, pageSize } = pagination;
  const offset = (page - 1) * pageSize;

  const conditions = [inScope(contact, scope)];

  if (filters.emailStatus) {
    conditions.push(eq(contact.emailStatus, filters.emailStatus as never));
  }
  if (filters.smsStatus) {
    conditions.push(eq(contact.smsStatus, filters.smsStatus as never));
  }
  if (filters.preferredChannel) {
    conditions.push(
      eq(contact.preferredChannel, filters.preferredChannel as never)
    );
  }
  if (filters.search) {
    const search = `%${escapeIlike(filters.search)}%`;
    conditions.push(
      or(
        sql`${contact.email} ILIKE ${search}`,
        sql`${contact.phone} ILIKE ${search}`
      )!
    );
  }

  // biome-ignore lint/plugin: the org predicate built above is always the first entry in `conditions` — the plugin can't trace `inScope` through the `...conditions` spread.
  const [countResult] = await dbClient
    .select({ count: sql<number>`count(*)::int` })
    .from(contact)
    .where(and(...conditions));

  const total = countResult?.count ?? 0;

  // biome-ignore lint/plugin: the org predicate built above is always the first entry in `conditions` — the plugin can't trace `inScope` through the `...conditions` spread.
  const contacts = await dbClient
    .select()
    .from(contact)
    .where(and(...conditions))
    .orderBy(desc(contact.createdAt))
    .limit(pageSize)
    .offset(offset);

  return { contacts, total };
}

/**
 * A contact path param may be a Wraps UUID, an email, or a caller-supplied
 * externalId — and those namespaces overlap, since callers commonly store
 * their own UUIDs (or emails) in externalId. Shape detection alone therefore
 * cannot decide which column to match, so every lookup also considers
 * externalId; the shape-implied column wins when two contacts both match.
 */
function contactIdMatch(id: string) {
  const idType = detectContactIdType(id);
  const primary =
    idType === "email"
      ? eq(contact.email, id)
      : idType === "uuid"
        ? eq(contact.id, id)
        : eq(contact.externalId, id);

  return {
    where:
      idType === "externalId"
        ? primary
        : or(primary, eq(contact.externalId, id)),
    preference: sql`case when ${primary} then 0 else 1 end`,
  };
}

export async function findContact(
  id: string,
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<(ContactRecord & { topics: ContactTopicRecord[] }) | null> {
  const { where, preference } = contactIdMatch(id);

  const [result] = await dbClient
    .select()
    .from(contact)
    .where(and(where, inScope(contact, scope)))
    .orderBy(preference)
    .limit(1);

  if (!result) return null;

  const topics = await dbClient
    .select({
      topicId: contactTopic.topicId,
      topicName: topic.name,
      status: contactTopic.status,
      subscribedAt: contactTopic.subscribedAt,
    })
    .from(contactTopic)
    .innerJoin(
      topic,
      and(eq(topic.id, contactTopic.topicId), inScope(topic, scope))
    )
    .where(eq(contactTopic.contactId, result.id));

  return { ...result, topics };
}

export async function resolveContactId(
  id: string,
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<string | null> {
  const { where, preference } = contactIdMatch(id);

  const [result] = await dbClient
    .select({ id: contact.id })
    .from(contact)
    .where(and(where, inScope(contact, scope)))
    .orderBy(preference)
    .limit(1);

  return result?.id ?? null;
}

export async function findContactByExternalId(
  externalId: string,
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<{ id: string } | null> {
  const [result] = await dbClient
    .select({ id: contact.id })
    .from(contact)
    .where(and(inScope(contact, scope), eq(contact.externalId, externalId)))
    .limit(1);
  return result ?? null;
}

export async function findContactByEmailHash(
  emailHash: string,
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<{ id: string } | null> {
  const [result] = await dbClient
    .select({ id: contact.id })
    .from(contact)
    .where(and(inScope(contact, scope), eq(contact.emailHash, emailHash)))
    .limit(1);
  return result ?? null;
}

/**
 * Which contact a by-email status write changed. At most one can: an email hash
 * is unique within a tenant scope.
 */
export type ContactEmailStatusWrite =
  | { changed: true; contactId: string }
  | { changed: false; contactId: null };

function emailStatusWrite(rows: { id: string }[]): ContactEmailStatusWrite {
  const [row] = rows;
  return row
    ? { changed: true, contactId: row.id }
    : { changed: false, contactId: null };
}

/**
 * Marks the org's contact for `email` as `suppressed`, for a suppression added
 * by hand to the SES suppression list. Broadcasts choose recipients from
 * `email_status` and never read the SES list, so without this the next
 * broadcast still sends to the address and SES reports it as a bounce.
 *
 * Only a sendable contact changes (NULL, `active`, `soft_bounced`): an
 * `unsubscribed`, `bounced` or `complained` contact is already skipped, and
 * its status says more. Returns whether a contact changed.
 */
export async function suppressContactByEmail(
  scope: TenantScope,
  email: string,
  dbClient: DbClient = db
): Promise<boolean> {
  return (await suppressContactByEmailWithChange(scope, email, dbClient))
    .changed;
}

/**
 * `suppressContactByEmail`, also returning the id of the contact it changed,
 * for callers that emit `contact_updated`.
 */
export async function suppressContactByEmailWithChange(
  scope: TenantScope,
  email: string,
  dbClient: DbClient = db
): Promise<ContactEmailStatusWrite> {
  const rows = await dbClient
    .update(contact)
    .set({ emailStatus: "suppressed", emailSuppressedAt: new Date() })
    .where(
      and(
        inScope(contact, scope),
        eq(contact.emailHash, hashContactValue(email)),
        or(
          isNull(contact.emailStatus),
          inArray(contact.emailStatus, ["active", "soft_bounced"])
        )
      )
    )
    .returning({ id: contact.id });
  return emailStatusWrite(rows);
}

/**
 * The reverse of `suppressContactByEmail`, for an address taken off the SES
 * suppression list: a `suppressed` contact becomes `active` so broadcasts
 * include it again. Any other status is left alone. Returns whether a contact
 * changed.
 */
export async function unsuppressContactByEmail(
  scope: TenantScope,
  email: string,
  dbClient: DbClient = db
): Promise<boolean> {
  return (await unsuppressContactByEmailWithChange(scope, email, dbClient))
    .changed;
}

/**
 * `unsuppressContactByEmail`, also returning the id of the contact it changed,
 * for callers that emit `contact_updated`.
 */
export async function unsuppressContactByEmailWithChange(
  scope: TenantScope,
  email: string,
  dbClient: DbClient = db
): Promise<ContactEmailStatusWrite> {
  const rows = await dbClient
    .update(contact)
    .set({ emailStatus: "active" })
    .where(
      and(
        inScope(contact, scope),
        eq(contact.emailHash, hashContactValue(email)),
        eq(contact.emailStatus, "suppressed")
      )
    )
    .returning({ id: contact.id });
  return emailStatusWrite(rows);
}

/**
 * All tenants: reads and locks the contact whatever tenant it belongs to, and
 * returns that tenant. Only for an id from a message row of the organization,
 * or from a scoped lookup in the same request, never for an id a request names.
 *
 * `FOR NO KEY UPDATE` is the lock an UPDATE of the row takes anyway (it sets no
 * key column), so the read adds no new conflict: unlike `FOR UPDATE` it does
 * not block the `FOR KEY SHARE` lock a foreign-key check takes when a row
 * referencing the contact (contact_event, message_send, workflow_execution,
 * contact_topic) is inserted. It still serializes concurrent writers. It lasts
 * until `tx` ends, so the caller writes in the same transaction.
 */
export async function lockContactEmailStatus(
  contactId: string,
  organizationId: string,
  tx: DrizzleTransaction
): Promise<Pick<ContactRecord, "emailStatus" | "tenantId"> | null> {
  const [row] = await tx
    .select({ emailStatus: contact.emailStatus, tenantId: contact.tenantId })
    .from(contact)
    .where(
      and(eq(contact.id, contactId), eq(contact.organizationId, organizationId))
    )
    .for("no key update");
  return row ?? null;
}

export type ContactDeliverabilityValues = Pick<
  PgUpdateSetSource<typeof contact>,
  | "emailStatus"
  | "emailBouncedAt"
  | "emailComplainedAt"
  | "emailSuppressedAt"
  | "emailSoftBounceCount"
  | "emailLastSoftBouncedAt"
>;

/**
 * All tenants: writes the one contact the id names, whatever its tenant. Only
 * for an id from a message row of the organization, or from a scoped lookup in
 * the same request, never for an id a request names.
 *
 * With `onlyFrom`, a contact in another status is left alone; no status at all
 * counts as in the list. Returns null when nothing was written.
 */
export async function updateContactDeliverability(
  contactId: string,
  organizationId: string,
  write: { values: ContactDeliverabilityValues; onlyFrom?: EmailStatus[] },
  dbClient: DbClient = db
): Promise<Pick<ContactRecord, "emailStatus"> | null> {
  const { values, onlyFrom } = write;
  const [row] = await dbClient
    .update(contact)
    .set(values)
    .where(
      and(
        eq(contact.id, contactId),
        eq(contact.organizationId, organizationId),
        onlyFrom
          ? or(
              isNull(contact.emailStatus),
              inArray(contact.emailStatus, onlyFrom)
            )
          : undefined
      )
    )
    .returning({ emailStatus: contact.emailStatus });
  return row ?? null;
}

const SOFT_BOUNCE_CLEARED = {
  emailStatus: "active",
  emailSoftBounceCount: 0,
  emailLastSoftBouncedAt: null,
} as const;

/**
 * Soft-bounced, and not since `deliveredAt`: a stale or retried delivery of an
 * older message can't clear a newer bounce.
 */
const softBouncedBefore = (deliveredAt: Date) =>
  and(
    eq(contact.emailStatus, "soft_bounced"),
    or(
      isNull(contact.emailLastSoftBouncedAt),
      lt(contact.emailLastSoftBouncedAt, deliveredAt)
    )
  );

/**
 * All tenants: makes the one soft-bounced contact the id names `active` again,
 * whatever its tenant. Only for an id from a message row of the organization,
 * or from a scoped lookup in the same request, never for an id a request names.
 */
export async function clearContactSoftBounce(
  contactId: string,
  organizationId: string,
  deliveredAt: Date,
  dbClient: DbClient = db
): Promise<void> {
  await dbClient
    .update(contact)
    .set(SOFT_BOUNCE_CLEARED)
    .where(
      and(
        eq(contact.id, contactId),
        eq(contact.organizationId, organizationId),
        softBouncedBefore(deliveredAt)
      )
    );
}

/** `clearContactSoftBounce` for the scope's contact with this email hash. */
export async function clearContactSoftBounceByEmailHash(
  emailHash: string,
  scope: TenantScope,
  deliveredAt: Date,
  dbClient: DbClient = db
): Promise<void> {
  await dbClient
    .update(contact)
    .set(SOFT_BOUNCE_CLEARED)
    .where(
      and(
        eq(contact.emailHash, emailHash),
        inScope(contact, scope),
        softBouncedBefore(deliveredAt)
      )
    );
}

export type ContactEngagementValues = Pick<
  PgUpdateSetSource<typeof contact>,
  "lastEmailOpenedAt" | "emailsOpened" | "lastEmailClickedAt" | "emailsClicked"
>;

/**
 * All tenants: writes the one contact the id names, whatever its tenant. Only
 * for an id from a message row of the organization, or from a scoped lookup in
 * the same request, never for an id a request names.
 */
export async function updateContactEngagement(
  contactId: string,
  organizationId: string,
  values: ContactEngagementValues,
  dbClient: DbClient = db
): Promise<void> {
  await dbClient
    .update(contact)
    .set(values)
    .where(
      and(eq(contact.id, contactId), eq(contact.organizationId, organizationId))
    );
}

export async function findContactByPhoneHash(
  phoneHash: string,
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<{ id: string } | null> {
  const [result] = await dbClient
    .select({ id: contact.id })
    .from(contact)
    .where(and(inScope(contact, scope), eq(contact.phoneHash, phoneHash)))
    .limit(1);
  return result ?? null;
}

export type InsertContactData = typeof contact.$inferInsert & {
  tenantId: string | null;
};

export async function insertContact(
  data: InsertContactData,
  dbClient: DbClient = db
): Promise<ContactRecord | null> {
  const [result] = await dbClient
    .insert(contact)
    .values(data)
    .onConflictDoNothing()
    .returning();
  return result ?? null;
}

/**
 * Inserts every row or none. No `onConflictDoNothing`, unlike `insertContact`:
 * the caller reports the unique violation.
 */
export async function insertContacts(
  data: InsertContactData[],
  dbClient: DbClient = db
): Promise<{ id: string }[]> {
  return dbClient.insert(contact).values(data).returning({ id: contact.id });
}

export async function resolveTopicSlugs(
  slugs: string[],
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<string[]> {
  if (slugs.length === 0) return [];

  const topics = await dbClient
    .select({ id: topic.id })
    .from(topic)
    .where(and(inScope(topic, scope), inArray(topic.slug, slugs)));

  return topics.map((t) => t.id);
}

export async function fetchTopicsForSubscription(
  topicIds: string[],
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<TopicSubscriptionInfo[]> {
  if (topicIds.length === 0) return [];

  return dbClient
    .select({
      id: topic.id,
      name: topic.name,
      description: topic.description,
      doubleOptIn: topic.doubleOptIn,
    })
    .from(topic)
    .where(and(inScope(topic, scope), inArray(topic.id, topicIds)));
}

export async function fetchContactSubscriptions(
  contactId: string,
  dbClient: DbClient = db
): Promise<ExistingSubscription[]> {
  return dbClient
    .select({
      topicId: contactTopic.topicId,
      status: contactTopic.status,
      confirmedAt: contactTopic.confirmedAt,
    })
    .from(contactTopic)
    .where(eq(contactTopic.contactId, contactId));
}

export type ContactUpdate = PgUpdateSetSource<typeof contact> &
  Record<string, unknown> & {
    /** An update never moves a row to another tenant. */
    tenantId?: never;
  };

export async function updateContactFields(
  contactId: string,
  scope: TenantScope,
  updateValues: ContactUpdate,
  dbClient: DbClient = db
): Promise<ContactRecord> {
  const [updated] = await dbClient
    .update(contact)
    .set(updateValues as never)
    .where(and(eq(contact.id, contactId), inScope(contact, scope)))
    .returning();
  // Callers ensure contact exists before calling this (via resolveContactId)
  return updated as ContactRecord;
}

export async function deleteContact(
  resolvedId: string,
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<void> {
  await dbClient
    .delete(contact)
    .where(and(eq(contact.id, resolvedId), inScope(contact, scope)));
}

export async function bulkDeleteContacts(
  ids: string[],
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<number> {
  const result = await dbClient
    .delete(contact)
    .where(and(inScope(contact, scope), inArray(contact.id, ids)))
    .returning({ id: contact.id });
  return result.length;
}

export async function findContactById(
  contactId: string,
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<ContactRecord | null> {
  const [result] = await dbClient
    .select()
    .from(contact)
    .where(and(eq(contact.id, contactId), inScope(contact, scope)))
    .limit(1);
  return result ?? null;
}

/**
 * All tenants: finds the contact whatever tenant it belongs to, and returns
 * that tenant, so the caller can build the scope for every later query. Only
 * for a contact id from a signed token, from a row already loaded, or from a
 * scoped lookup in the same request, never for an id a request names.
 */
export async function findContactWithTenant(
  contactId: string,
  organizationId: string
): Promise<Pick<
  ContactRecord,
  | "id"
  | "email"
  | "emailStatus"
  | "phone"
  | "smsStatus"
  | "preferredChannel"
  | "tenantId"
> | null> {
  const [result] = await db
    .select({
      id: contact.id,
      email: contact.email,
      emailStatus: contact.emailStatus,
      phone: contact.phone,
      smsStatus: contact.smsStatus,
      preferredChannel: contact.preferredChannel,
      tenantId: contact.tenantId,
    })
    .from(contact)
    .where(
      and(eq(contact.id, contactId), eq(contact.organizationId, organizationId))
    )
    .limit(1);
  return result ?? null;
}

/** Count one more accepted email on each of these contacts. */
export async function recordEmailSentToContacts(
  contactIds: string[],
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<void> {
  await dbClient
    .update(contact)
    .set({
      lastEmailSentAt: new Date(),
      emailsSent: sql`COALESCE(${contact.emailsSent}, 0) + 1`,
    })
    .where(and(inArray(contact.id, contactIds), inScope(contact, scope)));
}

/** Count one more sent SMS on each of these contacts. */
export async function recordSmsSentToContacts(
  contactIds: string[],
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<void> {
  await dbClient
    .update(contact)
    .set({
      lastSmsSentAt: new Date(),
      smsSent: sql`COALESCE(${contact.smsSent}, 0) + 1`,
    })
    .where(and(inArray(contact.id, contactIds), inScope(contact, scope)));
}

/** At most `limit` of the scope's active contacts, in no particular order. */
export async function listActiveContactIds(
  scope: TenantScope,
  limit: number,
  dbClient: DbClient = db
): Promise<{ id: string }[]> {
  return dbClient
    .select({ id: contact.id })
    .from(contact)
    .where(and(inScope(contact, scope), eq(contact.status, "active")))
    .limit(limit);
}

/**
 * Marks the contact `unsubscribed` for all email. Returns false when it
 * already was (or is not in the scope), and then keeps the first
 * `emailUnsubscribedAt`.
 */
export async function unsubscribeContactFromEmail(
  contactId: string,
  scope: TenantScope,
  unsubscribedAt: Date,
  dbClient: DbClient = db
): Promise<boolean> {
  const changed = await dbClient
    .update(contact)
    .set({
      emailStatus: "unsubscribed",
      emailUnsubscribedAt: unsubscribedAt,
    })
    .where(
      and(
        eq(contact.id, contactId),
        inScope(contact, scope),
        sql`${contact.emailStatus} IS DISTINCT FROM 'unsubscribed'`
      )
    )
    .returning({ id: contact.id });
  return changed.length > 0;
}

/** Which of `emailHashes` the scope already has, and on which contact. */
export async function findContactIdsByEmailHashes(
  scope: TenantScope,
  emailHashes: string[]
): Promise<{ id: string; emailHash: string | null }[]> {
  if (emailHashes.length === 0) return [];
  return db
    .select({ id: contact.id, emailHash: contact.emailHash })
    .from(contact)
    .where(
      and(inScope(contact, scope), inArray(contact.emailHash, emailHashes))
    );
}

/** Which of `phoneHashes` the scope already has, and on which contact. */
export async function findContactIdsByPhoneHashes(
  scope: TenantScope,
  phoneHashes: string[]
): Promise<{ id: string; phoneHash: string | null }[]> {
  if (phoneHashes.length === 0) return [];
  return db
    .select({ id: contact.id, phoneHash: contact.phoneHash })
    .from(contact)
    .where(
      and(inScope(contact, scope), inArray(contact.phoneHash, phoneHashes))
    );
}

export async function findContactsByEmailHashes(
  scope: TenantScope,
  emailHashes: string[],
  dbClient: DbClient = db
): Promise<{ id: string; email: string | null }[]> {
  if (emailHashes.length === 0) return [];
  return dbClient
    .select({ id: contact.id, email: contact.email })
    .from(contact)
    .where(
      and(inScope(contact, scope), inArray(contact.emailHash, emailHashes))
    );
}

export type ContactWebFilters = {
  emailStatus?: string;
  status?: string;
  search?: string;
};

/** Columns the contacts table's headers can sort by (`columns.tsx`'s three sortable headers). */
export type ContactSortField = "createdAt" | "email" | "emailsSent";
export type ContactSort = {
  field: ContactSortField;
  direction: "asc" | "desc";
};

/**
 * Exported so callers validating a URL-supplied `sortBy` (the actions layer,
 * the table's client bundle) check against the one list this file actually
 * understands, rather than keeping their own copy that can drift from it.
 */
export const CONTACT_SORT_FIELDS: ContactSortField[] = [
  "createdAt",
  "email",
  "emailsSent",
];

/**
 * OFFSET pagination ordered by a single non-unique column can skip or repeat
 * rows across pages when two rows tie on it (audit F25) — `id` is appended as
 * a tiebreaker on every sort, not just the default, so page boundaries stay
 * stable regardless of which column the caller sorts by.
 */
function resolveContactOrderBy(sort?: ContactSort) {
  const direction = sort?.direction === "asc" ? asc : desc;
  const field: ContactSortField =
    sort && CONTACT_SORT_FIELDS.includes(sort.field) ? sort.field : "createdAt";

  switch (field) {
    case "email":
      return [direction(contact.email), direction(contact.id)];
    case "emailsSent":
      return [direction(contact.emailsSent), direction(contact.id)];
    default:
      return [direction(contact.createdAt), direction(contact.id)];
  }
}

/**
 * Leaves out a contact's link to a topic of another scope. `IS TRUE` keeps
 * Postgres from using this condition to look links up by topic: with old
 * statistics it did, and read every subscriber of the topics for each contact.
 * Keep it, although it changes no row.
 */
export function topicInScope(
  topicIdColumn: AnyColumn,
  scope: TenantScope
): SQL {
  const topicIds = db
    .select({ id: topic.id })
    .from(topic)
    .where(inScope(topic, scope));
  return sql`(${topicIdColumn} = ANY(ARRAY(${topicIds}))) IS TRUE`;
}

/**
 * The topic's subscribers, or nobody when the topic is not in the scope.
 * `IS TRUE` makes Postgres check the topic once, not once per contact. Don't
 * put it around the `IN`: a topic too large for work_mem is then read again
 * for every contact.
 */
function subscribedToTopic(topicId: string, scope: TenantScope): SQL {
  const topicExists = exists(
    db
      .select({ one: sql`1` })
      .from(topic)
      .where(and(eq(topic.id, topicId), inScope(topic, scope)))
  );
  const subscribers = db
    .select({ contactId: contactTopic.contactId })
    .from(contactTopic)
    .where(
      and(
        eq(contactTopic.topicId, topicId),
        eq(contactTopic.status, "subscribed"),
        sql`(${topicExists}) IS TRUE`
      )
    );
  return sql`${contact.id} IN (${subscribers})`;
}

export async function listContactsWithRelations(
  scope: TenantScope,
  filters: ContactWebFilters,
  pagination: { page: number; pageSize: number },
  topicId?: string,
  sort?: ContactSort
) {
  const { page, pageSize } = pagination;
  const offset = (page - 1) * pageSize;

  const conditions = [inScope(contact, scope)];

  if (filters.search) {
    conditions.push(ilike(contact.email, `%${escapeIlike(filters.search)}%`));
  }

  if (filters.emailStatus) {
    conditions.push(eq(contact.emailStatus, filters.emailStatus as never));
  } else if (filters.status) {
    conditions.push(eq(contact.status, filters.status));
  }

  if (topicId) {
    conditions.push(subscribedToTopic(topicId, scope));
  }
  const where = and(...conditions);

  // biome-ignore lint/plugin: `where` above is built from `conditions`, whose first entry is always inScope(contact, scope) — the plugin can't trace it through the `where` variable.
  const [countResult] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(contact)
    .where(where);

  const total = countResult?.count ?? 0;

  // biome-ignore lint/plugin: `where` is built from `conditions`, whose first entry is always inScope(contact, scope).
  const contacts = await db.query.contact.findMany({
    where,
    with: {
      createdByUser: {
        columns: { id: true, name: true, email: true },
      },
      topics: {
        where: (link) => topicInScope(link.topicId, scope),
        with: {
          topic: {
            columns: { id: true, name: true },
          },
        },
      },
    },
    orderBy: resolveContactOrderBy(sort),
    limit: pageSize,
    offset,
  });

  return { contacts, total };
}

export type ContactExportFilters = {
  search?: string;
  emailStatus?: EmailStatus;
  /** Only contacts with a `subscribed` link to this topic. */
  topicId?: string;
};

/** The scope's contacts whose address, first or last name contains the term, at most `limit`, in no order. */
export async function searchContacts(
  scope: TenantScope,
  term: string,
  limit: number,
  dbClient: DbClient = db
) {
  const pattern = `%${escapeIlike(term)}%`;
  return dbClient
    .select({
      id: contact.id,
      email: contact.email,
      firstName: contact.firstName,
      lastName: contact.lastName,
    })
    .from(contact)
    .where(
      and(
        inScope(contact, scope),
        or(
          ilike(contact.email, pattern),
          ilike(contact.firstName, pattern),
          ilike(contact.lastName, pattern)
        )
      )
    )
    .limit(limit);
}

/** The id of any contact in the scope, whatever its status, or `null`. */
export async function findAnyContactId(
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<string | null> {
  const [row] = await dbClient
    .select({ id: contact.id })
    .from(contact)
    .where(inScope(contact, scope))
    .limit(1);
  return row?.id ?? null;
}

/**
 * All tenants: the plan limit counts every row of the organization, and
 * onboarding asks whether the organization has any.
 */
export async function countContactsAllTenants(
  organizationId: string,
  dbClient: DbClient = db
): Promise<number> {
  const [row] = await dbClient
    .select({ count: count() })
    .from(contact)
    .where(eq(contact.organizationId, organizationId));
  return row?.count ?? 0;
}

/**
 * The scope's contacts that match the filters, newest first, at most `limit`
 * of them. `total` counts every match.
 */
export async function listContactsForExport(
  scope: TenantScope,
  filters: ContactExportFilters,
  limit: number
) {
  const conditions = [inScope(contact, scope)];
  if (filters.search) {
    conditions.push(ilike(contact.email, `%${escapeIlike(filters.search)}%`));
  }
  if (filters.emailStatus) {
    conditions.push(eq(contact.emailStatus, filters.emailStatus));
  }
  if (filters.topicId) {
    conditions.push(subscribedToTopic(filters.topicId, scope));
  }
  const where = and(...conditions);

  // biome-ignore lint/plugin: `where` is built from `conditions`, whose first entry is always inScope(contact, scope).
  const [countResult] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(contact)
    .where(where);

  // biome-ignore lint/plugin: `where` is built from `conditions`, whose first entry is always inScope(contact, scope).
  const contacts = await db.query.contact.findMany({
    where,
    with: {
      createdByUser: { columns: { id: true, name: true, email: true } },
      topics: {
        where: (link) => topicInScope(link.topicId, scope),
        with: { topic: { columns: { id: true, name: true } } },
      },
    },
    orderBy: [desc(contact.createdAt)],
    limit,
  });

  return { contacts, total: countResult?.count ?? 0 };
}

export async function findContactWithRelations(
  contactId: string,
  scope: TenantScope
) {
  return db.query.contact.findFirst({
    where: and(eq(contact.id, contactId), inScope(contact, scope)),
    with: {
      createdByUser: {
        columns: { id: true, name: true, email: true },
      },
      topics: {
        where: (link) => topicInScope(link.topicId, scope),
        with: {
          topic: {
            columns: { id: true, name: true },
          },
        },
      },
    },
  });
}

export type ContactTotalsPeriod = {
  /** An IANA name or an offset. It throws for one that `Intl` doesn't know. */
  timeZone: string;
  /** The last day of the period. This and the days below are `YYYY-MM-DD`. */
  today: string;
  /** The first day of the period. */
  start: string;
  /** The first day of the previous period, which ends the day before `start`. */
  previousStart: string;
};

/**
 * The scope's contacts in numbers: all of them, the ones created in the period
 * and in the one before it, the emails sent to them, the ones created on each
 * day of the period, and the ones in each email status.
 */
export async function getContactTotals(
  scope: TenantScope,
  period: ContactTotalsPeriod,
  dbClient: DbClient = db
) {
  const { timeZone, today, start, previousStart } = period;
  const createdOn = sql`DATE(${localTime(contact.createdAt, timeZone)})`;
  const inPeriod = and(
    inScope(contact, scope),
    sql`${createdOn} >= ${start}::date`,
    sql`${createdOn} <= ${today}::date`
  );

  const [[all], [created], [createdBefore], [emails], createdPerDay, statuses] =
    await Promise.all([
      dbClient
        .select({ count: count() })
        .from(contact)
        .where(inScope(contact, scope)),

      // biome-ignore lint/plugin: `inPeriod` starts with inScope(contact, scope).
      dbClient
        .select({ count: count() })
        .from(contact)
        .where(inPeriod),

      dbClient
        .select({ count: count() })
        .from(contact)
        .where(
          and(
            inScope(contact, scope),
            sql`${createdOn} >= ${previousStart}::date`,
            sql`${createdOn} < ${start}::date`
          )
        ),

      dbClient
        .select({
          sent: sql<string>`COALESCE(SUM(${contact.emailsSent}), 0)`,
          opened: sql<string>`COALESCE(SUM(${contact.emailsOpened}), 0)`,
          clicked: sql<string>`COALESCE(SUM(${contact.emailsClicked}), 0)`,
        })
        .from(contact)
        .where(and(inScope(contact, scope), sql`${contact.emailsSent} > 0`)),

      // biome-ignore lint/plugin: `inPeriod` starts with inScope(contact, scope).
      dbClient
        .select({ date: sql<string>`${createdOn}::text`, count: count() })
        .from(contact)
        .where(inPeriod)
        .groupBy(createdOn)
        .orderBy(createdOn),

      dbClient
        .select({ status: contact.emailStatus, count: count() })
        .from(contact)
        .where(inScope(contact, scope))
        .groupBy(contact.emailStatus),
    ]);

  return {
    total: all?.count ?? 0,
    created: created?.count ?? 0,
    createdBefore: createdBefore?.count ?? 0,
    emails,
    createdPerDay,
    statuses,
  };
}
