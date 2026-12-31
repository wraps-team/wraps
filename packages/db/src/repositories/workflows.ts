import { and, count, desc, eq, ilike, inArray, lt, or, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";
import { db, escapeIlike } from "../index";
import { workflow } from "../schema/workflows";
import { inScope, type TenantScope } from "../tenant-scope";
import type { DbClient } from "./contacts";

export type WorkflowRecord = typeof workflow.$inferSelect;
export type WorkflowInsert = typeof workflow.$inferInsert & {
  tenantId: string | null;
};
export type WorkflowUpdate = Omit<
  PgUpdateSetSource<typeof workflow>,
  "id" | "organizationId" | "tenantId"
> & {
  /** An update never moves a row to another tenant. */
  tenantId?: never;
};

const WITH_CREATOR = {
  createdByUser: { columns: { id: true, name: true, email: true } },
} as const;

/** One page of the scope's workflows, last updated first, and how many match. */
export async function listWorkflowsWithCreator(
  scope: TenantScope,
  options: {
    page: number;
    pageSize: number;
    search?: string;
    status?: WorkflowRecord["status"];
  }
) {
  const { page, pageSize, search, status } = options;
  const where = and(
    inScope(workflow, scope),
    search ? ilike(workflow.name, `%${escapeIlike(search)}%`) : undefined,
    status ? eq(workflow.status, status) : undefined
  );

  // biome-ignore lint/plugin: the first term of `where`, built above, is inScope(workflow, scope); the plugin cannot trace it through the variable.
  const [totalResult] = await db
    .select({ count: count() })
    .from(workflow)
    .where(where);

  // biome-ignore lint/plugin: the first term of `where`, built above, is inScope(workflow, scope).
  const workflows = await db.query.workflow.findMany({
    where,
    with: WITH_CREATOR,
    orderBy: [desc(workflow.updatedAt)],
    limit: pageSize,
    offset: (page - 1) * pageSize,
  });

  return { workflows, total: totalResult?.count ?? 0 };
}

/** The scope's workflows whose name or description contains the term, at most `limit`, in no order. */
export async function searchWorkflows(
  scope: TenantScope,
  term: string,
  limit: number,
  dbClient: DbClient = db
) {
  const pattern = `%${escapeIlike(term)}%`;
  return dbClient
    .select({
      id: workflow.id,
      name: workflow.name,
      description: workflow.description,
      status: workflow.status,
    })
    .from(workflow)
    .where(
      and(
        inScope(workflow, scope),
        or(ilike(workflow.name, pattern), ilike(workflow.description, pattern))
      )
    )
    .limit(limit);
}

export function findWorkflowWithCreator(id: string, scope: TenantScope) {
  return db.query.workflow.findFirst({
    where: and(eq(workflow.id, id), inScope(workflow, scope)),
    with: WITH_CREATOR,
  });
}

export async function findWorkflow(
  id: string,
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<WorkflowRecord | null> {
  const [row] = await dbClient
    .select()
    .from(workflow)
    .where(and(eq(workflow.id, id), inScope(workflow, scope)))
    .limit(1);
  return row ?? null;
}

/**
 * All tenants: finds the workflow whatever tenant it belongs to, and returns
 * its row with that tenant, so the caller can build the scope for every later
 * query. Only for an id from a queue job or an execution, never for an id from
 * a request.
 */
export async function findWorkflowWithTenant(
  id: string,
  organizationId: string,
  dbClient: DbClient = db
): Promise<WorkflowRecord | null> {
  const [row] = await dbClient
    .select()
    .from(workflow)
    .where(
      and(eq(workflow.id, id), eq(workflow.organizationId, organizationId))
    )
    .limit(1);
  return row ?? null;
}

export async function workflowExists(
  id: string,
  scope: TenantScope
): Promise<boolean> {
  const [row] = await db
    .select({ id: workflow.id })
    .from(workflow)
    .where(and(eq(workflow.id, id), inScope(workflow, scope)))
    .limit(1);
  return row !== undefined;
}

/** The scope's workflows that were pushed from the CLI, with their source. */
export function listPushedWorkflows(scope: TenantScope) {
  return db
    .select({
      id: workflow.id,
      slug: workflow.slug,
      name: workflow.name,
      description: workflow.description,
      sourceTs: workflow.sourceTs,
      sourceHash: workflow.sourceHash,
      status: workflow.status,
      triggerType: workflow.triggerType,
      triggerConfig: workflow.triggerConfig,
      steps: workflow.steps,
      transitions: workflow.transitions,
      updatedAt: workflow.updatedAt,
      lastEditedFrom: workflow.lastEditedFrom,
    })
    .from(workflow)
    .where(and(inScope(workflow, scope), eq(workflow.pushedFromCli, true)));
}

/** What starts a workflow, with the value its trigger must name. */
export type WorkflowTrigger =
  | { type: "event"; eventName: string }
  | {
      type:
        | "contact_created"
        | "contact_updated"
        | "segment_entry"
        | "segment_exit";
    }
  | { type: "topic_subscribed" | "topic_unsubscribed"; topicId: string };

function triggerMatches(trigger: WorkflowTrigger) {
  const type = eq(workflow.triggerType, trigger.type);
  if ("eventName" in trigger) {
    return and(
      type,
      sql`${workflow.triggerConfig}->>'eventName' = ${trigger.eventName}`
    );
  }
  if ("topicId" in trigger) {
    return and(
      type,
      sql`${workflow.triggerConfig}->>'topicId' = ${trigger.topicId}`
    );
  }
  return type;
}

const TRIGGERED_WORKFLOW = {
  id: workflow.id,
  triggerConfig: workflow.triggerConfig,
};

/** The scope's enabled workflows that `trigger` starts. */
export async function listEnabledWorkflowsForTrigger(
  scope: TenantScope,
  trigger: WorkflowTrigger,
  dbClient: DbClient = db
) {
  return dbClient
    .select(TRIGGERED_WORKFLOW)
    .from(workflow)
    .where(
      and(
        inScope(workflow, scope),
        eq(workflow.status, "enabled"),
        triggerMatches(trigger)
      )
    );
}

/** The scope's enabled workflows that entering or leaving a segment starts. */
export async function listEnabledSegmentWorkflows(
  scope: TenantScope,
  dbClient: DbClient = db
) {
  return dbClient
    .select(TRIGGERED_WORKFLOW)
    .from(workflow)
    .where(
      and(
        inScope(workflow, scope),
        eq(workflow.status, "enabled"),
        inArray(workflow.triggerType, ["segment_entry", "segment_exit"])
      )
    );
}

/**
 * The scope's workflows that a subscription to the topic starts, whatever their
 * status: unsubscribing cancels the executions of a paused workflow too.
 */
export async function listTopicSubscribedWorkflows(
  topicId: string,
  scope: TenantScope,
  dbClient: DbClient = db
) {
  return dbClient
    .select({ id: workflow.id })
    .from(workflow)
    .where(
      and(
        inScope(workflow, scope),
        triggerMatches({ type: "topic_subscribed", topicId })
      )
    );
}

/**
 * All tenants: a slug is unique in the organization, so the caller has to see a
 * tenant's row. It returns that row's tenant, and the caller must check it
 * before it writes.
 */
export async function findWorkflowBySlugAllTenants(
  organizationId: string,
  slug: string,
  dbClient: DbClient = db
) {
  const [row] = await dbClient
    .select({
      id: workflow.id,
      tenantId: workflow.tenantId,
      lastEditedFrom: workflow.lastEditedFrom,
      updatedAt: workflow.updatedAt,
      status: workflow.status,
      awsAccountId: workflow.awsAccountId,
      triggerType: workflow.triggerType,
      triggerConfig: workflow.triggerConfig,
    })
    .from(workflow)
    .where(
      and(eq(workflow.organizationId, organizationId), eq(workflow.slug, slug))
    )
    .limit(1);
  return row ?? null;
}

/** A client that can only select, for a caller that has no more than that. */
type SelectClient = Pick<typeof db, "select">;

/**
 * All tenants: the plan limit counts every row of the organization, and
 * onboarding asks whether the organization has any.
 */
export async function countWorkflowsAllTenants(
  organizationId: string,
  dbClient: SelectClient = db
): Promise<number> {
  const [row] = await dbClient
    .select({ count: count() })
    .from(workflow)
    .where(eq(workflow.organizationId, organizationId));
  return row?.count ?? 0;
}

/**
 * All tenants: a slug is unique in the organization, so a tenant's workflow with
 * that slug isn't a new one. Returns the ones of `slugs` that a workflow has.
 */
export async function listExistingSlugsAllTenants(
  organizationId: string,
  slugs: string[],
  dbClient: SelectClient = db
) {
  if (slugs.length === 0) return [];
  return dbClient
    .select({ slug: workflow.slug })
    .from(workflow)
    .where(
      and(
        eq(workflow.organizationId, organizationId),
        inArray(workflow.slug, slugs)
      )
    );
}

/**
 * All tenants: a template belongs to the organization, so a tenant's workflow
 * counts as use. In no order.
 */
export async function listWorkflowStepsAllTenants(
  organizationId: string,
  dbClient: DbClient = db
) {
  return dbClient.query.workflow.findMany({
    where: eq(workflow.organizationId, organizationId),
    columns: { id: true, name: true, steps: true },
  });
}

/**
 * All tenants: it repairs the schedules of every organization. Leaves out a
 * workflow that changed in the last five minutes, because someone may be
 * enabling or disabling it now.
 */
export async function listEnabledScheduleWorkflowsAllTenants(
  dbClient: DbClient = db
) {
  // biome-ignore lint/plugin: it repairs the schedules of every organization.
  return dbClient
    .select({
      id: workflow.id,
      organizationId: workflow.organizationId,
      triggerConfig: workflow.triggerConfig,
    })
    .from(workflow)
    .where(
      and(
        eq(workflow.status, "enabled"),
        eq(workflow.triggerType, "schedule"),
        lt(workflow.updatedAt, sql`NOW() - INTERVAL '5 minutes'`)
      )
    );
}

export async function insertWorkflow(
  data: WorkflowInsert,
  dbClient: DbClient = db
): Promise<void> {
  await dbClient.insert(workflow).values(data);
}

/** Sets `fields` and nothing else: `updatedAt` stays unless the caller sets it. */
export async function updateWorkflowFields(
  id: string,
  scope: TenantScope,
  fields: WorkflowUpdate,
  dbClient: DbClient = db
): Promise<void> {
  await dbClient
    .update(workflow)
    .set(fields)
    .where(and(eq(workflow.id, id), inScope(workflow, scope)));
}

/** Its executions go with it (`workflow_execution` cascades). */
export async function deleteWorkflow(
  id: string,
  scope: TenantScope,
  dbClient: DbClient = db
): Promise<void> {
  await dbClient
    .delete(workflow)
    .where(and(eq(workflow.id, id), inScope(workflow, scope)));
}
