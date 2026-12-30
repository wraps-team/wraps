import { and, asc, count, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db } from "../index";
import { contact } from "../schema/contacts";
import {
  type WorkflowExecutionStatus,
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
    sql`exists (select 1 from ${workflow} where ${workflow.id} = ${workflowId} and ${inScope(workflow, scope)})`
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
