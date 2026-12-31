import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  like,
  lt,
  notInArray,
  sql,
} from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { db } from "../index";
import { contact } from "../schema/contacts";
import {
  type NewWorkflowExecution,
  type NewWorkflowStepExecution,
  type WorkflowExecutionStatus,
  type WorkflowStepExecutionRecord,
  workflow,
  workflowExecution,
  workflowStepExecution,
} from "../schema/workflows";
import { contactInScope, inScope, type TenantScope } from "../tenant-scope";
import type { DbClient } from "./contacts";
import type { WorkflowExecutionRecord } from "./events";

type DrizzleTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

const UNFINISHED = [
  "pending",
  "active",
  "paused",
  "waiting",
] as const satisfies WorkflowExecutionStatus[];

const ENDED = [
  "cancelled",
  "completed",
  "failed",
] as const satisfies WorkflowExecutionStatus[];

/** One execution by id. Its scope is its contact's. */
const executionInScope = (id: string, scope: TenantScope) =>
  and(
    eq(workflowExecution.id, id),
    eq(workflowExecution.organizationId, scope.organizationId),
    contactInScope(workflowExecution.contactId, scope)
  );

export async function findWorkflowExecution(
  id: string,
  scope: TenantScope
): Promise<WorkflowExecutionRecord | null> {
  // biome-ignore lint/plugin: executionInScope adds eq(workflowExecution.organizationId, ...).
  const [row] = await db
    .select()
    .from(workflowExecution)
    .where(executionInScope(id, scope))
    .limit(1);
  return row ?? null;
}

/** One execution with its contact, its workflow's name and its steps in order. */
export async function findWorkflowExecutionWithSteps(
  id: string,
  scope: TenantScope
) {
  // `contactInScope` doesn't work in a `db.query` where, so check the scope first.
  if (!(await findWorkflowExecution(id, scope))) {
    return null;
  }

  const execution = await db.query.workflowExecution.findFirst({
    where: and(
      eq(workflowExecution.id, id),
      eq(workflowExecution.organizationId, scope.organizationId)
    ),
    with: {
      contact: {
        columns: { id: true, email: true, firstName: true, lastName: true },
      },
      workflow: { columns: { name: true } },
      stepExecutions: { orderBy: [asc(workflowStepExecution.startedAt)] },
    },
  });
  return execution ?? null;
}

/**
 * Whether the one workflow a query is about is in the scope. The condition names
 * no column of the execution, so Postgres checks it once per query, not once per
 * execution. Use it next to `workflow_id = workflowId`, with the same id.
 */
function oneWorkflowInScope(workflowId: string, scope: TenantScope) {
  return sql`exists (select 1 from ${workflow} where ${workflow.id} = ${workflowId} and ${inScope(workflow, scope)})`;
}

/**
 * One page of a workflow's executions, newest first, each with its contact, and
 * how many match.
 *
 * The scope condition is on the workflow and names no column of the execution,
 * so Postgres evaluates it once. `contactInScope` would look up one contact per
 * execution, and a workflow can have hundreds of thousands. The join is by
 * contact id alone, because a scope condition in it lets Postgres read every
 * contact of the scope for each execution when it has no statistics. The scope of
 * the contact is a selected column instead: an execution whose contact is in
 * another scope is listed with `contact: null`.
 */
export async function listWorkflowExecutions(
  workflowId: string,
  scope: TenantScope,
  options: { page: number; pageSize: number; status?: WorkflowExecutionStatus }
) {
  const { page, pageSize, status } = options;
  const where = and(
    eq(workflowExecution.workflowId, workflowId),
    eq(workflowExecution.organizationId, scope.organizationId),
    status ? eq(workflowExecution.status, status) : undefined,
    oneWorkflowInScope(workflowId, scope)
  );

  // biome-ignore lint/plugin: `where`, built above, always has eq(workflowExecution.organizationId, ...); the plugin cannot trace it through the variable.
  const [totalResult] = await db
    .select({ count: count() })
    .from(workflowExecution)
    .where(where);

  // biome-ignore lint/plugin: `where`, built above, always has eq(workflowExecution.organizationId, ...).
  const rows = await db
    .select({
      execution: workflowExecution,
      contact: {
        id: contact.id,
        email: contact.email,
        firstName: contact.firstName,
        lastName: contact.lastName,
      },
      contactIsInScope: sql<boolean | null>`${inScope(contact, scope)}`,
    })
    .from(workflowExecution)
    .leftJoin(contact, eq(workflowExecution.contactId, contact.id))
    .where(where)
    .orderBy(desc(workflowExecution.startedAt))
    .limit(pageSize)
    .offset((page - 1) * pageSize);

  return {
    executions: rows.map((row) => ({
      ...row.execution,
      contact: row.contactIsInScope === true ? row.contact : null,
    })),
    total: totalResult?.count ?? 0,
  };
}

/** The executions of one workflow whose steps are counted or listed. */
const executionsOfWorkflow = (workflowId: string, scope: TenantScope) =>
  and(
    eq(workflowExecution.workflowId, workflowId),
    eq(workflowExecution.organizationId, scope.organizationId),
    oneWorkflowInScope(workflowId, scope)
  );

/**
 * How often the workflow's executions reached each step, by outcome and branch.
 * The scope condition is on the workflow and names no column of the execution,
 * so Postgres evaluates it once, as in `listWorkflowExecutions`: a workflow can
 * have hundreds of thousands of executions, each with several steps.
 */
export async function countStepsOfWorkflow(
  workflowId: string,
  scope: TenantScope,
  dbClient: DbClient = db
) {
  return dbClient
    .select({
      stepId: workflowStepExecution.stepId,
      stepType: workflowStepExecution.stepType,
      totalCount: count(),
      completedCount: count(
        sql`CASE WHEN ${workflowStepExecution.status} = 'completed' THEN 1 END`
      ),
      failedCount: count(
        sql`CASE WHEN ${workflowStepExecution.status} = 'failed' THEN 1 END`
      ),
      skippedCount: count(
        sql`CASE WHEN ${workflowStepExecution.status} = 'skipped' THEN 1 END`
      ),
      yesBranchCount: count(
        sql`CASE WHEN ${workflowStepExecution.branch} = 'yes' THEN 1 END`
      ),
      noBranchCount: count(
        sql`CASE WHEN ${workflowStepExecution.branch} = 'no' THEN 1 END`
      ),
    })
    .from(workflowStepExecution)
    .innerJoin(
      workflowExecution,
      eq(workflowStepExecution.executionId, workflowExecution.id)
    )
    .where(executionsOfWorkflow(workflowId, scope))
    .groupBy(workflowStepExecution.stepId, workflowStepExecution.stepType);
}

/**
 * The message each of these steps sent, one row per execution that has one. The
 * scope condition is evaluated once, as in `countStepsOfWorkflow`.
 */
export async function listStepMessageIds(
  workflowId: string,
  scope: TenantScope,
  stepIds: string[],
  dbClient: DbClient = db
) {
  return dbClient
    .select({
      stepId: workflowStepExecution.stepId,
      messageId: sql<string>`${workflowStepExecution.result}->>'messageId'`,
    })
    .from(workflowStepExecution)
    .innerJoin(
      workflowExecution,
      eq(workflowStepExecution.executionId, workflowExecution.id)
    )
    .where(
      and(
        executionsOfWorkflow(workflowId, scope),
        inArray(workflowStepExecution.stepId, stepIds),
        sql`${workflowStepExecution.result}->>'messageId' IS NOT NULL`
      )
    );
}

/**
 * The newest executions of the scope's workflows, at most `limit`, each with its
 * workflow's name and its contact, without a count.
 *
 * The scope's workflow ids are read first, in a `case` that Postgres can't turn
 * into a join, because with missing or old statistics a join looked up a workflow
 * for each of the organization's executions. The workflow and the contact are
 * joined to the chosen rows only, by id. As in `listWorkflowExecutions`, the
 * contact's scope is a selected column: one in another scope comes back as
 * `contact: null`.
 */
export async function listRecentWorkflowExecutions(
  scope: TenantScope,
  limit: number,
  dbClient: DbClient = db
) {
  const recent = dbClient
    .select({
      id: workflowExecution.id,
      status: workflowExecution.status,
      createdAt: workflowExecution.createdAt,
      workflowId: workflowExecution.workflowId,
      contactId: workflowExecution.contactId,
    })
    .from(workflowExecution)
    .where(
      and(
        eq(workflowExecution.organizationId, scope.organizationId),
        sql`case when ${workflowExecution.workflowId} in (select ${workflow.id} from ${workflow} where ${inScope(workflow, scope)}) then true else false end`
      )
    )
    .orderBy(desc(workflowExecution.createdAt))
    .limit(limit)
    .as("recent");

  const rows = await dbClient
    .select({
      id: recent.id,
      status: recent.status,
      createdAt: recent.createdAt,
      workflowName: workflow.name,
      contactEmail: contact.email,
      contactFirstName: contact.firstName,
      contactIsInScope: sql<boolean | null>`${inScope(contact, scope)}`,
    })
    .from(recent)
    .innerJoin(workflow, eq(recent.workflowId, workflow.id))
    .leftJoin(contact, eq(recent.contactId, contact.id))
    .orderBy(desc(recent.createdAt));

  return rows.map(
    ({ contactEmail, contactFirstName, contactIsInScope, ...execution }) => ({
      ...execution,
      contact:
        contactIsInScope === true
          ? { email: contactEmail, firstName: contactFirstName }
          : null,
    })
  );
}

/**
 * The contact's runs of every workflow, newest first, each with its workflow's
 * name and trigger. Nothing for a contact outside the scope.
 *
 * A run's scope is its contact's. The scope of the workflow it names isn't
 * checked, because a run only starts with a contact of the workflow's scope.
 */
export async function listContactWorkflowExecutions(
  contactId: string,
  scope: TenantScope,
  limit: number,
  dbClient: DbClient = db
) {
  return dbClient
    .select({
      id: workflowExecution.id,
      workflowId: workflowExecution.workflowId,
      workflowName: workflow.name,
      status: workflowExecution.status,
      triggerType: workflow.triggerType,
      triggerConfig: workflow.triggerConfig,
      triggerData: workflowExecution.triggerData,
      startedAt: workflowExecution.startedAt,
      completedAt: workflowExecution.completedAt,
      createdAt: workflowExecution.createdAt,
    })
    .from(workflowExecution)
    .innerJoin(workflow, eq(workflowExecution.workflowId, workflow.id))
    .where(
      and(
        eq(workflowExecution.contactId, contactId),
        eq(workflowExecution.organizationId, scope.organizationId),
        contactInScope(contactId, scope)
      )
    )
    .orderBy(desc(workflowExecution.createdAt))
    .limit(limit);
}

/**
 * Makes a failed execution active again at `stepId` and counts the retry.
 * Returns false when it is no longer failed, so of two racing retries one wins.
 */
export async function claimFailedExecutionForRetry(
  id: string,
  scope: TenantScope,
  stepId: string,
  dbClient: DbClient = db
): Promise<boolean> {
  // biome-ignore lint/plugin: executionInScope adds eq(workflowExecution.organizationId, ...).
  const rows = await dbClient
    .update(workflowExecution)
    .set({
      status: "active",
      currentStepId: stepId,
      error: null,
      errorStepId: null,
      completedAt: null,
      retryCount: sql`${workflowExecution.retryCount} + 1`,
      updatedAt: new Date(),
    })
    .where(
      and(executionInScope(id, scope), eq(workflowExecution.status, "failed"))
    )
    .returning({ id: workflowExecution.id });
  return rows.length > 0;
}

/**
 * Undoes `claimFailedExecutionForRetry` when its step could not be queued.
 * Returns false when the execution has moved on from that step since.
 */
export async function rollBackExecutionRetry(
  id: string,
  scope: TenantScope,
  failure: { stepId: string; error: string },
  dbClient: DbClient = db
): Promise<boolean> {
  // biome-ignore lint/plugin: executionInScope adds eq(workflowExecution.organizationId, ...).
  const rows = await dbClient
    .update(workflowExecution)
    .set({
      status: "failed",
      error: failure.error,
      errorStepId: failure.stepId,
      completedAt: new Date(),
      retryCount: sql`GREATEST(0, ${workflowExecution.retryCount} - 1)`,
      updatedAt: new Date(),
    })
    .where(
      and(
        executionInScope(id, scope),
        eq(workflowExecution.status, "active"),
        eq(workflowExecution.currentStepId, failure.stepId),
        isNull(workflowExecution.errorStepId)
      )
    )
    .returning({ id: workflowExecution.id });
  return rows.length > 0;
}

/**
 * Cancels an execution that has not ended. Returns false when it has, so of two
 * racing cancels one wins.
 */
export async function cancelUnfinishedExecution(
  id: string,
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<boolean> {
  // biome-ignore lint/plugin: executionInScope adds eq(workflowExecution.organizationId, ...).
  const rows = await dbClient
    .update(workflowExecution)
    .set({
      status: "cancelled",
      completedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        executionInScope(id, scope),
        inArray(workflowExecution.status, UNFINISHED)
      )
    )
    .returning({ id: workflowExecution.id });
  return rows.length > 0;
}

/**
 * Whether the one contact a query is about is in the scope. The condition names
 * no column of the execution, so Postgres checks it once per query, not once per
 * execution. Use it next to `contact_id = contactId`, with the same id.
 */
function oneContactInScope(contactId: string, scope: TenantScope) {
  return sql`exists (select 1 from ${contact} where ${contact.id} = ${contactId} and ${inScope(contact, scope)})`;
}

/** The contact's executions of these workflows that have not ended. */
export async function listUnfinishedExecutionsOfContact(
  contactId: string,
  workflowIds: string[],
  scope: TenantScope,
  dbClient: DbClient = db
) {
  if (workflowIds.length === 0) return [];
  return dbClient
    .select({
      id: workflowExecution.id,
      workflowId: workflowExecution.workflowId,
      delaySchedulerName: workflowExecution.delaySchedulerName,
      waitTimeoutSchedulerName: workflowExecution.waitTimeoutSchedulerName,
    })
    .from(workflowExecution)
    .where(
      and(
        eq(workflowExecution.organizationId, scope.organizationId),
        eq(workflowExecution.contactId, contactId),
        oneContactInScope(contactId, scope),
        inArray(workflowExecution.workflowId, workflowIds),
        inArray(workflowExecution.status, UNFINISHED)
      )
    );
}

/** Cancels these executions of the contact, whatever their status. */
export async function cancelExecutionsOfContact(
  contactId: string,
  ids: string[],
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<void> {
  if (ids.length === 0) return;
  await dbClient
    .update(workflowExecution)
    .set({
      status: "cancelled",
      completedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        inArray(workflowExecution.id, ids),
        eq(workflowExecution.organizationId, scope.organizationId),
        eq(workflowExecution.contactId, contactId),
        oneContactInScope(contactId, scope)
      )
    );
}

/**
 * All tenants: the executions of the one contact the id names that wait for
 * this event, whatever its tenant. Only for an id from a message row of the
 * organization, or from a scoped lookup in the same request, never for an id a
 * request names. `findWaitingExecutions` is the one that takes a scope.
 */
export async function findWaitingExecutionsAllTenants(
  contactId: string,
  organizationId: string,
  waitingForEvent: string,
  dbClient: DbClient = db
): Promise<WorkflowExecutionRecord[]> {
  return dbClient
    .select()
    .from(workflowExecution)
    .where(
      and(
        eq(workflowExecution.organizationId, organizationId),
        eq(workflowExecution.contactId, contactId),
        eq(workflowExecution.status, "waiting"),
        eq(workflowExecution.waitingForEvent, waitingForEvent)
      )
    );
}

/**
 * Fails the execution that a message names in its tags, and moves its
 * workflow's counters.
 *
 * All tenants: the sender writes the tag, so the id alone proves nothing. The
 * execution must belong to the contact of the message row, or to a contact in
 * `scope` when the row has none. An execution that has ended stays as it is.
 */
export async function failExecutionOfMessage(
  id: string,
  message: { contactId: string | null; error: string },
  scope: TenantScope,
  tx: DrizzleTransaction
): Promise<void> {
  const [execution] = await tx
    .update(workflowExecution)
    .set({
      status: "failed",
      error: message.error,
      completedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(workflowExecution.id, id),
        eq(workflowExecution.organizationId, scope.organizationId),
        message.contactId
          ? eq(workflowExecution.contactId, message.contactId)
          : contactInScope(workflowExecution.contactId, scope),
        inArray(workflowExecution.status, ["active", "paused", "waiting"])
      )
    )
    .returning({ workflowId: workflowExecution.workflowId });
  if (!execution) return;

  await tx
    .update(workflow)
    .set({
      activeExecutions: sql`GREATEST(0, ${workflow.activeExecutions} - 1)`,
      failedExecutions: sql`${workflow.failedExecutions} + 1`,
    })
    .where(
      and(
        eq(workflow.id, execution.workflowId),
        eq(workflow.organizationId, scope.organizationId)
      )
    );
}

// ═══════════════════════════════════════════════════════════════════════════
// THE WORKFLOW WORKERS: EXECUTIONS
//
// All tenants: these functions change or read only an execution's own state and
// the counters of its workflow, and take the organization but no scope. The ids
// come from a queue job or from a row the worker loaded, never from a request;
// `countUnfinishedExecutions` also takes one that a request found in its scope.
// The worker checks the contact in the workflow's scope when an execution
// starts and before each step.
// ═══════════════════════════════════════════════════════════════════════════

export async function findExecutionAllTenants(
  id: string,
  organizationId: string,
  dbClient: DbClient = db
): Promise<WorkflowExecutionRecord | null> {
  const [row] = await dbClient
    .select()
    .from(workflowExecution)
    .where(
      and(
        eq(workflowExecution.id, id),
        eq(workflowExecution.organizationId, organizationId)
      )
    )
    .limit(1);
  return row ?? null;
}

/** Whether the contact completed an execution of the workflow after `since`. */
export async function hasCompletedExecutionSince(
  execution: { workflowId: string; contactId: string },
  organizationId: string,
  since: Date,
  dbClient: DbClient = db
): Promise<boolean> {
  const row = await dbClient.query.workflowExecution.findFirst({
    columns: { id: true },
    where: and(
      eq(workflowExecution.workflowId, execution.workflowId),
      eq(workflowExecution.contactId, execution.contactId),
      eq(workflowExecution.organizationId, organizationId),
      eq(workflowExecution.status, "completed"),
      gt(workflowExecution.completedAt, since)
    ),
  });
  return row != null;
}

/** Whether an execution of any workflow was created for the contact after `since`. */
export async function hasContactExecutionSince(
  contactId: string,
  organizationId: string,
  since: Date,
  dbClient: DbClient = db
): Promise<boolean> {
  const row = await dbClient.query.workflowExecution.findFirst({
    columns: { id: true },
    where: and(
      eq(workflowExecution.organizationId, organizationId),
      eq(workflowExecution.contactId, contactId),
      gt(workflowExecution.createdAt, since)
    ),
  });
  return row != null;
}

/**
 * How many executions of the workflow have not ended. Not only for the workers:
 * the id comes from a job, or from a scoped lookup in the same request.
 */
export async function countUnfinishedExecutions(
  workflowId: string,
  organizationId: string,
  dbClient: DbClient = db
): Promise<number> {
  const [row] = await dbClient
    .select({ count: sql<number>`count(*)::int` })
    .from(workflowExecution)
    .where(
      and(
        eq(workflowExecution.workflowId, workflowId),
        eq(workflowExecution.organizationId, organizationId),
        inArray(workflowExecution.status, UNFINISHED)
      )
    );
  return row?.count ?? 0;
}

/** How many executions the workflow has in each status it has any in. */
export async function countExecutionsByStatus(
  workflowId: string,
  organizationId: string,
  dbClient: DbClient = db
): Promise<{ status: WorkflowExecutionStatus; count: number }[]> {
  return dbClient
    .select({
      status: workflowExecution.status,
      count: sql<number>`count(*)::int`,
    })
    .from(workflowExecution)
    .where(
      and(
        eq(workflowExecution.workflowId, workflowId),
        eq(workflowExecution.organizationId, organizationId)
      )
    )
    .groupBy(workflowExecution.status);
}

/** The contact's newest execution of the workflow that has not ended. */
export async function findLatestUnfinishedExecution(
  execution: { workflowId: string; contactId: string },
  organizationId: string,
  dbClient: DbClient = db
): Promise<Pick<WorkflowExecutionRecord, "id" | "currentStepId"> | null> {
  const [row] = await dbClient
    .select({
      id: workflowExecution.id,
      currentStepId: workflowExecution.currentStepId,
    })
    .from(workflowExecution)
    .where(
      and(
        eq(workflowExecution.workflowId, execution.workflowId),
        eq(workflowExecution.contactId, execution.contactId),
        eq(workflowExecution.organizationId, organizationId),
        inArray(workflowExecution.status, UNFINISHED)
      )
    )
    .orderBy(desc(workflowExecution.createdAt))
    .limit(1);
  return row ?? null;
}

/**
 * Returns null when the contact already has an unfinished execution of a
 * workflow without re-entry: a partial unique index refuses the second one, so
 * of two racing starts one wins.
 */
export async function insertWorkflowExecution(
  data: NewWorkflowExecution,
  dbClient: DbClient = db
): Promise<WorkflowExecutionRecord | null> {
  const [row] = await dbClient
    .insert(workflowExecution)
    .values(data)
    .onConflictDoNothing()
    .returning();
  return row ?? null;
}

/**
 * Makes an execution that has not ended active at `stepId`. Returns null when
 * it has, so a late or repeated job can't start it again.
 */
export async function claimExecutionForStep(
  id: string,
  organizationId: string,
  stepId: string,
  dbClient: DbClient = db
): Promise<WorkflowExecutionRecord | null> {
  const [row] = await dbClient
    .update(workflowExecution)
    .set({ currentStepId: stepId, status: "active", updatedAt: new Date() })
    .where(
      and(
        eq(workflowExecution.id, id),
        eq(workflowExecution.organizationId, organizationId),
        notInArray(workflowExecution.status, ENDED)
      )
    )
    .returning();
  return row ?? null;
}

/**
 * Makes a waiting execution active again. Returns null when it no longer waits,
 * so of an event and a timeout that race to resume it one wins.
 */
export async function claimWaitingExecution(
  id: string,
  organizationId: string,
  dbClient: DbClient = db
): Promise<WorkflowExecutionRecord | null> {
  const [row] = await dbClient
    .update(workflowExecution)
    .set({
      status: "active",
      waitingForEvent: null,
      waitTimeoutAt: null,
      // Keep waitTimeoutSchedulerName so RETURNING gives the caller the schedule
      // to cancel. A stale name on an active execution is harmless.
      delaySchedulerName: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(workflowExecution.id, id),
        eq(workflowExecution.organizationId, organizationId),
        eq(workflowExecution.status, "waiting")
      )
    )
    .returning();
  return row ?? null;
}

export type WorkflowExecutionUpdate = Omit<
  PgUpdateSetSource<typeof workflowExecution>,
  "id" | "organizationId" | "workflowId" | "contactId"
>;

/** Sets `fields`, whatever the execution's status. */
export async function updateExecutionFields(
  id: string,
  organizationId: string,
  fields: WorkflowExecutionUpdate,
  dbClient: DbClient = db
): Promise<void> {
  await dbClient
    .update(workflowExecution)
    .set(fields)
    .where(
      and(
        eq(workflowExecution.id, id),
        eq(workflowExecution.organizationId, organizationId)
      )
    );
}

export type ExecutionOutcome =
  | { status: "completed" }
  | { status: "failed"; error: string; errorStepId: string };

/**
 * Ends an execution and moves its workflow's counters. Returns the workflow's
 * id, or null when the execution had already ended: then nothing changes, so a
 * repeated job doesn't count twice.
 *
 * The caller knows no tenant here, so the workflow is updated by the id on the
 * execution's row and the organization, and not with `updateWorkflowFields`.
 */
export async function finishExecution(
  id: string,
  organizationId: string,
  outcome: ExecutionOutcome,
  tx: DrizzleTransaction
): Promise<string | null> {
  const [execution] = await tx
    .update(workflowExecution)
    .set({ ...outcome, completedAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(workflowExecution.id, id),
        eq(workflowExecution.organizationId, organizationId),
        notInArray(workflowExecution.status, ENDED)
      )
    )
    .returning({ workflowId: workflowExecution.workflowId });
  if (!execution) return null;

  await tx
    .update(workflow)
    .set({
      activeExecutions: sql`GREATEST(0, ${workflow.activeExecutions} - 1)`,
      ...(outcome.status === "completed"
        ? { completedExecutions: sql`${workflow.completedExecutions} + 1` }
        : { failedExecutions: sql`${workflow.failedExecutions} + 1` }),
    })
    .where(
      and(
        eq(workflow.id, execution.workflowId),
        eq(workflow.organizationId, organizationId)
      )
    );
  return execution.workflowId;
}

/**
 * The paused executions whose next step was due more than 30 minutes ago, at
 * most `limit`, in no order.
 *
 * All tenants: a stuck execution is failed whoever its contact belongs to.
 */
export async function listStuckPausedExecutionsAllTenants(
  limit: number,
  dbClient: DbClient = db
) {
  // biome-ignore lint/plugin: a stuck execution is failed whoever its contact belongs to.
  return dbClient
    .select({
      id: workflowExecution.id,
      organizationId: workflowExecution.organizationId,
      currentStepId: workflowExecution.currentStepId,
      nextStepScheduledAt: workflowExecution.nextStepScheduledAt,
    })
    .from(workflowExecution)
    .where(
      and(
        eq(workflowExecution.status, "paused"),
        isNotNull(workflowExecution.nextStepScheduledAt),
        lt(
          workflowExecution.nextStepScheduledAt,
          sql`NOW() - INTERVAL '30 minutes'`
        )
      )
    )
    .limit(limit);
}

/**
 * The waiting executions whose wait timed out more than 5 minutes ago, at most
 * `limit`, in no order.
 *
 * All tenants: a stuck execution is failed whoever its contact belongs to.
 */
export async function listExpiredWaitingExecutionsAllTenants(
  limit: number,
  dbClient: DbClient = db
) {
  // biome-ignore lint/plugin: a stuck execution is failed whoever its contact belongs to.
  return dbClient
    .select({
      id: workflowExecution.id,
      organizationId: workflowExecution.organizationId,
      currentStepId: workflowExecution.currentStepId,
      waitTimeoutAt: workflowExecution.waitTimeoutAt,
    })
    .from(workflowExecution)
    .where(
      and(
        eq(workflowExecution.status, "waiting"),
        isNotNull(workflowExecution.waitTimeoutAt),
        lt(workflowExecution.waitTimeoutAt, sql`NOW() - INTERVAL '5 minutes'`)
      )
    )
    .limit(limit);
}

// ═══════════════════════════════════════════════════════════════════════════
// THE WORKFLOW WORKERS: STEP EXECUTIONS
//
// `workflow_step_execution` has no `organization_id`. Each function takes the id
// of an execution that the worker loaded or claimed with its organization, or
// the id of a step execution that `claimStepExecution` returned for one.
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Starts a step of an execution of the organization. Returns null when the step
 * is completed, or is being executed and started less than `timeoutMinutes` ago:
 * a failed or abandoned attempt can start again, and nothing is sent twice.
 */
export async function claimStepExecution(
  step: Pick<NewWorkflowStepExecution, "executionId" | "stepId" | "stepType">,
  timeoutMinutes: number,
  dbClient: DbClient = db
): Promise<WorkflowStepExecutionRecord | null> {
  const [row] = await dbClient
    .insert(workflowStepExecution)
    .values({
      ...step,
      status: "executing",
      idempotencyKey: `${step.executionId}-${step.stepId}`,
      startedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: workflowStepExecution.idempotencyKey,
      set: {
        status: sql`'executing'`,
        startedAt: sql`${new Date().toISOString()}::timestamp`,
        error: null,
        completedAt: null,
      },
      setWhere: sql`${workflowStepExecution.status} NOT IN ('executing', 'completed') OR (${workflowStepExecution.status} = 'executing' AND ${workflowStepExecution.startedAt} < NOW() - INTERVAL '${sql.raw(String(timeoutMinutes))} minutes')`,
    })
    .returning();
  return row ?? null;
}

export type StepExecutionUpdate = Omit<
  PgUpdateSetSource<typeof workflowStepExecution>,
  "id" | "executionId" | "stepId" | "idempotencyKey"
>;

/** `id` is of a row that `claimStepExecution` returned. */
export async function updateStepExecution(
  id: string,
  fields: StepExecutionUpdate,
  dbClient: DbClient = db
): Promise<void> {
  // biome-ignore lint/plugin: the table has no organization_id; the id is of a step that claimStepExecution started for an execution of the organization.
  await dbClient
    .update(workflowStepExecution)
    .set(fields)
    .where(eq(workflowStepExecution.id, id));
}

/**
 * Completes a step with the branch that ended its wait. `executionId` is of an
 * execution that `claimWaitingExecution` returned.
 */
export async function completeWaitStep(
  executionId: string,
  stepId: string,
  branch: string,
  dbClient: DbClient = db
): Promise<void> {
  // biome-ignore lint/plugin: the table has no organization_id; claimWaitingExecution found the execution by its organization.
  await dbClient
    .update(workflowStepExecution)
    .set({ status: "completed", branch, completedAt: new Date() })
    .where(
      and(
        eq(workflowStepExecution.executionId, executionId),
        eq(workflowStepExecution.stepId, stepId)
      )
    );
}

/**
 * The last step of this type that the execution completed. `stepIdPattern` is a
 * `LIKE` pattern for the step's id. `executionId` is of an execution the worker
 * loaded with its organization.
 */
export async function findLatestCompletedStep(
  executionId: string,
  stepType: NewWorkflowStepExecution["stepType"],
  stepIdPattern?: string,
  dbClient: DbClient = db
): Promise<WorkflowStepExecutionRecord | null> {
  const [row] = await dbClient
    .select()
    .from(workflowStepExecution)
    .where(
      and(
        eq(workflowStepExecution.executionId, executionId),
        eq(workflowStepExecution.stepType, stepType),
        eq(workflowStepExecution.status, "completed"),
        stepIdPattern === undefined
          ? undefined
          : like(workflowStepExecution.stepId, stepIdPattern)
      )
    )
    .orderBy(desc(workflowStepExecution.completedAt))
    .limit(1);
  return row ?? null;
}
