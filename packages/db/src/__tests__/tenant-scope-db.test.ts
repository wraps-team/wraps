/**
 * Every exported function of the thirteen modules below is either called in four
 * scopes here, or listed as exempt with a reason.
 */
import { and, eq, inArray, like, sql } from "drizzle-orm";
import { PgDialect, type PgInsertValue } from "drizzle-orm/pg-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DbOrTx, db } from "../index";
import * as broadcasts from "../repositories/broadcasts";
import * as changeMarkers from "../repositories/change-markers";
import * as contactTopics from "../repositories/contact-topics";
import * as contacts from "../repositories/contacts";
import * as events from "../repositories/events";
import * as messageSends from "../repositories/message-sends";
import * as references from "../repositories/references";
import * as segments from "../repositories/segments";
import * as templateDeleteBlockers from "../repositories/template-delete-blockers";
import * as topics from "../repositories/topics";
import * as workflowExecutions from "../repositories/workflow-executions";
import * as workflows from "../repositories/workflows";
import {
  batchSend,
  contact,
  contactEvent,
  contactTopic,
  type FilterCondition,
  messageSend,
  organization,
  segment,
  template,
  tenant,
  topic,
  workflow,
  workflowExecution,
  workflowStepExecution,
} from "../schema";
import * as segmentEvaluator from "../segment-evaluator";
import {
  inScope,
  ownScope,
  ownScopeForNow,
  type TenantScope,
} from "../tenant-scope";

const MODULES = [
  contacts,
  contactTopics,
  topics,
  broadcasts,
  segments,
  events,
  messageSends,
  templateDeleteBlockers,
  changeMarkers,
  references,
  segmentEvaluator,
  workflows,
  workflowExecutions,
];

const suffix = crypto.randomUUID().slice(0, 8);
const org1 = `tenant-scope-org-1-${suffix}`;
const org2 = `tenant-scope-org-2-${suffix}`;
const tenantA = crypto.randomUUID();
const tenantB = crypto.randomUUID();

const EVENT = "order.placed";
const EVENT_DAY = "2026-01-15";
const SINCE = "2026-01-01";
const PAGE = { page: 1, pageSize: 50 };
const STEP = "send-email";

const oneFilter = (
  filter: FilterCondition["groups"][number]["filters"][number]
): FilterCondition => ({
  logic: "AND",
  groups: [{ filters: [filter] }],
});
/** Matches every contact, so only the scope conditions keep others out. */
const EVERYONE = oneFilter({ field: "email", operator: "exists", value: null });

const TRIGGER_TYPES = [
  "event",
  "contact_created",
  "contact_updated",
  "topic_subscribed",
  "topic_unsubscribed",
  "segment_entry",
  "segment_exit",
] as const;
type TriggerType = (typeof TRIGGER_TYPES)[number];

/** The rows one scope owns. */
type Rows = ReturnType<typeof rowsFor>;

function rowsFor(label: string, eventCount: number) {
  const name = `${label.toLowerCase()}-${suffix}`;
  // Each scope gets its own address, phone, external id and topic slug, so a
  // row never depends on another scope's values.
  const email = `person-${name}@example.com`;
  const suppressedEmail = `suppressed-${name}@example.com`;
  const phone = `+1555${name}`;
  return {
    name,
    contactId: crypto.randomUUID(),
    email,
    emailHash: contacts.hashContactValue(email),
    phone,
    phoneHash: contacts.hashContactValue(phone),
    externalId: `ext-${name}`,
    suppressedId: crypto.randomUUID(),
    suppressedEmail,
    propertyKey: `plan_${name}`,
    topicId: crypto.randomUUID(),
    topicSlug: `news-${name}`,
    segmentId: crypto.randomUUID(),
    draftId: crypto.randomUUID(),
    scheduledId: crypto.randomUUID(),
    processingId: crypto.randomUUID(),
    messageId: crypto.randomUUID(),
    workflowId: crypto.randomUUID(),
    executionId: crypto.randomUUID(),
    failedExecutionId: crypto.randomUUID(),
    activeExecutionId: crypto.randomUUID(),
    // A different number per scope, so a count can't pass with another's rows.
    eventIds: Array.from({ length: eventCount }, () => crypto.randomUUID()),
    eventName: `signup.${name}`,
    strayEventId: crypto.randomUUID(),
    strayMessageId: crypto.randomUUID(),
    strayExecutionId: crypto.randomUUID(),
    // Added by `prepareWorkflows`, not in the fixture.
    triggered: Object.fromEntries(
      TRIGGER_TYPES.map((type) => [type, crypto.randomUUID()])
    ) as Record<TriggerType, string>,
    pausedEventWorkflowId: crypto.randomUUID(),
    pausedTopicWorkflowId: crypto.randomUUID(),
  };
}

type Owner = { label: string; scope: TenantScope; rows: Rows };

const OWNERS: Owner[] = [
  { label: "own", scope: { organizationId: org1, tenantId: null } },
  { label: "A", scope: { organizationId: org1, tenantId: tenantA } },
  { label: "B", scope: { organizationId: org1, tenantId: tenantB } },
  { label: "org2", scope: { organizationId: org2, tenantId: null } },
].map((owner, index) => ({ ...owner, rows: rowsFor(owner.label, index + 1) }));

async function insertRows({ scope, rows }: Owner): Promise<void> {
  const { organizationId } = scope;

  await db.insert(contact).values([
    {
      ...scope,
      id: rows.contactId,
      email: rows.email,
      emailHash: rows.emailHash,
      emailStatus: "active",
      phone: rows.phone,
      phoneHash: rows.phoneHash,
      externalId: rows.externalId,
      properties: { [rows.propertyKey]: true },
    },
    {
      ...scope,
      id: rows.suppressedId,
      email: rows.suppressedEmail,
      emailHash: contacts.hashContactValue(rows.suppressedEmail),
      emailStatus: "suppressed",
    },
  ]);
  await db.insert(topic).values({
    ...scope,
    id: rows.topicId,
    name: rows.name,
    slug: rows.topicSlug,
  });
  await db.insert(contactTopic).values({
    contactId: rows.contactId,
    topicId: rows.topicId,
    status: "subscribed",
  });
  await db.insert(segment).values({
    ...scope,
    id: rows.segmentId,
    name: rows.name,
    condition: EVERYONE,
  });
  await db.insert(batchSend).values([
    { ...scope, id: rows.draftId, name: rows.name, status: "draft" },
    {
      ...scope,
      id: rows.scheduledId,
      name: rows.name,
      status: "scheduled",
      segmentId: rows.segmentId,
    },
    { ...scope, id: rows.processingId, name: rows.name, status: "processing" },
  ]);
  await db.insert(messageSend).values({
    id: rows.messageId,
    organizationId,
    batchSendId: rows.scheduledId,
    contactId: rows.contactId,
    sourceType: "batch",
    recipient: rows.email,
    status: "sent",
  });
  await db.insert(workflow).values({
    ...scope,
    id: rows.workflowId,
    name: rows.name,
    status: "enabled",
    triggerType: "event",
    triggerConfig: { eventName: EVENT },
    pushedFromCli: true,
  });
  const execution = { organizationId, workflowId: rows.workflowId };
  await db.insert(workflowExecution).values([
    {
      ...execution,
      id: rows.executionId,
      contactId: rows.contactId,
      status: "waiting",
      waitingForEvent: EVENT,
    },
    {
      ...execution,
      id: rows.failedExecutionId,
      contactId: rows.suppressedId,
      // The contact also has the active execution below, and a retry makes this
      // one active too.
      allowReentry: true,
      status: "failed",
      errorStepId: STEP,
    },
    {
      ...execution,
      id: rows.activeExecutionId,
      contactId: rows.suppressedId,
      status: "active",
      currentStepId: STEP,
    },
  ]);
  const createdAt = new Date(`${EVENT_DAY}T12:00:00Z`);
  await db.insert(contactEvent).values(
    rows.eventIds.map((id, index) => ({
      id,
      organizationId,
      contactId: index === 0 ? rows.contactId : rows.suppressedId,
      eventName: rows.eventName,
      createdAt,
    }))
  );

  // Rows that name this scope's contacts under the other organization. No query may
  // return them: the organization of the row and of the contact must both match.
  const otherOrganizationId = organizationId === org1 ? org2 : org1;
  await db.insert(contactEvent).values({
    id: rows.strayEventId,
    organizationId: otherOrganizationId,
    // In the own scope this contact has no other event, so the count of active
    // contacts sees the stray one too.
    contactId: rows.suppressedId,
    eventName: `stray.${rows.name}`,
    createdAt,
  });
  await db.insert(messageSend).values({
    id: rows.strayMessageId,
    organizationId: otherOrganizationId,
    contactId: rows.contactId,
    sourceType: "transactional",
    recipient: rows.email,
    status: "sent",
  });
  await db.insert(workflowExecution).values({
    id: rows.strayExecutionId,
    organizationId: otherOrganizationId,
    workflowId: rows.workflowId,
    contactId: rows.contactId,
    allowReentry: true,
    status: "waiting",
    waitingForEvent: EVENT,
  });
}

/**
 * Adds rows to all four scopes before a call, for a case the fixture has none
 * for. Such a call runs in a transaction that is rolled back.
 */
type Prepare = (client: DbOrTx) => Promise<unknown>;

/** Gives each scope one enabled workflow per trigger type, and two paused ones. */
const prepareWorkflows: Prepare = (client) =>
  client.insert(workflow).values(
    OWNERS.flatMap(({ scope, rows }) => {
      const triggerConfig = {
        eventName: EVENT,
        topicId: rows.topicId,
        segmentId: rows.segmentId,
      };
      const base = { ...scope, name: rows.name, triggerConfig };
      return [
        ...TRIGGER_TYPES.map((triggerType) => ({
          ...base,
          id: rows.triggered[triggerType],
          status: "enabled" as const,
          triggerType,
        })),
        {
          ...base,
          id: rows.pausedEventWorkflowId,
          status: "paused" as const,
          triggerType: "event" as const,
        },
        {
          ...base,
          id: rows.pausedTopicWorkflowId,
          status: "paused" as const,
          triggerType: "topic_subscribed" as const,
        },
      ];
    })
  );

/** Makes every event in the fixture an expired one. */
const prepareExpiredEvents: Prepare = (client) =>
  client
    .update(contactEvent)
    .set({ expiresAt: new Date("2026-02-01T00:00:00Z") })
    .where(inArray(contactEvent.organizationId, [org1, org2]));

const PERIOD = {
  timeZone: "UTC",
  today: "2026-01-31",
  start: "2026-01-01",
  previousStart: "2025-12-01",
};

/** Creates each scope's first contact in the period, the second one before it. */
const prepareTotals: Prepare = async (client) => {
  const update = (
    key: "contactId" | "suppressedId",
    values: Partial<typeof contact.$inferInsert>
  ) =>
    client
      .update(contact)
      .set(values)
      .where(
        and(
          inArray(contact.organizationId, [org1, org2]),
          inArray(
            contact.id,
            OWNERS.map(({ rows }) => rows[key])
          )
        )
      );
  await update("contactId", {
    createdAt: new Date("2026-01-15T12:00:00Z"),
    emailsSent: 8,
    emailsOpened: 4,
    emailsClicked: 2,
  });
  await update("suppressedId", { createdAt: new Date("2025-12-15T12:00:00Z") });
};

/**
 * Gives three executions of each scope's workflow the same step, with a message
 * on the first one, and the execution under the other organization one too.
 */
const prepareSteps: Prepare = (client) =>
  client.insert(workflowStepExecution).values(
    OWNERS.flatMap(({ rows }) => {
      const step = (executionId: string) => ({
        executionId,
        stepId: STEP,
        stepType: "send_email" as const,
        status: "completed" as const,
        idempotencyKey: `${executionId}-${STEP}`,
      });
      return [
        {
          ...step(rows.executionId),
          branch: "yes",
          result: { messageId: rows.messageId },
        },
        {
          ...step(rows.failedExecutionId),
          branch: "yes",
          status: "failed" as const,
        },
        {
          ...step(rows.activeExecutionId),
          branch: "no",
          status: "skipped" as const,
        },
        {
          ...step(rows.strayExecutionId),
          result: { messageId: rows.strayMessageId },
        },
      ];
    })
  );

/** Makes each scope's first contact `soft_bounced`. */
const prepareSoftBounced: Prepare = (client) =>
  client
    .update(contact)
    .set({ emailStatus: "soft_bounced", emailSoftBounceCount: 1 })
    .where(
      and(
        inArray(contact.organizationId, [org1, org2]),
        inArray(
          contact.id,
          OWNERS.map(({ rows }) => rows.contactId)
        )
      )
    );

/** A list or a count: called once in each scope, returns that scope's rows. */
type PerScope = {
  prepare?: Prepare;
  read: (scope: TenantScope, client: DbOrTx) => Promise<unknown>;
  returns: (own: Rows) => unknown;
};

/** Takes a value of one row: called in each scope with each scope's value. */
type PerValue = {
  prepare?: Prepare;
  call: (row: Rows, scope: TenantScope, client: DbOrTx) => Promise<unknown>;
  finds: (row: Rows, owner: TenantScope) => unknown;
  misses: unknown;
  /** Set for a write: the one row a matching call changes. */
  changes?: (row: Rows) => string;
  /**
   * Set for a write to `workflow_execution`, so its rows are read back too. Not
   * for every write: deleting a contact deletes its executions as well.
   */
  changesExecution?: true;
};

const ids = (rows: { id: string }[]) => rows.map((row) => row.id).sort();
const idOf = (row: { id: string } | null | undefined) => row?.id ?? null;
const bothContacts = (own: Rows) => [own.contactId, own.suppressedId].sort();
const allExecutions = (own: Rows) =>
  [own.executionId, own.failedExecutionId, own.activeExecutionId].sort();
const allBroadcasts = (own: Rows) =>
  [own.draftId, own.scheduledId, own.processingId].sort();
const toSegment = (row: Rows) => ({
  audienceType: "segment" as const,
  segmentId: row.segmentId,
});

const scoped: Record<string, PerScope | PerValue> = {
  // contacts
  listContacts: {
    read: async (scope) => {
      const result = await contacts.listContacts(scope, {}, PAGE);
      return { ids: ids(result.contacts), total: result.total };
    },
    returns: (own) => ({ ids: bothContacts(own), total: 2 }),
  },
  findContact: {
    call: async (row, scope) => {
      const found = await contacts.findContact(row.contactId, scope);
      return found && [found.id, found.topics.map((t) => t.topicId)];
    },
    finds: (row) => [row.contactId, [row.topicId]],
    misses: null,
  },
  resolveContactId: {
    call: (row, scope) => contacts.resolveContactId(row.email, scope),
    finds: (row) => row.contactId,
    misses: null,
  },
  findContactByExternalId: {
    call: (row, scope) =>
      contacts.findContactByExternalId(row.externalId, scope),
    finds: (row) => ({ id: row.contactId }),
    misses: null,
  },
  findContactByEmailHash: {
    call: (row, scope) => contacts.findContactByEmailHash(row.emailHash, scope),
    finds: (row) => ({ id: row.contactId }),
    misses: null,
  },
  findContactByPhoneHash: {
    call: (row, scope) => contacts.findContactByPhoneHash(row.phoneHash, scope),
    finds: (row) => ({ id: row.contactId }),
    misses: null,
  },
  suppressContactByEmail: {
    call: (row, scope, client) =>
      contacts.suppressContactByEmail(scope, row.email, client),
    finds: () => true,
    misses: false,
    changes: (row) => row.contactId,
  },
  suppressContactByEmailWithChange: {
    call: (row, scope, client) =>
      contacts.suppressContactByEmailWithChange(scope, row.email, client),
    finds: (row) => ({ changed: true, contactId: row.contactId }),
    misses: { changed: false, contactId: null },
    changes: (row) => row.contactId,
  },
  unsuppressContactByEmail: {
    call: (row, scope, client) =>
      contacts.unsuppressContactByEmail(scope, row.suppressedEmail, client),
    finds: () => true,
    misses: false,
    changes: (row) => row.suppressedId,
  },
  unsuppressContactByEmailWithChange: {
    call: (row, scope, client) =>
      contacts.unsuppressContactByEmailWithChange(
        scope,
        row.suppressedEmail,
        client
      ),
    finds: (row) => ({ changed: true, contactId: row.suppressedId }),
    misses: { changed: false, contactId: null },
    changes: (row) => row.suppressedId,
  },
  clearContactSoftBounceByEmailHash: {
    prepare: prepareSoftBounced,
    call: (row, scope, client) =>
      contacts.clearContactSoftBounceByEmailHash(
        row.emailHash,
        scope,
        new Date(),
        client
      ),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => row.contactId,
  },
  resolveTopicSlugs: {
    call: (row, scope) => contacts.resolveTopicSlugs([row.topicSlug], scope),
    finds: (row) => [row.topicId],
    misses: [],
  },
  fetchTopicsForSubscription: {
    call: async (row, scope) =>
      ids(await contacts.fetchTopicsForSubscription([row.topicId], scope)),
    finds: (row) => [row.topicId],
    misses: [],
  },
  updateContactFields: {
    call: async (row, scope, client) =>
      idOf(
        await contacts.updateContactFields(
          row.contactId,
          scope,
          { firstName: "Changed" },
          client
        )
      ),
    finds: (row) => row.contactId,
    misses: null,
    changes: (row) => row.contactId,
  },
  deleteContact: {
    call: (row, scope, client) =>
      contacts.deleteContact(row.contactId, scope, client),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => row.contactId,
  },
  bulkDeleteContacts: {
    call: (row, scope, client) =>
      contacts.bulkDeleteContacts([row.contactId], scope, client),
    finds: () => 1,
    misses: 0,
    changes: (row) => row.contactId,
  },
  findContactById: {
    call: async (row, scope) =>
      idOf(await contacts.findContactById(row.contactId, scope)),
    finds: (row) => row.contactId,
    misses: null,
  },
  unsubscribeContactFromEmail: {
    call: (row, scope, client) =>
      contacts.unsubscribeContactFromEmail(
        row.contactId,
        scope,
        new Date(),
        client
      ),
    finds: () => true,
    misses: false,
    changes: (row) => row.contactId,
  },
  findContactIdsByEmailHashes: {
    call: (row, scope) =>
      contacts.findContactIdsByEmailHashes(scope, [row.emailHash]),
    finds: (row) => [{ id: row.contactId, emailHash: row.emailHash }],
    misses: [],
  },
  findContactIdsByPhoneHashes: {
    call: (row, scope) =>
      contacts.findContactIdsByPhoneHashes(scope, [row.phoneHash]),
    finds: (row) => [{ id: row.contactId, phoneHash: row.phoneHash }],
    misses: [],
  },
  findContactsByEmailHashes: {
    call: (row, scope) =>
      contacts.findContactsByEmailHashes(scope, [row.emailHash]),
    finds: (row) => [{ id: row.contactId, email: row.email }],
    misses: [],
  },
  listContactsWithRelations: {
    read: async (scope) => {
      const result = await contacts.listContactsWithRelations(scope, {}, PAGE);
      return { ids: ids(result.contacts), total: result.total };
    },
    returns: (own) => ({ ids: bothContacts(own), total: 2 }),
  },
  listContactsForExport: {
    read: async (scope) => {
      const result = await contacts.listContactsForExport(scope, {}, 50);
      return { ids: ids(result.contacts), total: result.total };
    },
    returns: (own) => ({ ids: bothContacts(own), total: 2 }),
  },
  findContactWithRelations: {
    call: async (row, scope) =>
      idOf(await contacts.findContactWithRelations(row.contactId, scope)),
    finds: (row) => row.contactId,
    misses: null,
  },
  recordEmailSentToContacts: {
    call: (row, scope, client) =>
      contacts.recordEmailSentToContacts([row.contactId], scope, client),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => row.contactId,
  },
  recordSmsSentToContacts: {
    call: (row, scope, client) =>
      contacts.recordSmsSentToContacts([row.contactId], scope, client),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => row.contactId,
  },
  listActiveContactIds: {
    prepare: (client) =>
      client.insert(contact).values(
        OWNERS.map(({ scope, rows }) => ({
          ...scope,
          email: `inactive-${rows.name}@example.com`,
          emailHash: contacts.hashContactValue(`inactive-${rows.name}`),
          status: "unsubscribed",
        }))
      ),
    read: async (scope, client) => ({
      all: ids(await contacts.listActiveContactIds(scope, 10, client)),
      limited: (await contacts.listActiveContactIds(scope, 1, client)).length,
    }),
    returns: (own) => ({ all: bothContacts(own), limited: 1 }),
  },

  getContactTotals: {
    prepare: prepareTotals,
    read: async (scope, client) => {
      const totals = await contacts.getContactTotals(scope, PERIOD, client);
      return {
        ...totals,
        emails: Object.values(totals.emails ?? {}).map(Number),
        statuses: totals.statuses.map((s) => [s.status, s.count]).sort(),
      };
    },
    returns: () => ({
      total: 2,
      created: 1,
      createdBefore: 1,
      emails: [8, 4, 2],
      createdPerDay: [{ date: "2026-01-15", count: 1 }],
      statuses: [
        ["active", 1],
        ["suppressed", 1],
      ],
    }),
  },

  searchContacts: {
    read: async (scope, client) =>
      ids(await contacts.searchContacts(scope, suffix, PAGE.pageSize, client)),
    returns: bothContacts,
  },
  findAnyContactId: {
    // Which of the two it is depends on the database.
    read: async (scope) => {
      const id = await contacts.findAnyContactId(scope);
      const owner = OWNERS.find(({ rows }) =>
        bothContacts(rows).some((contactId) => contactId === id)
      );
      return owner?.rows.name;
    },
    returns: (own) => own.name,
  },
  // contact-topics
  listContactTopics: {
    call: async (row, scope) => {
      const links = await contactTopics.listContactTopics(row.contactId, scope);
      return links.map((link) => link.topicId);
    },
    finds: (row) => [row.topicId],
    misses: [],
  },
  listTopicStatuses: {
    call: async (row, scope) => {
      const found = await contactTopics.listTopicStatuses(scope, [
        row.contactId,
        row.suppressedId,
      ]);
      return Object.fromEntries(found.map((c) => [c.contactId, c.topics]));
    },
    finds: (row) => ({
      [row.contactId]: [{ topicId: row.topicId, status: "subscribed" }],
      [row.suppressedId]: [],
    }),
    misses: {},
  },
  listTopicSubscribers: {
    call: async (row, scope) => {
      const result = await contactTopics.listTopicSubscribers(
        row.topicId,
        scope,
        PAGE
      );
      return {
        ids: result.subscribers.map((s) => s.contactId),
        total: result.total,
      };
    },
    finds: (row) => ({ ids: [row.contactId], total: 1 }),
    misses: { ids: [], total: 0 },
  },
  countSubscribedContacts: {
    call: (row, scope) =>
      contactTopics.countSubscribedContacts(
        scope,
        [row.contactId],
        [row.topicId]
      ),
    finds: () => 1,
    misses: 0,
  },
  // `changes` reads tables that have an organization, so the three writers
  // compare the links they return. What they do to the rows is in
  // `contact-topics-write-db.test.ts`.
  insertContactTopics: {
    prepare: async () => undefined,
    call: (row, scope, client) =>
      contactTopics.insertContactTopics(
        scope,
        [
          {
            contactId: row.suppressedId,
            topicId: row.topicId,
            status: "subscribed",
          },
        ],
        "ignore",
        client
      ),
    finds: (row) => [{ contactId: row.suppressedId, topicId: row.topicId }],
    misses: [],
  },
  updateContactTopics: {
    prepare: async () => undefined,
    call: (row, scope, client) =>
      contactTopics.updateContactTopics(
        scope,
        { contactIds: [row.contactId], topicIds: [row.topicId] },
        { status: "unsubscribed" },
        client
      ),
    finds: (row) => [{ contactId: row.contactId, topicId: row.topicId }],
    misses: [],
  },

  // topics
  listTopicsWithCreator: {
    read: async (scope) => ids(await topics.listTopicsWithCreator(scope)),
    returns: (own) => [own.topicId],
  },
  listPublicTopics: {
    read: (scope) => topics.listPublicTopics(scope),
    returns: (own) => [
      {
        id: own.topicId,
        name: own.name,
        description: null,
        doubleOptIn: false,
      },
    ],
  },
  findTopicWithCreator: {
    call: async (row, scope) =>
      idOf(await topics.findTopicWithCreator(row.topicId, scope)),
    finds: (row) => row.topicId,
    misses: null,
  },
  findTopic: {
    call: async (row, scope) =>
      idOf(await topics.findTopic(row.topicId, scope)),
    finds: (row) => row.topicId,
    misses: null,
  },
  findTopicBySlug: {
    call: async (row, scope) => [
      idOf(await topics.findTopicBySlug(row.topicSlug, scope)),
      idOf(await topics.findTopicBySlug(row.topicSlug, scope, row.topicId)),
    ],
    finds: (row) => [row.topicId, null],
    misses: [null, null],
  },
  updateTopicFields: {
    call: (row, scope, client) =>
      topics.updateTopicFields(row.topicId, scope, { name: "Changed" }, client),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => row.topicId,
  },
  deleteTopic: {
    call: (row, scope, client) =>
      topics.deleteTopic(row.topicId, scope, client),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => row.topicId,
  },
  listMissingTopicIds: {
    call: async (row, scope, client) =>
      (await topics.listMissingTopicIds(scope, [row.topicId], client)).length,
    finds: () => 0,
    misses: 1,
  },
  findConditionTopicError: {
    call: async (row, scope) =>
      (await topics.findConditionTopicError(
        scope,
        oneFilter({
          field: "topics",
          operator: "hasTopic",
          value: row.topicId,
        })
      )) === null,
    finds: () => true,
    misses: false,
  },

  listTopicNames: {
    read: async (scope, client) =>
      (await topics.listTopicNames(scope, undefined, client)).map((t) => t.id),
    returns: (own) => [own.topicId],
  },
  searchTopics: {
    read: async (scope, client) =>
      ids(await topics.searchTopics(scope, suffix, PAGE.pageSize, client)),
    returns: (own) => [own.topicId],
  },
  // broadcasts
  hasBroadcastForSegment: {
    call: (row, scope) =>
      broadcasts.hasBroadcastForSegment(row.segmentId, scope, ["scheduled"]),
    finds: () => true,
    misses: false,
  },
  updateBroadcastFields: {
    call: (row, scope, client) =>
      broadcasts.updateBroadcastFields(
        row.scheduledId,
        scope,
        { status: "processing" },
        client
      ),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => row.scheduledId,
  },
  findBroadcast: {
    call: async (row, scope) =>
      idOf(await broadcasts.findBroadcast(row.draftId, scope)),
    finds: (row) => row.draftId,
    misses: null,
  },
  findBroadcastStatus: {
    call: (row, scope) => broadcasts.findBroadcastStatus(row.draftId, scope),
    finds: (row) => ({ id: row.draftId, status: "draft" }),
    misses: null,
  },
  findDraftBroadcast: {
    call: async (row, scope) =>
      idOf(await broadcasts.findDraftBroadcast(row.draftId, scope)),
    finds: (row) => row.draftId,
    misses: null,
  },
  findBroadcastWithMeta: {
    call: async (row, scope) =>
      idOf(await broadcasts.findBroadcastWithMeta(row.draftId, scope)),
    finds: (row) => row.draftId,
    misses: null,
  },
  listBroadcastRecipients: {
    call: async (row, scope) => {
      const result = await broadcasts.listBroadcastRecipients(
        row.scheduledId,
        scope
      );
      return { ids: ids(result.rows), total: result.total };
    },
    finds: (row) => ({ ids: [row.messageId], total: 1 }),
    misses: { ids: [], total: 0 },
  },
  listBroadcasts: {
    read: async (scope) => {
      const result = await broadcasts.listBroadcasts(scope, {});
      return { ids: ids(result.batches), total: result.total };
    },
    returns: (own) => ({ ids: allBroadcasts(own), total: 3 }),
  },
  promoteBroadcast: {
    call: async (row, scope, client) =>
      idOf(
        await broadcasts.promoteBroadcast(
          row.draftId,
          scope,
          { status: "queued" },
          client
        )
      ),
    finds: (row) => row.draftId,
    misses: null,
    changes: (row) => row.draftId,
  },
  updateScheduledBroadcast: {
    call: async (row, scope, client) =>
      idOf(
        await broadcasts.updateScheduledBroadcast(
          row.scheduledId,
          scope,
          { subject: "Changed" },
          client
        )
      ),
    finds: (row) => row.scheduledId,
    misses: null,
    changes: (row) => row.scheduledId,
  },
  markBroadcastNotScheduled: {
    call: (row, scope, client) =>
      broadcasts.markBroadcastNotScheduled(
        row.scheduledId,
        scope,
        "Not scheduled",
        client
      ),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => row.scheduledId,
  },
  cancelBroadcast: {
    call: (row, scope, client) =>
      broadcasts.cancelBroadcast(row.scheduledId, scope, client),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => row.scheduledId,
  },
  updateDraftBroadcast: {
    call: (row, scope, client) =>
      broadcasts.updateDraftBroadcast(
        row.draftId,
        scope,
        { subject: "Changed" },
        client
      ),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => row.draftId,
  },
  deleteDraftBroadcast: {
    call: (row, scope, client) =>
      broadcasts.deleteDraftBroadcast(row.draftId, scope, client),
    finds: (row) => [{ id: row.draftId }],
    misses: [],
    changes: (row) => row.draftId,
  },
  duplicateBroadcast: {
    call: async (row, scope, client) => {
      const [source] = await client
        .select()
        .from(batchSend)
        .where(eq(batchSend.id, row.draftId));
      if (!source) {
        throw new Error("The draft to copy is missing");
      }
      const copy = await broadcasts.duplicateBroadcast(
        source,
        scope,
        null,
        client
      );
      return (
        copy && {
          organizationId: copy.organizationId,
          tenantId: copy.tenantId,
          status: copy.status,
        }
      );
    },
    finds: (_row, owner) => ({ ...owner, status: "draft" }),
    misses: null,
    changes: () => "new row",
  },
  checkSegmentUsable: {
    call: (row, scope) => broadcasts.checkSegmentUsable(scope, row.segmentId),
    finds: () => "ok",
    misses: "missing",
  },
  countBroadcastRecipients: {
    call: (row, scope) =>
      broadcasts.countBroadcastRecipients(scope, "email", toSegment(row)),
    finds: () => 1,
    misses: 0,
  },
  countRecipientsBySegment: {
    call: async (row, scope) => {
      const counts = await broadcasts.countRecipientsBySegment(scope, "email", [
        row.segmentId,
      ]);
      return counts.get(row.segmentId);
    },
    finds: () => 1,
    misses: 0,
  },
  previewConditionAudience: {
    read: (scope) =>
      broadcasts.previewConditionAudience(scope, "email", EVERYONE),
    returns: (own) => ({ matched: 2, sendable: 1, sampleEmails: [own.email] }),
  },
  listRecentBroadcasts: {
    read: async (scope, client) =>
      ids(await broadcasts.listRecentBroadcasts(scope, 50, client)),
    returns: allBroadcasts,
  },
  searchBroadcasts: {
    read: async (scope, client) =>
      ids(
        await broadcasts.searchBroadcasts(scope, suffix, PAGE.pageSize, client)
      ),
    returns: allBroadcasts,
  },
  countSegmentPartitions: {
    // One partition holds every contact that a send would reach.
    read: async (scope) => [
      ...((await broadcasts.countSegmentPartitions(
        scope,
        EVERYONE,
        "email",
        1
      )) ?? []),
    ],
    returns: () => [[1, 1]],
  },
  getSampleBroadcastRecipients: {
    call: async (row, scope) => {
      const sample = await broadcasts.getSampleBroadcastRecipients(
        scope,
        "email",
        toSegment(row)
      );
      return { ids: ids(sample.contacts), total: sample.totalCount };
    },
    finds: (row) => ({ ids: [row.contactId], total: 1 }),
    misses: { ids: [], total: 0 },
  },
  getSampleRecipientsWithProperties: {
    call: async (row, scope) => {
      const sample = await broadcasts.getSampleRecipientsWithProperties(
        scope,
        "email",
        toSegment(row)
      );
      return { ids: ids(sample.contacts), total: sample.totalCount };
    },
    finds: (row) => ({ ids: [row.contactId], total: 1 }),
    misses: { ids: [], total: 0 },
  },
  countTopicAudience: {
    call: async (row, scope) => {
      const counts = await broadcasts.countTopicAudience(scope, [row.topicId]);
      return counts.get(row.topicId) ?? null;
    },
    finds: () => ({ subscribed: 1, pending: 0, unsubscribed: 0, sendable: 1 }),
    misses: null,
  },
  listTopicsWithSubscriberCounts: {
    read: (scope) => broadcasts.listTopicsWithSubscriberCounts(scope),
    returns: (own) => [{ id: own.topicId, name: own.name, subscriberCount: 1 }],
  },
  listSegmentsForBroadcast: {
    read: (scope) => broadcasts.listSegmentsForBroadcast(scope),
    returns: (own) => [{ id: own.segmentId, name: own.name, memberCount: 1 }],
  },
  findBroadcastSummary: {
    call: async (row, scope) =>
      (await broadcasts.findBroadcastSummary(row.draftId, scope))?.name ?? null,
    finds: (row) => row.name,
    misses: null,
  },
  setBroadcastStatus: {
    call: (row, scope, client) =>
      broadcasts.setBroadcastStatus(
        row.scheduledId,
        scope,
        { status: "processing" },
        client
      ),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => row.scheduledId,
  },
  updateBroadcastProgress: {
    call: (row, scope, client) =>
      broadcasts.updateBroadcastProgress(
        row.scheduledId,
        scope,
        { lastChunkIndex: 1 },
        client
      ),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => row.scheduledId,
  },
  recordBroadcastReap: {
    call: (row, scope, client) =>
      broadcasts.recordBroadcastReap(
        row.processingId,
        scope,
        { chunksReaped: [] },
        client
      ),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => row.processingId,
  },
  listAudienceChunk: {
    // A chunk is a list: keep only the contact of the row it was called with.
    call: async (row, scope) => {
      const chunks = await Promise.all(
        [
          { filter: { audienceType: "all" as const } },
          {
            filter: { audienceType: "topic" as const, topicId: row.topicId },
          },
          { filter: toSegment(row) },
          { filter: { audienceType: "all" as const }, cursor: { id: "0" } },
        ].map((options) =>
          broadcasts.listAudienceChunk(scope, "email", {
            limit: 50,
            ...options,
          })
        )
      );
      return chunks.map((chunk) =>
        ids(chunk).filter((id) => id === row.contactId)
      );
    },
    finds: (row) => [
      [row.contactId],
      [row.contactId],
      [row.contactId],
      [row.contactId],
    ],
    misses: [[], [], [], []],
  },

  // segments
  listSegmentNames: {
    read: async (scope, client) =>
      (await segments.listSegmentNames(scope, undefined, client)).map(
        (s) => s.id
      ),
    returns: (own) => [own.segmentId],
  },
  searchSegments: {
    read: async (scope, client) =>
      ids(await segments.searchSegments(scope, suffix, PAGE.pageSize, client)),
    returns: (own) => [own.segmentId],
  },
  listSegmentsForOrg: {
    read: async (scope) => {
      const result = await segments.listSegmentsForOrg(scope);
      return { ids: ids(result.segments), total: result.total };
    },
    returns: (own) => ({ ids: [own.segmentId], total: 1 }),
  },
  findSegment: {
    call: async (row, scope) =>
      idOf(await segments.findSegment(row.segmentId, scope)),
    finds: (row) => row.segmentId,
    misses: null,
  },
  updateSegmentFields: {
    call: async (row, scope, client) =>
      idOf(
        await segments.updateSegmentFields(
          row.segmentId,
          scope,
          { name: "Changed" },
          client
        )
      ),
    finds: (row) => row.segmentId,
    misses: null,
    changes: (row) => row.segmentId,
  },
  deleteSegmentRow: {
    call: (row, scope, client) =>
      segments.deleteSegmentRow(row.segmentId, scope, client),
    finds: () => true,
    misses: false,
    changes: (row) => row.segmentId,
  },
  listContactPropertyKeys: {
    read: (scope) => segments.listContactPropertyKeys(scope),
    returns: (own) => [own.propertyKey],
  },

  // events
  listContactEvents: {
    read: async (scope) => {
      const result = await events.listContactEvents(scope, {}, PAGE);
      return { ids: ids(result.events), total: result.total };
    },
    returns: (own) => ({
      ids: [...own.eventIds].sort(),
      total: own.eventIds.length,
    }),
  },
  getContactEvent: {
    call: async (row, scope) => {
      const [eventId = ""] = row.eventIds;
      return [
        idOf(await events.getContactEvent(eventId, scope)),
        idOf(await events.getContactEvent(row.strayEventId, scope)),
      ];
    },
    finds: (row) => [row.eventIds[0], null],
    misses: [null, null],
  },
  listDistinctEventNames: {
    read: (scope) => events.listDistinctEventNames(scope),
    returns: (own) => [own.eventName],
  },
  exportContactEvents: {
    read: async (scope) =>
      ids(await events.exportContactEvents(scope, {}, 100)),
    returns: (own) => [...own.eventIds].sort(),
  },
  // The first event is on one contact and the rest on the other.
  listContactTimelineEvents: {
    call: async (row, scope) => {
      const list = async (contactId: string) =>
        ids(
          await events.listContactTimelineEvents(
            contactId,
            scope,
            50,
            new Date()
          )
        );
      return [await list(row.contactId), await list(row.suppressedId)];
    },
    finds: (row) => [row.eventIds.slice(0, 1), row.eventIds.slice(1).sort()],
    misses: [[], []],
  },
  listRecentContactEvents: {
    read: async (scope, client) =>
      ids(await events.listRecentContactEvents(scope, 50, client)),
    returns: (own) => [...own.eventIds].sort(),
  },
  countExpiredContactEvents: {
    prepare: prepareExpiredEvents,
    call: async (row, scope, client) => {
      const countOf = (contactId: string) =>
        events.countExpiredContactEvents(contactId, scope, new Date(), client);
      return [await countOf(row.contactId), await countOf(row.suppressedId)];
    },
    finds: (row) => [1, row.eventIds.length - 1],
    misses: [0, 0],
  },
  countAllContactEvents: {
    read: (scope) => events.countAllContactEvents(scope),
    returns: (own) => own.eventIds.length,
  },
  countContactEventsInPeriod: {
    read: (scope) => events.countContactEventsInPeriod(scope, SINCE, "UTC"),
    returns: (own) => own.eventIds.length,
  },
  countActiveContactsWithEvents: {
    read: (scope) => events.countActiveContactsWithEvents(scope, SINCE, "UTC"),
    // The first event is on one contact and the rest on the other.
    returns: (own) => Math.min(own.eventIds.length, 2),
  },
  getDailyContactEventCounts: {
    read: (scope) => events.getDailyContactEventCounts(scope, SINCE, "UTC"),
    returns: (own) => [{ date: EVENT_DAY, count: own.eventIds.length }],
  },
  getTopContactEventNames: {
    read: (scope) => events.getTopContactEventNames(scope, SINCE, "UTC", 10),
    returns: (own) => [{ name: own.eventName, count: own.eventIds.length }],
  },
  findContactByEmailInOrg: {
    call: async (row, scope) =>
      idOf(await events.findContactByEmailInOrg(row.email, scope)),
    finds: (row) => row.contactId,
    misses: null,
  },
  findContactByExternalIdInOrg: {
    call: async (row, scope) =>
      idOf(await events.findContactByExternalIdInOrg(row.externalId, scope)),
    finds: (row) => row.contactId,
    misses: null,
  },
  findEventWorkflows: {
    read: async (scope) => ids(await events.findEventWorkflows(scope, EVENT)),
    returns: (own) => [own.workflowId],
  },
  findEventWorkflowsBatch: {
    read: async (scope) =>
      ids(await events.findEventWorkflowsBatch(scope, [EVENT])),
    returns: (own) => [own.workflowId],
  },
  findWaitingExecutions: {
    call: async (row, scope) =>
      ids(await events.findWaitingExecutions(scope, row.contactId, EVENT)),
    finds: (row) => [row.executionId],
    misses: [],
  },
  findWaitingExecutionsBatch: {
    call: async (row, scope) =>
      ids(
        await events.findWaitingExecutionsBatch(scope, [row.contactId], [EVENT])
      ),
    finds: (row) => [row.executionId],
    misses: [],
  },
  touchContactLastActivity: {
    call: (row, scope, client) =>
      events.touchContactLastActivity(row.contactId, scope, client),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => row.contactId,
  },
  findContactsByIdsInOrg: {
    call: async (row, scope) =>
      ids(await events.findContactsByIdsInOrg(scope, [row.contactId])),
    finds: (row) => [row.contactId],
    misses: [],
  },
  findContactsByExternalIdsInOrg: {
    call: async (row, scope) =>
      ids(await events.findContactsByExternalIdsInOrg(scope, [row.externalId])),
    finds: (row) => [row.contactId],
    misses: [],
  },
  findContactsByEmailsInOrg: {
    call: async (row, scope) =>
      ids(await events.findContactsByEmailsInOrg(scope, [row.email])),
    finds: (row) => [row.contactId],
    misses: [],
  },

  // message-sends
  listContactSends: {
    call: async (row, scope) => {
      const sends = await messageSends.listContactSends(
        row.contactId,
        scope,
        50
      );
      return sends.map((send) => [send.id, send.batchName]);
    },
    finds: (row) => [[row.messageId, row.name]],
    misses: [],
  },

  // segment-evaluator
  contactMatchesCondition: {
    call: (row, scope) =>
      segmentEvaluator.contactMatchesCondition(
        db,
        row.contactId,
        scope,
        EVERYONE
      ),
    finds: () => true,
    misses: false,
  },
  contactIdsMatchingCondition: {
    call: (row, scope) =>
      segmentEvaluator.contactIdsMatchingCondition(
        db,
        [row.contactId],
        scope,
        EVERYONE
      ),
    finds: (row) => [row.contactId],
    misses: [],
  },
  getSegmentsByIds: {
    call: async (row, scope) => [
      ...(
        await segmentEvaluator.getSegmentsByIds(db, [row.segmentId], scope)
      ).keys(),
    ],
    finds: (row) => [row.segmentId],
    misses: [],
  },

  // references
  findUnresolvedReference: {
    call: (row, scope) =>
      Promise.all([
        references.findUnresolvedReference(
          [{ kind: "topic", ids: [row.topicId] }],
          scope
        ),
        references.findUnresolvedReference(
          [{ kind: "segment", ids: [row.segmentId] }],
          scope
        ),
      ]),
    finds: () => [null, null],
    misses: ["Topic not found", "Segment not found"],
  },

  // workflows
  searchWorkflows: {
    read: async (scope, client) =>
      ids(
        await workflows.searchWorkflows(scope, suffix, PAGE.pageSize, client)
      ),
    returns: (own) => [own.workflowId],
  },
  listWorkflowsWithCreator: {
    read: async (scope) => {
      const result = await workflows.listWorkflowsWithCreator(scope, PAGE);
      return { ids: ids(result.workflows), total: result.total };
    },
    returns: (own) => ({ ids: [own.workflowId], total: 1 }),
  },
  findWorkflowWithCreator: {
    call: async (row, scope) =>
      idOf(await workflows.findWorkflowWithCreator(row.workflowId, scope)),
    finds: (row) => row.workflowId,
    misses: null,
  },
  findWorkflow: {
    call: async (row, scope) =>
      idOf(await workflows.findWorkflow(row.workflowId, scope)),
    finds: (row) => row.workflowId,
    misses: null,
  },
  workflowExists: {
    call: (row, scope) => workflows.workflowExists(row.workflowId, scope),
    finds: () => true,
    misses: false,
  },
  listPushedWorkflows: {
    read: async (scope) => ids(await workflows.listPushedWorkflows(scope)),
    returns: (own) => [own.workflowId],
  },
  listEnabledWorkflowsForTrigger: {
    prepare: prepareWorkflows,
    read: async (scope, client) => {
      const list = async (trigger: workflows.WorkflowTrigger) =>
        ids(
          await workflows.listEnabledWorkflowsForTrigger(scope, trigger, client)
        );
      // Each scope's topic, so a workflow of another scope would be found.
      const perTopic = async (
        type: "topic_subscribed" | "topic_unsubscribed"
      ) => {
        const found: string[] = [];
        for (const { rows } of OWNERS) {
          found.push(...(await list({ type, topicId: rows.topicId })));
        }
        return found;
      };
      return {
        event: await list({ type: "event", eventName: EVENT }),
        another_event: await list({ type: "event", eventName: "another" }),
        contact_created: await list({ type: "contact_created" }),
        contact_updated: await list({ type: "contact_updated" }),
        segment_entry: await list({ type: "segment_entry" }),
        segment_exit: await list({ type: "segment_exit" }),
        topic_subscribed: await perTopic("topic_subscribed"),
        topic_unsubscribed: await perTopic("topic_unsubscribed"),
      };
    },
    returns: ({ workflowId, triggered }) => ({
      event: [workflowId, triggered.event].sort(),
      another_event: [],
      contact_created: [triggered.contact_created],
      contact_updated: [triggered.contact_updated],
      segment_entry: [triggered.segment_entry],
      segment_exit: [triggered.segment_exit],
      topic_subscribed: [triggered.topic_subscribed],
      topic_unsubscribed: [triggered.topic_unsubscribed],
    }),
  },
  listEnabledSegmentWorkflows: {
    prepare: prepareWorkflows,
    read: async (scope, client) =>
      ids(await workflows.listEnabledSegmentWorkflows(scope, client)),
    returns: ({ triggered }) =>
      [triggered.segment_entry, triggered.segment_exit].sort(),
  },
  listTopicSubscribedWorkflows: {
    prepare: prepareWorkflows,
    call: async (row, scope, client) =>
      ids(
        await workflows.listTopicSubscribedWorkflows(row.topicId, scope, client)
      ),
    finds: (row) =>
      [row.triggered.topic_subscribed, row.pausedTopicWorkflowId].sort(),
    misses: [],
  },
  updateWorkflowFields: {
    call: (row, scope, client) =>
      workflows.updateWorkflowFields(
        row.workflowId,
        scope,
        { name: "Changed" },
        client
      ),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => row.workflowId,
  },
  deleteWorkflow: {
    call: (row, scope, client) =>
      workflows.deleteWorkflow(row.workflowId, scope, client),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => row.workflowId,
  },

  // workflow-executions
  findWorkflowExecution: {
    call: async (row, scope) =>
      idOf(
        await workflowExecutions.findWorkflowExecution(row.executionId, scope)
      ),
    finds: (row) => row.executionId,
    misses: null,
  },
  findWorkflowExecutionWithSteps: {
    call: async (row, scope) => {
      const found = await workflowExecutions.findWorkflowExecutionWithSteps(
        row.executionId,
        scope
      );
      return found && [found.id, found.contact.id, found.workflow.name];
    },
    finds: (row) => [row.executionId, row.contactId, row.name],
    misses: null,
  },
  listWorkflowExecutions: {
    call: async (row, scope) => {
      const result = await workflowExecutions.listWorkflowExecutions(
        row.workflowId,
        scope,
        PAGE
      );
      return { ids: ids(result.executions), total: result.total };
    },
    finds: (row) => ({ ids: allExecutions(row), total: 3 }),
    misses: { ids: [], total: 0 },
  },
  listRecentWorkflowExecutions: {
    read: async (scope, client) => {
      const rows = await workflowExecutions.listRecentWorkflowExecutions(
        scope,
        50,
        client
      );
      return rows.map((e) => [e.id, e.workflowName, e.contact?.email]).sort();
    },
    returns: (own) =>
      [
        [own.executionId, own.name, own.email],
        [own.failedExecutionId, own.name, own.suppressedEmail],
        [own.activeExecutionId, own.name, own.suppressedEmail],
      ].sort(),
  },
  countStepsOfWorkflow: {
    prepare: prepareSteps,
    call: (row, scope, client) =>
      workflowExecutions.countStepsOfWorkflow(row.workflowId, scope, client),
    finds: () => [
      {
        stepId: STEP,
        stepType: "send_email",
        totalCount: 3,
        completedCount: 1,
        failedCount: 1,
        skippedCount: 1,
        yesBranchCount: 2,
        noBranchCount: 1,
      },
    ],
    misses: [],
  },
  listStepMessageIds: {
    prepare: prepareSteps,
    call: async (row, scope, client) => {
      const list = (stepId: string) =>
        workflowExecutions.listStepMessageIds(
          row.workflowId,
          scope,
          [stepId],
          client
        );
      return [await list(STEP), await list("another-step")];
    },
    finds: (row) => [[{ stepId: STEP, messageId: row.messageId }], []],
    misses: [[], []],
  },
  listContactWorkflowExecutions: {
    call: async (row, scope) => {
      const list = async (contactId: string) => {
        const executions =
          await workflowExecutions.listContactWorkflowExecutions(
            contactId,
            scope,
            50
          );
        return executions.map((e) => [e.id, e.workflowName]).sort();
      };
      return [await list(row.contactId), await list(row.suppressedId)];
    },
    finds: (row) => [
      [[row.executionId, row.name]],
      [
        [row.failedExecutionId, row.name],
        [row.activeExecutionId, row.name],
      ].sort(),
    ],
    misses: [[], []],
  },
  // Each guarded update is also called on rows whose status or step it refuses.
  claimFailedExecutionForRetry: {
    call: async (row, scope, client) => {
      const claim = (id: string) =>
        workflowExecutions.claimFailedExecutionForRetry(
          id,
          scope,
          STEP,
          client
        );
      return [
        await claim(row.activeExecutionId),
        await claim(row.failedExecutionId),
      ];
    },
    finds: () => [false, true],
    misses: [false, false],
    changes: (row) => row.failedExecutionId,
    changesExecution: true,
  },
  rollBackExecutionRetry: {
    call: async (row, scope, client) => {
      const rollBack = (id: string, stepId: string) =>
        workflowExecutions.rollBackExecutionRetry(
          id,
          scope,
          { stepId, error: "Not queued" },
          client
        );
      return [
        await rollBack(row.failedExecutionId, STEP),
        await rollBack(row.activeExecutionId, "another-step"),
        await rollBack(row.activeExecutionId, STEP),
      ];
    },
    finds: () => [false, false, true],
    misses: [false, false, false],
    changes: (row) => row.activeExecutionId,
    changesExecution: true,
  },
  cancelUnfinishedExecution: {
    call: async (row, scope, client) => {
      const cancel = (id: string) =>
        workflowExecutions.cancelUnfinishedExecution(id, scope, client);
      return [
        await cancel(row.failedExecutionId),
        await cancel(row.activeExecutionId),
      ];
    },
    finds: () => [false, true],
    misses: [false, false],
    changes: (row) => row.activeExecutionId,
    changesExecution: true,
  },
  // Both contacts also have an execution that must stay out: the first one under
  // the other organization, the second one a failed one.
  listUnfinishedExecutionsOfContact: {
    call: async (row, scope) => {
      const list = async (contactId: string) =>
        ids(
          await workflowExecutions.listUnfinishedExecutionsOfContact(
            contactId,
            [row.workflowId],
            scope
          )
        );
      return [await list(row.contactId), await list(row.suppressedId)];
    },
    finds: (row) => [[row.executionId], [row.activeExecutionId]],
    misses: [[], []],
  },
  // Also given an execution of the same contact under the other organization,
  // and one of another contact.
  cancelExecutionsOfContact: {
    call: (row, scope, client) =>
      workflowExecutions.cancelExecutionsOfContact(
        row.contactId,
        [row.executionId, row.strayExecutionId, row.activeExecutionId],
        scope,
        client
      ),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => row.executionId,
    changesExecution: true,
  },
};

const REQUIRED_FIELD =
  "`tenantId` is a required field of the data type, so the compiler checks it";
const SCOPED_BROADCAST =
  "takes the id of a broadcast the caller already found in its scope";
const TEMPLATE_IN_USE =
  "a template in use by a tenant's broadcast or workflow can't be deleted either";
const OTHER_TABLE = "reads `aws_account` or `template`, not a tenant's table";
const SCOPED_IDS = "takes ids the caller got from a scoped lookup";
const SCOPED_CONTACT = "the row names a contact the caller found in its scope";
const LOADED_ID =
  "the id comes from a message row of the organization, or from a scoped lookup in the same request, and it names one row whatever its tenant";
const RETURNS_TENANT =
  "returns the row's tenant, so the caller can build the scope";
const EXECUTION_STATE =
  "changes or reads only an execution's own state; the worker checks the contact before a step runs";
const MESSAGE_LOG =
  "reads `message_send` by organization, not a tenant's table";
const PLAN_LIMIT =
  "the plan limit counts every row of the organization, and onboarding asks whether the organization has any";
const TEMPLATE_USE =
  "a template belongs to the organization, so a tenant's broadcast or workflow counts as use";
const STUCK_EXECUTION =
  "a stuck execution is failed whoever its contact belongs to";
const EXPIRED_EVENT = "an event's expiry is the only condition";
const NO_QUERY = "runs no query";

const exempt: Record<string, string> = {
  insertContact: REQUIRED_FIELD,
  insertContacts: REQUIRED_FIELD,
  insertTopic: REQUIRED_FIELD,
  createBroadcast: REQUIRED_FIELD,
  insertDraftBroadcast: REQUIRED_FIELD,
  insertSegment: REQUIRED_FIELD,
  insertSegments: REQUIRED_FIELD,
  insertWorkflow: REQUIRED_FIELD,

  findContactWithTenant: RETURNS_TENANT,
  findBroadcastWithTenant: RETURNS_TENANT,
  findWorkflowWithTenant: RETURNS_TENANT,
  findWorkflowBySlugAllTenants:
    "a slug is unique in the organization, so the caller has to see a tenant's row",
  sumInFlightBroadcastRecipients: "SES's sending limit is per AWS account",
  findBlockingBroadcasts: TEMPLATE_IN_USE,
  findBlockingWorkflows: TEMPLATE_IN_USE,
  findTemplateDeleteBlockers: TEMPLATE_IN_USE,
  getBroadcastSendOutcomes: SCOPED_BROADCAST,
  getBroadcastSendOutcomesForBatches: SCOPED_BROADCAST,
  countBroadcastSkipped: SCOPED_BROADCAST,
  getBroadcastClickBreakdown: SCOPED_BROADCAST,
  listChangeMarkerRows:
    "its markers explain charts that count all the organization's mail; only a tenant's imports are left out",
  findAwsAccountForOrg: OTHER_TABLE,
  findTemplateForValidation: OTHER_TABLE,
  findTemplateVariables: OTHER_TABLE,
  findTemplateContent: OTHER_TABLE,
  listPublishedTemplates: OTHER_TABLE,

  listEmailLogs: MESSAGE_LOG,
  getEmailLogByMessageId: MESSAGE_LOG,

  fetchContactSubscriptions: SCOPED_IDS,
  insertContactEvent: SCOPED_CONTACT,
  insertContactEventsBatch: SCOPED_CONTACT,

  lockContactEmailStatus: LOADED_ID,
  updateContactDeliverability: LOADED_ID,
  clearContactSoftBounce: LOADED_ID,
  updateContactEngagement: LOADED_ID,
  updateBroadcastCounters: LOADED_ID,
  findWaitingExecutionsAllTenants: LOADED_ID,
  failExecutionOfMessage:
    "the id comes from a message tag; the execution must belong to the message's contact, or be in the given scope when the message has none",

  countContactsAllTenants: PLAN_LIMIT,
  countWorkflowsAllTenants: PLAN_LIMIT,
  listExistingSlugsAllTenants:
    "a slug is unique in the organization, so a tenant's workflow with that slug isn't a new one",
  listWorkflowStepsAllTenants: TEMPLATE_USE,
  countStartedBroadcastsAllTenants:
    "onboarding asks whether the organization has sent any",
  countBroadcastsPerTemplateAllTenants: TEMPLATE_USE,
  listStalledBroadcastsAllTenants:
    "a stalled broadcast is revived whoever owns it",
  listStuckPausedExecutionsAllTenants: STUCK_EXECUTION,
  listExpiredWaitingExecutionsAllTenants: STUCK_EXECUTION,
  countExpiredEventsAllTenants: EXPIRED_EVENT,
  deleteExpiredEventsAllTenants: EXPIRED_EVENT,
  listEnabledScheduleWorkflowsAllTenants:
    "it repairs the schedules of every organization",

  findExecutionAllTenants: EXECUTION_STATE,
  hasCompletedExecutionSince: EXECUTION_STATE,
  hasContactExecutionSince: EXECUTION_STATE,
  countUnfinishedExecutions:
    "reads only a count; the id comes from a job, or from a scoped lookup in the same request",
  countExecutionsByStatus: EXECUTION_STATE,
  findLatestUnfinishedExecution: EXECUTION_STATE,
  insertWorkflowExecution: EXECUTION_STATE,
  claimExecutionForStep: EXECUTION_STATE,
  claimWaitingExecution: EXECUTION_STATE,
  updateExecutionFields: EXECUTION_STATE,
  finishExecution: `${EXECUTION_STATE}. It knows no tenant, so it updates the workflow by its id and \`organizationId\` directly`,
  claimStepExecution: EXECUTION_STATE,
  updateStepExecution: EXECUTION_STATE,
  completeWaitStep: EXECUTION_STATE,
  findLatestCompletedStep: EXECUTION_STATE,

  encodeCursor: NO_QUERY,
  decodeCursor: NO_QUERY,
  hashContactValue: NO_QUERY,
  hashPhone: NO_QUERY,
  contactUniqueFieldForConstraint: NO_QUERY,
  contactUniqueViolationField: NO_QUERY,
  isContactTopicConflict: NO_QUERY,
  detectContactIdType: NO_QUERY,
  topicInScope: NO_QUERY,
  channelEligibilitySQL: NO_QUERY,
  describeBlocker: NO_QUERY,
  referencedTemplateIds: NO_QUERY,
};

const TENANT_TABLES = ["contact", "topic", "segment", "batch_send", "workflow"];

/** Every row of the tables in both organizations: id to content hash. */
async function readAllRows(
  client: DbOrTx,
  tables: string[]
): Promise<Map<string, string>> {
  const result = await client.execute<{ id: string; hash: string }>(
    sql.join(
      tables.map(
        (table) =>
          sql`select id, md5(t::text) as hash from ${sql.identifier(table)} t where organization_id in (${org1}, ${org2})`
      ),
      sql` union all `
    )
  );
  return new Map(result.rows.map((row) => [row.id, row.hash]));
}

function changedRows(before: Map<string, string>, after: Map<string, string>) {
  const existing = [...before.keys()].filter(
    (id) => after.get(id) !== before.get(id)
  );
  const added = [...after.keys()].filter((id) => !before.has(id));
  return [...existing.sort(), ...added.map(() => "new row")];
}

class Rollback extends Error {}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Runs `run` in a transaction and undoes everything it did. */
async function rolledBack<T>(
  run: (tx: Transaction) => Promise<T>
): Promise<T | undefined> {
  let result: T | undefined;
  try {
    await db.transaction(async (tx) => {
      result = await run(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) {
      throw error;
    }
  }
  return result;
}

/**
 * Runs one write, reads every row back, and undoes it. With `prepare`, the rows
 * before are read after it, so its own changes don't count.
 */
function runWrite(
  tables: string[],
  before: Map<string, string> | Prepare,
  write: (client: Transaction) => Promise<unknown>
) {
  return rolledBack(async (tx) => {
    let rowsBefore = before;
    if (typeof rowsBefore === "function") {
      await rowsBefore(tx);
      rowsBefore = await readAllRows(tx, tables);
    }
    const result = await write(tx);
    const after = await readAllRows(tx, tables);
    return { result, changed: changedRows(rowsBefore, after) };
  });
}

/** Runs one read, after `prepare` when the case has it. */
function runRead(
  prepare: Prepare | undefined,
  read: (client: DbOrTx) => Promise<unknown>
) {
  return prepare
    ? rolledBack(async (tx) => {
        await prepare(tx);
        return await read(tx);
      })
    : read(db);
}

beforeAll(async () => {
  await db.insert(organization).values(
    [org1, org2].map((id) => ({
      id,
      name: id,
      slug: id,
      createdAt: new Date(),
    }))
  );
  await db.insert(tenant).values([
    { id: tenantA, organizationId: org1, name: "a" },
    { id: tenantB, organizationId: org1, name: "b" },
  ]);
  for (const owner of OWNERS) {
    await insertRows(owner);
  }
});

afterAll(async () => {
  await db.delete(organization).where(inArray(organization.id, [org1, org2]));
});

describe("exported functions", () => {
  it("each have a case in one list, scoped or exempt", () => {
    const names = MODULES.flatMap((module) =>
      Object.entries(module)
        .filter(([, value]) => typeof value === "function")
        .map(([name]) => name)
    );
    const listed = [...Object.keys(scoped), ...Object.keys(exempt)];

    expect([
      ...names
        .filter((name) => !listed.includes(name))
        .map((n) => `${n} takes no tenant scope: add a case or a reason`),
      ...names
        .filter((name) => name in scoped && name in exempt)
        .map((n) => `${n} is in both lists`),
      ...listed
        .filter((name) => !names.includes(name))
        .map((n) => `${n} is listed but not exported`),
    ]).toEqual([]);
  });

  it.each(Object.entries(scoped))(
    "%s stays in its scope",
    async (_name, test) => {
      const actual: Record<string, unknown> = {};
      const expected: Record<string, unknown> = {};

      if ("read" in test) {
        for (const { label, scope, rows } of OWNERS) {
          actual[label] = await runRead(test.prepare, (client) =>
            test.read(scope, client)
          );
          expected[label] = test.returns(rows);
        }
        expect(actual).toEqual(expected);
        return;
      }

      const { prepare, call, finds, misses, changes, changesExecution } = test;
      const tables = changesExecution
        ? [...TENANT_TABLES, "workflow_execution"]
        : TENANT_TABLES;
      const before = changes && (prepare ?? (await readAllRows(db, tables)));
      for (const caller of OWNERS) {
        for (const owner of OWNERS) {
          const key = `${owner.label}'s row in scope ${caller.label}`;
          const matches = caller === owner;
          const run = (client: DbOrTx) =>
            call(owner.rows, caller.scope, client);
          const result = matches ? finds(owner.rows, owner.scope) : misses;
          if (before && changes) {
            actual[key] = await runWrite(tables, before, run);
            const changed = matches ? [changes(owner.rows)] : [];
            expected[key] = { result, changed };
          } else {
            actual[key] = await runRead(prepare, run);
            expected[key] = result;
          }
        }
      }
      expect(actual).toEqual(expected);
    },
    120_000
  );
});

/** Takes an id that a loaded row or a job names, and the organization of that row. */
type ByLoadedId = {
  prepare?: Prepare;
  call: (
    row: Rows,
    organizationId: string,
    tx: Transaction
  ) => Promise<unknown>;
  finds: (row: Rows, owner: TenantScope) => unknown;
  misses: unknown;
  changes?: (row: Rows) => string[];
};

/** Makes each scope's failed execution a completed one. */
const prepareCompleted: Prepare = (client) =>
  client
    .update(workflowExecution)
    .set({ status: "completed", completedAt: new Date() })
    .where(
      and(
        inArray(workflowExecution.organizationId, [org1, org2]),
        eq(workflowExecution.status, "failed")
      )
    );

const HOUR_MS = 60 * 60 * 1000;
const hourAgo = () => new Date(Date.now() - HOUR_MS);
const inAnHour = () => new Date(Date.now() + HOUR_MS);

const byLoadedId: Record<string, ByLoadedId> = {
  lockContactEmailStatus: {
    call: (row, organizationId, tx) =>
      contacts.lockContactEmailStatus(row.contactId, organizationId, tx),
    finds: (_row, { tenantId }) => ({ emailStatus: "active", tenantId }),
    misses: null,
  },
  // `onlyFrom` refuses the second contact, which is suppressed.
  updateContactDeliverability: {
    call: async (row, organizationId, tx) => {
      const bounce = (id: string) =>
        contacts.updateContactDeliverability(
          id,
          organizationId,
          { values: { emailStatus: "bounced" }, onlyFrom: ["active"] },
          tx
        );
      return [await bounce(row.contactId), await bounce(row.suppressedId)];
    },
    finds: () => [{ emailStatus: "bounced" }, null],
    misses: [null, null],
    changes: (row) => [row.contactId],
  },
  clearContactSoftBounce: {
    prepare: prepareSoftBounced,
    call: (row, organizationId, tx) =>
      contacts.clearContactSoftBounce(
        row.contactId,
        organizationId,
        new Date(),
        tx
      ),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => [row.contactId],
  },
  updateContactEngagement: {
    call: (row, organizationId, tx) =>
      contacts.updateContactEngagement(
        row.contactId,
        organizationId,
        { emailsOpened: sql`${contact.emailsOpened} + 1` },
        tx
      ),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => [row.contactId],
  },
  updateBroadcastCounters: {
    call: (row, organizationId, tx) =>
      broadcasts.updateBroadcastCounters(
        row.scheduledId,
        organizationId,
        { opened: sql`${batchSend.opened} + 1` },
        tx
      ),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => [row.scheduledId],
  },
  findWorkflowWithTenant: {
    call: async (row, organizationId, tx) => {
      const found = await workflows.findWorkflowWithTenant(
        row.workflowId,
        organizationId,
        tx
      );
      return found && [found.id, found.tenantId];
    },
    finds: (row, { tenantId }) => [row.workflowId, tenantId],
    misses: null,
  },
  findExecutionAllTenants: {
    call: async (row, organizationId, tx) =>
      idOf(
        await workflowExecutions.findExecutionAllTenants(
          row.executionId,
          organizationId,
          tx
        )
      ),
    finds: (row) => row.executionId,
    misses: null,
  },
  hasCompletedExecutionSince: {
    prepare: prepareCompleted,
    call: async (row, organizationId, tx) => {
      const has = (since: Date) =>
        workflowExecutions.hasCompletedExecutionSince(
          { workflowId: row.workflowId, contactId: row.suppressedId },
          organizationId,
          since,
          tx
        );
      return [await has(hourAgo()), await has(inAnHour())];
    },
    finds: () => [true, false],
    misses: [false, false],
  },
  hasContactExecutionSince: {
    call: async (row, organizationId, tx) => {
      const has = (since: Date) =>
        workflowExecutions.hasContactExecutionSince(
          row.suppressedId,
          organizationId,
          since,
          tx
        );
      return [await has(hourAgo()), await has(inAnHour())];
    },
    finds: () => [true, false],
    misses: [false, false],
  },
  // The fixture has one execution of each workflow under the other organization,
  // which is all that organization may count.
  countUnfinishedExecutions: {
    call: (row, organizationId, tx) =>
      workflowExecutions.countUnfinishedExecutions(
        row.workflowId,
        organizationId,
        tx
      ),
    finds: () => 2,
    misses: 1,
  },
  countExecutionsByStatus: {
    call: async (row, organizationId, tx) => {
      const counts = await workflowExecutions.countExecutionsByStatus(
        row.workflowId,
        organizationId,
        tx
      );
      return Object.fromEntries(
        counts.map(({ status, count }) => [status, count])
      );
    },
    finds: () => ({ active: 1, failed: 1, waiting: 1 }),
    misses: { waiting: 1 },
  },
  findLatestUnfinishedExecution: {
    call: (row, organizationId, tx) =>
      workflowExecutions.findLatestUnfinishedExecution(
        { workflowId: row.workflowId, contactId: row.suppressedId },
        organizationId,
        tx
      ),
    finds: (row) => ({ id: row.activeExecutionId, currentStepId: STEP }),
    misses: null,
  },
  // Each guarded update is also called on a row whose status it refuses.
  claimExecutionForStep: {
    call: async (row, organizationId, tx) => {
      const claim = async (id: string) =>
        idOf(
          await workflowExecutions.claimExecutionForStep(
            id,
            organizationId,
            "next-step",
            tx
          )
        );
      return [
        await claim(row.failedExecutionId),
        await claim(row.activeExecutionId),
      ];
    },
    finds: (row) => [null, row.activeExecutionId],
    misses: [null, null],
    changes: (row) => [row.activeExecutionId],
  },
  claimWaitingExecution: {
    call: async (row, organizationId, tx) => {
      const claim = async (id: string) =>
        idOf(
          await workflowExecutions.claimWaitingExecution(id, organizationId, tx)
        );
      return [await claim(row.activeExecutionId), await claim(row.executionId)];
    },
    finds: (row) => [null, row.executionId],
    misses: [null, null],
    changes: (row) => [row.executionId],
  },
  updateExecutionFields: {
    call: (row, organizationId, tx) =>
      workflowExecutions.updateExecutionFields(
        row.activeExecutionId,
        organizationId,
        { status: "paused" },
        tx
      ),
    finds: () => undefined,
    misses: undefined,
    changes: (row) => [row.activeExecutionId],
  },
  finishExecution: {
    call: async (row, organizationId, tx) => {
      const finish = (id: string) =>
        workflowExecutions.finishExecution(
          id,
          organizationId,
          { status: "completed" },
          tx
        );
      return [
        await finish(row.failedExecutionId),
        await finish(row.activeExecutionId),
      ];
    },
    finds: (row) => [null, row.workflowId],
    misses: [null, null],
    changes: (row) => [row.activeExecutionId, row.workflowId],
  },
};

describe("a function that takes the id of a loaded row", () => {
  it.each(Object.entries(byLoadedId))(
    "%s reaches the row in any tenant, and not with another organization",
    async (_name, { prepare, call, finds, misses, changes }) => {
      const tables = [...TENANT_TABLES, "workflow_execution"];
      const actual: Record<string, unknown> = {};
      const expected: Record<string, unknown> = {};
      for (const { label, scope, rows } of OWNERS) {
        const before = prepare ?? (await readAllRows(db, tables));
        const other = scope.organizationId === org1 ? org2 : org1;
        actual[label] = {
          right: await runWrite(tables, before, (tx) =>
            call(rows, scope.organizationId, tx)
          ),
          other: await runWrite(tables, before, (tx) => call(rows, other, tx)),
        };
        expected[label] = {
          right: {
            result: finds(rows, scope),
            changed: changes?.(rows).sort() ?? [],
          },
          other: { result: misses, changed: [] },
        };
      }
      expect(actual).toEqual(expected);
    },
    60_000
  );

  it("findWaitingExecutionsAllTenants returns each organization's own execution of the contact", async () => {
    const actual: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const { label, scope, rows } of OWNERS) {
      const list = async (organizationId: string) =>
        ids(
          await workflowExecutions.findWaitingExecutionsAllTenants(
            rows.contactId,
            organizationId,
            EVENT
          )
        );
      actual[label] = {
        right: await list(scope.organizationId),
        other: await list(scope.organizationId === org1 ? org2 : org1),
        none: await list("no-organization"),
      };
      expected[label] = {
        right: [rows.executionId],
        // The fixture has one execution of this contact under the other one.
        other: [rows.strayExecutionId],
        none: [],
      };
    }
    expect(actual).toEqual(expected);
  });
});

/** Answers for one organization, whatever the tenant of a row. */
type OfOrganization = {
  prepare?: Prepare;
  call: (organizationId: string, client: DbOrTx) => Promise<unknown>;
  /** `owners`: the organization itself and its tenants. */
  returns: (owners: Owner[]) => unknown;
};

/** Gives each scope's workflow its name as its slug. */
const prepareSlugs: Prepare = (client) =>
  client
    .update(workflow)
    .set({ slug: sql`${workflow.name}` })
    .where(inArray(workflow.organizationId, [org1, org2]));

const TEMPLATE = `template-${suffix}`;

/** Sends each scope's scheduled broadcast as an SMS. */
const prepareSms: Prepare = (client) =>
  client
    .update(batchSend)
    .set({ channel: "sms" })
    .where(
      and(
        inArray(batchSend.organizationId, [org1, org2]),
        eq(batchSend.status, "scheduled")
      )
    );

/**
 * Gives each scope's draft and its processing broadcast the same template, also
 * the ones of the other organization.
 */
const prepareTemplate: Prepare = async (client) => {
  await client.insert(template).values({
    id: TEMPLATE,
    organizationId: org1,
    name: "News",
    content: {},
  });
  await client
    .update(batchSend)
    .set({ emailTemplateId: TEMPLATE })
    .where(
      and(
        inArray(batchSend.organizationId, [org1, org2]),
        inArray(batchSend.status, ["draft", "processing"])
      )
    );
};

const ofOrganization: Record<string, OfOrganization> = {
  // The fixture has two contacts per scope.
  countContactsAllTenants: {
    call: contacts.countContactsAllTenants,
    returns: (owners) => 2 * owners.length,
  },
  countWorkflowsAllTenants: {
    call: workflows.countWorkflowsAllTenants,
    returns: (owners) => owners.length,
  },
  listExistingSlugsAllTenants: {
    prepare: prepareSlugs,
    call: async (organizationId, client) => {
      const list = async (slugs: string[]) => {
        const rows = await workflows.listExistingSlugsAllTenants(
          organizationId,
          slugs,
          client
        );
        return rows.map(({ slug }) => slug).sort();
      };
      return [
        await list(["another", ...OWNERS.map(({ rows }) => rows.name)]),
        await list(["another"]),
        await list([]),
      ];
    },
    returns: (owners) => [owners.map(({ rows }) => rows.name).sort(), [], []],
  },
  listWorkflowStepsAllTenants: {
    call: async (organizationId, client) => {
      const rows = await workflows.listWorkflowStepsAllTenants(
        organizationId,
        client
      );
      return rows.map(({ id, name, steps }) => [id, name, steps]).sort();
    },
    returns: (owners) =>
      owners.map(({ rows }) => [rows.workflowId, rows.name, []]).sort(),
  },
  // The fixture has a draft, a scheduled and a processing broadcast per scope.
  countStartedBroadcastsAllTenants: {
    prepare: prepareSms,
    call: async (organizationId, client) => {
      const started = (channel?: "email" | "sms") =>
        broadcasts.countStartedBroadcastsAllTenants(
          organizationId,
          channel,
          client
        );
      return [await started(), await started("email"), await started("sms")];
    },
    returns: ({ length }) => [2 * length, length, length],
  },
  countBroadcastsPerTemplateAllTenants: {
    prepare: prepareTemplate,
    call: async (organizationId, client) => {
      const rows = await broadcasts.countBroadcastsPerTemplateAllTenants(
        organizationId,
        client
      );
      return new Map(rows.map(({ templateId, count }) => [templateId, count]));
    },
    returns: ({ length }) =>
      new Map([
        [TEMPLATE, length],
        [null, length],
      ]),
  },
};

describe("a function that answers for the whole organization", () => {
  it.each(Object.entries(ofOrganization))(
    "%s sees the rows of the organization and its tenants, and no other's",
    async (_name, { prepare, call, returns }) => {
      const actual: Record<string, unknown> = {};
      const expected: Record<string, unknown> = {};
      for (const organizationId of [org1, org2]) {
        actual[organizationId] = await runRead(prepare, (client) =>
          call(organizationId, client)
        );
        expected[organizationId] = returns(
          OWNERS.filter(
            (owner) => owner.scope.organizationId === organizationId
          )
        );
      }
      expect(actual).toEqual(expected);
    }
  );
});

/** On the clock of the transaction, which is the one a job compares with. */
const minutesAgo = (minutes: number) =>
  sql`now() - make_interval(mins => ${minutes})`;

/**
 * A job over every organization. Its rows exist only in a transaction that is
 * rolled back, so no job in another test file picks them up.
 */
type Job = {
  /** Inserts rows of one owner. `id` names a row by its kind. */
  insert: (
    owner: Owner,
    id: (kind: string) => string,
    tx: Transaction
  ) => Promise<unknown>;
  /** Without `limit`, the function has none. */
  list: (tx: Transaction, limit: number) => Promise<{ id: string }[]>;
  limited: boolean;
  /** The kinds of row that the job picks up, whoever owns them. */
  finds: string[];
};

/** Executions of the owner's workflow with the owner's contact. */
const insertExecutions = (
  { scope, rows }: Owner,
  tx: Transaction,
  executions: Partial<PgInsertValue<typeof workflowExecution>>[]
) =>
  tx.insert(workflowExecution).values(
    executions.map((execution) => ({
      organizationId: scope.organizationId,
      workflowId: rows.workflowId,
      contactId: rows.contactId,
      allowReentry: true,
      ...execution,
    }))
  );

const jobs: Record<string, Job> = {
  listEnabledScheduleWorkflowsAllTenants: {
    insert: ({ scope }, id, tx) => {
      const row = (
        kind: string,
        overrides: Partial<PgInsertValue<typeof workflow>> = {}
      ) => ({
        ...scope,
        id: id(kind),
        name: kind,
        status: "enabled" as const,
        triggerType: "schedule" as const,
        updatedAt: minutesAgo(6),
        ...overrides,
      });
      return tx
        .insert(workflow)
        .values([
          row("due"),
          row("just changed", { updatedAt: minutesAgo(4) }),
          row("paused", { status: "paused" }),
          row("event", { triggerType: "event" }),
        ]);
    },
    list: (tx) => workflows.listEnabledScheduleWorkflowsAllTenants(tx),
    limited: false,
    finds: ["due"],
  },
  listStalledBroadcastsAllTenants: {
    insert: ({ scope }, id, tx) => {
      const row = (
        kind: string,
        overrides: Partial<PgInsertValue<typeof batchSend>>
      ) => ({
        ...scope,
        id: id(kind),
        name: kind,
        status: "processing" as const,
        ...overrides,
      });
      return tx.insert(batchSend).values([
        row("stalled", { lastChunkAt: minutesAgo(31) }),
        row("sending", { lastChunkAt: minutesAgo(29) }),
        row("lost pause", {
          pausedReason: "daily_quota",
          pausedAt: minutesAgo(46),
        }),
        row("pause", {
          pausedReason: "daily_quota",
          pausedAt: minutesAgo(44),
          lastChunkAt: minutesAgo(600),
        }),
        row("finished", {
          status: "completed",
          lastChunkAt: minutesAgo(600),
        }),
      ]);
    },
    list: (tx, limit) => broadcasts.listStalledBroadcastsAllTenants(limit, tx),
    limited: true,
    finds: ["lost pause", "stalled"],
  },
  listStuckPausedExecutionsAllTenants: {
    insert: (owner, id, tx) =>
      insertExecutions(owner, tx, [
        {
          id: id("stuck"),
          status: "paused",
          nextStepScheduledAt: minutesAgo(31),
        },
        {
          id: id("due"),
          status: "paused",
          nextStepScheduledAt: minutesAgo(29),
        },
        { id: id("without a time"), status: "paused" },
        {
          id: id("active"),
          status: "active",
          nextStepScheduledAt: minutesAgo(600),
        },
      ]),
    list: (tx, limit) =>
      workflowExecutions.listStuckPausedExecutionsAllTenants(limit, tx),
    limited: true,
    finds: ["stuck"],
  },
  listExpiredWaitingExecutionsAllTenants: {
    insert: (owner, id, tx) =>
      insertExecutions(owner, tx, [
        { id: id("expired"), status: "waiting", waitTimeoutAt: minutesAgo(6) },
        { id: id("due"), status: "waiting", waitTimeoutAt: minutesAgo(4) },
        { id: id("without a time"), status: "waiting" },
        { id: id("active"), status: "active", waitTimeoutAt: minutesAgo(600) },
      ]),
    list: (tx, limit) =>
      workflowExecutions.listExpiredWaitingExecutionsAllTenants(limit, tx),
    limited: true,
    finds: ["expired"],
  },
};

describe("a job over every organization", () => {
  it.each(Object.entries(jobs))(
    "%s finds the rows of every organization and tenant",
    async (_name, { insert, list, limited, finds }) => {
      const prefix = `job-${suffix}`;
      const idFor = (owner: Owner) => (kind: string) =>
        `${prefix}-${owner.label}-${kind}`;

      const found = await rolledBack(async (tx) => {
        for (const owner of OWNERS) {
          await insert(owner, idFor(owner), tx);
        }
        // Other rows in the database may be due too, so look only at these.
        const rows = await list(tx, 10_000);
        return {
          ids: ids(rows).filter((id) => id.startsWith(prefix)),
          limited: limited ? (await list(tx, 1)).length : undefined,
        };
      });

      expect(found).toEqual({
        ids: OWNERS.flatMap((owner) => finds.map(idFor(owner))).sort(),
        limited: limited ? 1 : undefined,
      });
    }
  );

  it("the cleanup counts and deletes the expired events of every organization and tenant", async () => {
    // Long before every other event in the database, so the count, the limit
    // and the delete see only the events of this test.
    const now = new Date("2001-01-01T00:00:00Z");
    const prefix = `job-${suffix}-event`;
    const idFor = (owner: Owner, kind: string) =>
      `${prefix}-${owner.label}-${kind}`;

    const result = await rolledBack(async (tx) => {
      await tx.insert(contactEvent).values(
        OWNERS.flatMap((owner) => {
          const event = (kind: string, expiresAt: Date | null) => ({
            id: idFor(owner, kind),
            organizationId: owner.scope.organizationId,
            contactId: owner.rows.contactId,
            eventName: kind,
            expiresAt,
          });
          return [
            event("expired", new Date("2000-01-01T00:00:00Z")),
            event("expires now", now),
            event("without an expiry", null),
          ];
        })
      );
      const remove = () => events.deleteExpiredEventsAllTenants(now, 3, tx);
      return {
        counted: await events.countExpiredEventsAllTenants(now, tx),
        deleted: [await remove(), await remove(), await remove()],
        left: ids(
          await tx
            .select({ id: contactEvent.id })
            .from(contactEvent)
            .where(like(contactEvent.id, `${prefix}-%`))
        ),
      };
    });

    expect(result).toEqual({
      counted: 4,
      deleted: [3, 1, 0],
      left: OWNERS.flatMap((owner) => [
        idFor(owner, "expires now"),
        idFor(owner, "without an expiry"),
      ]).sort(),
    });
  });
});

describe("findLatestCompletedStep", () => {
  const [own, a] = OWNERS as [Owner, Owner, Owner, Owner];

  const latest = (stepIdPattern?: string) =>
    rolledBack(async (tx) => {
      const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 12, minute));
      const step = (stepId: string, minute: number, overrides = {}) => ({
        executionId: own.rows.executionId,
        stepId,
        stepType: "send_email" as const,
        status: "completed" as const,
        idempotencyKey: `${suffix}-${stepId}`,
        completedAt: at(minute),
        ...overrides,
      });
      await tx.insert(workflowStepExecution).values([
        // Not in the order they completed.
        step("cart-send-1", 2),
        step("cart-send-0", 1),
        step("winback-send-0", 3),
        step("cart-send-2", 4, { status: "executing" }),
        step("cart-send-3", 5, { stepType: "send_sms" }),
        step("cart-send-4", 6, { executionId: a.rows.executionId }),
      ]);
      const found = await workflowExecutions.findLatestCompletedStep(
        own.rows.executionId,
        "send_email",
        stepIdPattern,
        tx
      );
      return found?.stepId ?? null;
    });

  it("returns the last completed step of the cascade group", async () => {
    expect(await latest("cart-send-%")).toBe("cart-send-1");
    expect(await latest("winback-send-%")).toBe("winback-send-0");
    expect(await latest("another-send-%")).toBeNull();
  });

  it("returns the last completed step of any group without a pattern", async () => {
    expect(await latest()).toBe("winback-send-0");
  });
});

describe("failExecutionOfMessage", () => {
  const [own, a, , second] = OWNERS as [Owner, Owner, Owner, Owner];

  /** Fails `target`'s waiting execution, and reads it and its counters back. */
  const fail = (contactId: string | null, target: Owner, scope: TenantScope) =>
    rolledBack(async (tx) => {
      const { organizationId } = target.scope;
      const isWorkflow = and(
        eq(workflow.id, target.rows.workflowId),
        eq(workflow.organizationId, organizationId)
      );
      await tx
        .update(workflow)
        .set({ activeExecutions: 3, failedExecutions: 5 })
        .where(isWorkflow);
      await workflowExecutions.failExecutionOfMessage(
        target.rows.executionId,
        { contactId, error: "Rendering failure" },
        scope,
        tx
      );
      const [execution] = await tx
        .select({
          status: workflowExecution.status,
          error: workflowExecution.error,
        })
        .from(workflowExecution)
        .where(
          and(
            eq(workflowExecution.id, target.rows.executionId),
            eq(workflowExecution.organizationId, organizationId)
          )
        );
      const [counters] = await tx
        .select({
          active: workflow.activeExecutions,
          failed: workflow.failedExecutions,
        })
        .from(workflow)
        .where(isWorkflow);
      return { ...execution, ...counters };
    });

  const failed = {
    status: "failed",
    error: "Rendering failure",
    active: 2,
    failed: 6,
  };
  const unchanged = { status: "waiting", error: null, active: 3, failed: 5 };

  it.each([
    {
      name: "a tenant's contact, its own execution",
      contactId: a.rows.contactId,
      target: a,
      result: failed,
    },
    {
      name: "a tenant's contact, an execution of the organization's contact",
      contactId: a.rows.contactId,
      target: own,
      result: unchanged,
    },
    {
      name: "no contact, an execution of the organization's contact",
      contactId: null,
      target: own,
      result: failed,
    },
    {
      name: "no contact, an execution of a tenant's contact",
      contactId: null,
      target: a,
      result: unchanged,
    },
  ])("message with $name", async ({ contactId, target, result }) => {
    expect(await fail(contactId, target, own.scope)).toEqual(result);
  });

  it("changes nothing with another organization", async () => {
    const { contactId } = own.rows;
    expect(await fail(contactId, own, own.scope)).toEqual(failed);
    expect(await fail(contactId, own, second.scope)).toEqual(unchanged);
    expect(await fail(null, own, second.scope)).toEqual(unchanged);
  });
});

describe("getContactTotals", () => {
  const totalsIn = async (timeZone: string) => {
    let queries = 0;
    const counting = new Proxy(db, {
      get(target, key) {
        queries += 1;
        return Reflect.get(target, key);
      },
    });
    const totals = await contacts
      .getContactTotals(ownScope(org1), { ...PERIOD, timeZone }, counting)
      .catch((error: unknown) => error);
    return { totals, queries };
  };

  it.each(["Mars/Olympus", "UTC' OR '1'='1", ""])(
    "throws for the time zone %o before it runs a query",
    async (timeZone) => {
      const { totals, queries } = await totalsIn(timeZone);

      expect(totals).toBeInstanceOf(RangeError);
      expect(queries).toBe(0);
    }
  );

  it("accepts an offset", async () => {
    const { totals, queries } = await totalsIn("+05:30");

    expect(totals).toMatchObject({ total: 2 });
    expect(queries).toBeGreaterThan(0);
  });
});

describe("topic filters", () => {
  it.each([
    { operator: "hasTopic", own: 1, foreign: 0 },
    { operator: "notHasTopic", own: 1, foreign: 2 },
  ] as const)(
    "$operator counts only the scope's contacts",
    async ({ operator, own, foreign }) => {
      const actual: Record<string, unknown> = {};
      const expected: Record<string, unknown> = {};
      for (const caller of OWNERS) {
        for (const owner of OWNERS) {
          const key = `${owner.label}'s topic in scope ${caller.label}`;
          const audience = await broadcasts.previewConditionAudience(
            caller.scope,
            "email",
            oneFilter({ field: "topics", operator, value: owner.rows.topicId })
          );
          actual[key] = audience?.matched;
          expected[key] = caller === owner ? own : foreign;
        }
      }
      expect(actual).toEqual(expected);
    }
  );
});

describe("a contact linked to another scope's topic", () => {
  // Added here and not in the fixture: a topic's counts follow its links, so
  // the link would change what the cases above expect.
  const links = OWNERS.map((owner, index) => ({
    contactId: owner.rows.contactId,
    topicId: OWNERS[(index + 1) % OWNERS.length]?.rows.topicId ?? "",
    status: "subscribed",
  }));

  const tenantC = crypto.randomUUID();
  const noTopics: TenantScope = { organizationId: org1, tenantId: tenantC };
  const noTopicsRows = rowsFor("no-topics", OWNERS.length + 1);

  beforeAll(async () => {
    await db.insert(contactTopic).values(links);
    await db
      .insert(tenant)
      .values({ id: tenantC, organizationId: org1, name: "c" });
    await db.insert(contact).values({
      ...noTopics,
      id: noTopicsRows.contactId,
      email: noTopicsRows.email,
      emailHash: noTopicsRows.emailHash,
    });
    await db.insert(contactTopic).values({
      contactId: noTopicsRows.contactId,
      topicId: OWNERS[0]?.rows.topicId ?? "",
      status: "subscribed",
    });
  });

  afterAll(async () => {
    await db
      .delete(contact)
      .where(
        and(
          eq(contact.id, noTopicsRows.contactId),
          eq(contact.organizationId, org1)
        )
      );
    for (const { contactId, topicId } of links) {
      await db
        .delete(contactTopic)
        .where(
          and(
            eq(contactTopic.contactId, contactId),
            eq(contactTopic.topicId, topicId)
          )
        );
    }
  });

  const topicReads: Record<
    string,
    (row: Rows, scope: TenantScope) => Promise<string[] | undefined>
  > = {
    findContact: async (row, scope) => {
      const found = await contacts.findContact(row.contactId, scope);
      return found?.topics.map((t) => t.topicName);
    },
    findContactWithRelations: async (row, scope) => {
      const found = await contacts.findContactWithRelations(
        row.contactId,
        scope
      );
      return found?.topics.map((t) => t.topic.name);
    },
    listContactTopics: async (row, scope) => {
      const found = await contactTopics.listContactTopics(row.contactId, scope);
      return found.map((t) => t.topicName);
    },
    listTopicStatuses: async (row, scope) => {
      const [found] = await contactTopics.listTopicStatuses(scope, [
        row.contactId,
      ]);
      return found?.topics.map(
        ({ topicId }) =>
          OWNERS.find(({ rows }) => rows.topicId === topicId)?.rows.name ??
          topicId
      );
    },
    listContactsForExport: async (row, scope) => {
      const found = await contacts.listContactsForExport(scope, {}, 50);
      return found.contacts
        .find((c) => c.id === row.contactId)
        ?.topics.map((t) => t.topic.name);
    },
    listContactsWithRelations: async (row, scope) => {
      const page = await contacts.listContactsWithRelations(scope, {}, PAGE);
      const found = page.contacts.find((c) => c.id === row.contactId);
      return found?.topics.map((t) => t.topic.name);
    },
  };

  it.each(Object.entries(topicReads))(
    "%s returns only the topics of its scope",
    async (_name, read) => {
      const actual: Record<string, unknown> = {};
      const expected: Record<string, unknown> = {};
      for (const { label, scope, rows } of OWNERS) {
        actual[label] = await read(rows, scope);
        expected[label] = [rows.name];
      }
      expect(actual).toEqual(expected);
    }
  );

  it.each(Object.entries(topicReads))(
    "%s returns the contact without topics when its scope has none",
    async (_name, read) => {
      expect(await read(noTopicsRows, noTopics)).toEqual([]);
    }
  );

  it("listContactTopics returns nothing for another scope's contact, though its topic is in the scope", async () => {
    const actual: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const { label, scope, rows } of OWNERS) {
      const linked = links.find((link) => link.topicId === rows.topicId);
      actual[label] = await contactTopics.listContactTopics(
        linked?.contactId ?? "",
        scope
      );
      expected[label] = [];
    }
    expect(actual).toEqual(expected);
  });

  /** Take a topic id and return its contacts. */
  const contactReads: Record<
    string,
    (
      topicId: string,
      scope: TenantScope
    ) => Promise<{ ids: string[]; total: number }>
  > = {
    listTopicSubscribers: async (topicId, scope) => {
      const { subscribers, total } = await contactTopics.listTopicSubscribers(
        topicId,
        scope,
        { ...PAGE, status: "subscribed" }
      );
      return { ids: subscribers.map((s) => s.contactId), total };
    },
    listContactsForExport: async (topicId, scope) => {
      const found = await contacts.listContactsForExport(
        scope,
        { topicId },
        50
      );
      return { ids: ids(found.contacts), total: found.total };
    },
    listContactsWithRelations: async (topicId, scope) => {
      const found = await contacts.listContactsWithRelations(
        scope,
        {},
        PAGE,
        topicId
      );
      return { ids: ids(found.contacts), total: found.total };
    },
  };

  it.each(Object.entries(contactReads))(
    "%s returns only subscribed links whose contact and topic are both in its scope",
    async (_name, read) => {
      const unsubscribed = OWNERS.map(({ rows }) => ({
        contactId: rows.suppressedId,
        topicId: rows.topicId,
        status: "unsubscribed",
      }));
      await db.insert(contactTopic).values(unsubscribed);

      const actual: Record<string, unknown> = {};
      const expected: Record<string, unknown> = {};
      for (const { label, scope, rows } of OWNERS) {
        const linked = links.find((link) => link.contactId === rows.contactId);
        actual[label] = {
          ownTopic: await read(rows.topicId, scope),
          linkedTopic: await read(linked?.topicId ?? "", scope),
        };
        expected[label] = {
          ownTopic: { ids: [rows.contactId], total: 1 },
          linkedTopic: { ids: [], total: 0 },
        };
      }
      for (const { contactId, topicId } of unsubscribed) {
        await db
          .delete(contactTopic)
          .where(
            and(
              eq(contactTopic.contactId, contactId),
              eq(contactTopic.topicId, topicId)
            )
          );
      }

      expect(actual).toEqual(expected);
    }
  );
});

describe("an execution whose contact is in another scope", () => {
  it("is listed with its workflow, without the contact, and not found by id", async () => {
    const strays = OWNERS.map(({ scope }, index) => ({
      id: crypto.randomUUID(),
      organizationId: scope.organizationId,
      workflowId: OWNERS[index]?.rows.workflowId ?? "",
      contactId: OWNERS[(index + 1) % OWNERS.length]?.rows.contactId ?? "",
      status: "completed" as const,
      context: { order: index },
      triggerData: { source: "test" },
    }));
    await db.insert(workflowExecution).values(strays);

    const actual: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const [index, { label, scope, rows }] of OWNERS.entries()) {
      const stray = strays[index];
      const list = await workflowExecutions.listWorkflowExecutions(
        rows.workflowId,
        scope,
        { ...PAGE, status: "completed" }
      );
      actual[label] = {
        listed: list.executions.map((e) => [
          e.id,
          e.contact,
          e.contactId,
          e.context,
          e.triggerData,
        ]),
        total: list.total,
        recent: (
          await workflowExecutions.listRecentWorkflowExecutions(scope, 50)
        )
          .filter((e) => e.id === stray?.id)
          .map((e) => [e.workflowName, e.contact]),
        byId: await workflowExecutions.findWorkflowExecution(
          stray?.id ?? "",
          scope
        ),
      };
      expected[label] = {
        listed: [
          [
            stray?.id,
            null,
            stray?.contactId,
            stray?.context,
            stray?.triggerData,
          ],
        ],
        total: 1,
        recent: [[rows.name, null]],
        byId: null,
      };
    }
    await db.delete(workflowExecution).where(
      inArray(
        workflowExecution.id,
        strays.map((stray) => stray.id)
      )
    );

    expect(actual).toEqual(expected);
  });
});

describe("tenant scope", () => {
  const toQuery = (scope: TenantScope) =>
    new PgDialect().sqlToQuery(inScope(contact, scope));

  it("keeps the organization's own rows with a case, not IS NULL", () => {
    expect(toQuery({ organizationId: "o", tenantId: null })).toMatchObject({
      sql: '("contact"."organization_id" = $1 and case when "contact"."tenant_id" is null then true else false end)',
      params: ["o"],
    });
  });

  it("matches the id for a tenant's rows", () => {
    expect(toQuery({ organizationId: "o", tenantId: "t" })).toMatchObject({
      sql: '("contact"."organization_id" = $1 and "contact"."tenant_id" = $2)',
      params: ["o", "t"],
    });
  });

  it.each([
    ["an empty tenant", { organizationId: "o", tenantId: "" }],
    ["an undefined tenant", { organizationId: "o", tenantId: undefined }],
    ["an empty organization", { organizationId: "", tenantId: null }],
  ])("throws on %s", (_, scope) => {
    expect(() => inScope(contact, scope as TenantScope)).toThrow(
      "A tenant scope needs"
    );
  });

  it("has two helpers for the organization's own rows", () => {
    const own = { organizationId: "o", tenantId: null };
    expect(ownScope("o")).toEqual(own);
    expect(ownScopeForNow("o")).toEqual(own);
  });
});
