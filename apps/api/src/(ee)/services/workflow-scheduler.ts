/**
 * Workflow Scheduler Service
 *
 * Manages one-time EventBridge Schedules for schedule-triggered workflows.
 * Uses croner to compute the next run time from a cron expression, then
 * creates a one-time at() schedule that fires at that exact moment.
 * When the schedule fires, the processor chains the next one.
 */

import {
  CreateScheduleCommand,
  DeleteScheduleCommand,
  GetScheduleCommand,
  SchedulerClient,
  UpdateScheduleCommand,
} from "@aws-sdk/client-scheduler";
import { db, eq, type TriggerConfig, workflow } from "@wraps/db";
import { Cron } from "croner";
import { and, lt, sql } from "drizzle-orm";

import { awsDefaults } from "../../lib/aws-defaults";
import { log } from "../../lib/logger";
import {
  formatScheduleExpression,
  type WorkflowJob,
} from "../../services/workflow-queue";

const scheduler = new SchedulerClient(awsDefaults);

const WORKFLOW_QUEUE_ARN = process.env.WORKFLOW_QUEUE_ARN;
const SCHEDULE_GROUP = process.env.SCHEDULER_GROUP_NAME || "wraps-workflows";
const SCHEDULER_ROLE_ARN = process.env.SCHEDULER_ROLE_ARN;
const IS_PRODUCTION = process.env.NODE_ENV === "production";

/**
 * The schedule name for a workflow. One pending schedule per workflow; every
 * org shares one group, so the name carries the full workflow id (a UUID,
 * 51 chars in all).
 */
function getScheduleName(workflowId: string): string {
  return `wraps-wf-sched-${workflowId}`;
}

/**
 * The earlier name for a workflow's schedule: the first 8 characters of the id.
 * Two workflows can share it, so only the retire path reads it, and it acts
 * only on a schedule whose target names this workflow and org.
 *
 * Remove this, retireLegacySchedule and the reconcile legacy branch once no
 * schedule in the group has a name of this shape (`wraps-wf-sched-` plus 8
 * characters).
 */
function legacyWorkflowScheduleName(workflowId: string): string {
  return `wraps-wf-sched-${workflowId.slice(0, 8)}`;
}

function isNotFound(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "ResourceNotFoundException" ||
      error.message.includes("ResourceNotFoundException"))
  );
}

type LegacySchedule = "absent" | "other-target" | "this-workflow";

/**
 * Whether the legacy-named schedule exists and targets this workflow in this
 * org. Throws on anything but NotFound, so callers never act on a guess.
 */
async function findLegacySchedule(
  workflowId: string,
  organizationId: string
): Promise<LegacySchedule> {
  let input: string | undefined;
  try {
    const schedule = await scheduler.send(
      new GetScheduleCommand({
        Name: legacyWorkflowScheduleName(workflowId),
        GroupName: SCHEDULE_GROUP,
      })
    );
    input = schedule.Target?.Input;
  } catch (error) {
    if (isNotFound(error)) {
      return "absent";
    }
    throw error;
  }

  let target: Partial<Extract<WorkflowJob, { type: "schedule-trigger" }>>;
  try {
    target = JSON.parse(input ?? "");
  } catch {
    return "other-target";
  }
  return target?.workflowId === workflowId &&
    target?.organizationId === organizationId
    ? "this-workflow"
    : "other-target";
}

/**
 * Delete the legacy-named schedule if, and only if, its target names this
 * workflow and org. Returns true when one was deleted. Throws on anything
 * but NotFound: callers then create nothing, so the two names never both
 * fire.
 */
async function retireLegacySchedule(
  workflowId: string,
  organizationId: string
): Promise<boolean> {
  const scheduleName = legacyWorkflowScheduleName(workflowId);
  const legacy = await findLegacySchedule(workflowId, organizationId);
  if (legacy === "other-target") {
    log.info("Scheduler: legacy-named schedule targets another workflow", {
      scheduleName,
      workflowId,
    });
  }
  if (legacy !== "this-workflow") {
    return false;
  }

  try {
    await scheduler.send(
      new DeleteScheduleCommand({
        Name: scheduleName,
        GroupName: SCHEDULE_GROUP,
      })
    );
  } catch (error) {
    if (isNotFound(error)) {
      return false;
    }
    throw error;
  }
  log.info("Scheduler: retired legacy schedule", { scheduleName, workflowId });
  return true;
}

type ScheduleParams = {
  workflowId: string;
  organizationId: string;
  cronExpression: string;
  timezone?: string;
};

/**
 * How a create treats a legacy-named schedule for the same workflow:
 * - `strict` (API paths): retire it first; if that fails with anything but
 *   NotFound, create nothing and throw.
 * - `best-effort` (the processor's chain and the DLQ repair): try to retire it,
 *   report a failure, and create the next schedule anyway. Nothing re-runs a
 *   chain that failed to create, so a failed cleanup must not stop it.
 */
export type LegacyRetire = "strict" | "best-effort";

/**
 * Create the next one-time EventBridge Schedule for a schedule-triggered workflow.
 *
 * Uses croner to compute nextRun() from the cron expression + timezone,
 * retires a legacy-named schedule for this workflow (see LegacyRetire), then
 * creates an at() schedule targeting the workflow SQS queue.
 */
export function createNextWorkflowSchedule(
  params: ScheduleParams,
  options: { legacyRetire?: LegacyRetire } = {}
): Promise<string | null> {
  return createSchedule(params, {
    retireLegacy: options.legacyRetire ?? "strict",
  });
}

async function createSchedule(
  params: ScheduleParams,
  options: { retireLegacy: LegacyRetire | false }
): Promise<string | null> {
  const { workflowId, organizationId, cronExpression, timezone } = params;

  // Compute next run time
  const cron = new Cron(cronExpression, {
    timezone: timezone || "UTC",
  });

  const nextRun = cron.nextRun();

  if (!nextRun) {
    log.warn("Scheduler: no future run time, chain ends", {
      workflowId,
      cronExpression,
    });
    return null;
  }

  const scheduleName = getScheduleName(workflowId);

  if (!(SCHEDULER_ROLE_ARN && WORKFLOW_QUEUE_ARN)) {
    if (IS_PRODUCTION) {
      throw new Error(
        "EventBridge Scheduler not configured for workflow schedules"
      );
    }
    log.warn("Scheduler: skipping schedule creation, config not set", {
      workflowId,
      nextRun: nextRun.toISOString(),
    });
    return scheduleName;
  }

  if (options.retireLegacy === "strict") {
    await retireLegacySchedule(workflowId, organizationId);
  } else if (options.retireLegacy === "best-effort") {
    try {
      await retireLegacySchedule(workflowId, organizationId);
    } catch (error) {
      log.error(
        "Scheduler: legacy schedule retire failed, creating anyway",
        error,
        { workflowId, organizationId }
      );
    }
  }

  const scheduleExpression = formatScheduleExpression(nextRun);

  log.info("Scheduler: creating schedule", {
    scheduleName,
    workflowId,
    nextRun: nextRun.toISOString(),
  });

  await scheduler.send(
    new CreateScheduleCommand({
      Name: scheduleName,
      GroupName: SCHEDULE_GROUP,
      ScheduleExpression: scheduleExpression,
      ScheduleExpressionTimezone: "UTC",
      FlexibleTimeWindow: { Mode: "OFF" },
      ActionAfterCompletion: "DELETE",
      Target: {
        Arn: WORKFLOW_QUEUE_ARN,
        RoleArn: SCHEDULER_ROLE_ARN,
        Input: JSON.stringify({
          type: "schedule-trigger",
          workflowId,
          organizationId,
        } satisfies WorkflowJob),
      },
    })
  );

  return scheduleName;
}

/**
 * Delete the pending schedule for a workflow, and a legacy-named one that
 * targets it. Handles ResourceNotFoundException gracefully (schedule may have
 * already fired).
 */
export async function deleteWorkflowSchedule(
  workflowId: string,
  organizationId: string
): Promise<void> {
  const scheduleName = getScheduleName(workflowId);

  if (!SCHEDULER_ROLE_ARN) {
    if (!IS_PRODUCTION) {
      log.warn("Scheduler: skipping schedule deletion, config not set");
      return;
    }
    return;
  }

  try {
    await scheduler.send(
      new DeleteScheduleCommand({
        Name: scheduleName,
        GroupName: SCHEDULE_GROUP,
      })
    );
    log.info("Scheduler: deleted schedule", { scheduleName, workflowId });
  } catch (error: unknown) {
    // NotFound: the schedule already fired and auto-deleted, or never existed.
    if (!isNotFound(error)) {
      throw error;
    }
  }

  // After the current schedule, so a failed legacy lookup never leaves it
  // pending.
  await retireLegacySchedule(workflowId, organizationId);
}

/**
 * Atomically update the cron expression for a pending workflow schedule.
 *
 * Uses UpdateScheduleCommand instead of delete+create to avoid the race window
 * where no schedule exists between the two operations.
 */
export async function updateWorkflowSchedule(params: {
  workflowId: string;
  organizationId: string;
  cronExpression: string;
  timezone?: string;
}): Promise<string | null> {
  const { workflowId, organizationId, cronExpression, timezone } = params;

  const cron = new Cron(cronExpression, { timezone: timezone || "UTC" });
  const nextRun = cron.nextRun();

  if (!nextRun) {
    log.warn("Scheduler: no future run time, schedule not updated", {
      workflowId,
      cronExpression,
    });
    return null;
  }

  const scheduleName = getScheduleName(workflowId);

  if (!(SCHEDULER_ROLE_ARN && WORKFLOW_QUEUE_ARN)) {
    if (IS_PRODUCTION) {
      throw new Error(
        "EventBridge Scheduler not configured for workflow schedules"
      );
    }
    log.warn("Scheduler: skipping schedule update, config not set", {
      workflowId,
      nextRun: nextRun.toISOString(),
    });
    return scheduleName;
  }

  await retireLegacySchedule(workflowId, organizationId);

  const scheduleExpression = formatScheduleExpression(nextRun);

  log.info("Scheduler: updating schedule", {
    scheduleName,
    workflowId,
    nextRun: nextRun.toISOString(),
  });

  try {
    await scheduler.send(
      new UpdateScheduleCommand({
        Name: scheduleName,
        GroupName: SCHEDULE_GROUP,
        ScheduleExpression: scheduleExpression,
        ScheduleExpressionTimezone: "UTC",
        FlexibleTimeWindow: { Mode: "OFF" },
        ActionAfterCompletion: "DELETE",
        Target: {
          Arn: WORKFLOW_QUEUE_ARN,
          RoleArn: SCHEDULER_ROLE_ARN,
          Input: JSON.stringify({
            type: "schedule-trigger",
            workflowId,
            organizationId,
          } satisfies WorkflowJob),
        },
      })
    );
  } catch (error) {
    if (isNotFound(error)) {
      // Schedule fired and self-deleted (ActionAfterCompletion=DELETE) before the
      // update arrived. Fall back to creating the next schedule from scratch;
      // the legacy name was retired above.
      log.warn("Scheduler: schedule not found for update, recreating", {
        scheduleName,
        workflowId,
      });
      return createSchedule(params, { retireLegacy: false });
    }
    throw error;
  }

  return scheduleName;
}

/**
 * Check one workflow's chain and repair it if broken. Returns the action taken:
 * - `healthy`: the schedule exists.
 * - `legacy_retired`: the schedule exists, and a legacy-named schedule for the
 *   same workflow was deleted so the two never both fire.
 * - `legacy_pending`: only a legacy-named schedule for this workflow exists.
 *   It fires once more and chains onto the new name, so nothing is created.
 * - `repaired`: neither exists, so the next schedule was created.
 * - `repair_failed`: creating it failed.
 * Throws when a schedule can't be read (reported as `check_failed`).
 */
async function reconcileOne(
  wf: { id: string; organizationId: string },
  cronExpression: string,
  timezone: string | undefined
): Promise<{ action: string; error?: string }> {
  try {
    await scheduler.send(
      new GetScheduleCommand({
        Name: getScheduleName(wf.id),
        GroupName: SCHEDULE_GROUP,
      })
    );
    const retired = await retireLegacySchedule(wf.id, wf.organizationId);
    return { action: retired ? "legacy_retired" : "healthy" };
  } catch (error: unknown) {
    if (!isNotFound(error)) {
      throw error;
    }
  }

  const legacy = await findLegacySchedule(wf.id, wf.organizationId);
  if (legacy === "this-workflow") {
    return { action: "legacy_pending" };
  }

  try {
    await createSchedule(
      {
        workflowId: wf.id,
        organizationId: wf.organizationId,
        cronExpression,
        timezone,
      },
      { retireLegacy: false }
    );
    log.info("Reconciliation: repaired broken chain", { workflowId: wf.id });
    return { action: "repaired" };
  } catch (repairError) {
    return {
      action: "repair_failed",
      error:
        repairError instanceof Error
          ? repairError.message
          : String(repairError),
    };
  }
}

/**
 * Reconcile schedule chains for all enabled scheduled workflows.
 *
 * Checks EventBridge for each workflow's expected schedule. If missing
 * (ResourceNotFoundException), re-creates the next schedule to repair the chain.
 */
export async function reconcileScheduleChains(): Promise<{
  checked: number;
  repaired: number;
  errors: number;
  details: Array<{ workflowId: string; action: string; error?: string }>;
}> {
  const details: Array<{
    workflowId: string;
    action: string;
    error?: string;
  }> = [];

  if (!(SCHEDULER_ROLE_ARN && WORKFLOW_QUEUE_ARN)) {
    if (!IS_PRODUCTION) {
      log.warn("Reconciliation: skipping, scheduler not configured");
      return { checked: 0, repaired: 0, errors: 0, details };
    }
    throw new Error(
      "EventBridge Scheduler not configured for workflow schedules"
    );
  }

  // All tenants: it repairs the schedules of every organization.
  // biome-ignore lint/plugin: privileged system Lambda; reconciles EventBridge schedules for all orgs' scheduled workflows by design.
  const workflows = await db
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
        // Skip recently-updated workflows to avoid racing with in-flight enable/disable operations
        lt(workflow.updatedAt, sql`NOW() - INTERVAL '5 minutes'`)
      )
    );

  let repaired = 0;
  let errors = 0;

  for (const wf of workflows) {
    const config = wf.triggerConfig as TriggerConfig;
    if (!config.schedule) {
      continue;
    }

    let outcome: { action: string; error?: string };
    try {
      outcome = await reconcileOne(wf, config.schedule, config.timezone);
    } catch (error: unknown) {
      outcome = {
        action: "check_failed",
        error: error instanceof Error ? error.message : String(error),
      };
    }
    details.push({ workflowId: wf.id, ...outcome });
    if (outcome.action === "repaired") {
      repaired++;
    } else if (outcome.error !== undefined) {
      errors++;
    }
  }

  log.info("Reconciliation: complete", {
    checked: workflows.length,
    repaired,
    errors,
    legacy: details.filter((d) => d.action.startsWith("legacy_")).length,
  });

  return { checked: workflows.length, repaired, errors, details };
}
