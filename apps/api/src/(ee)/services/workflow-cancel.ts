/**
 * Workflow Execution Cancel Service
 *
 * Cancels active workflow executions, cleans up schedulers,
 * and adjusts workflow stats atomically.
 */

import {
  cancelUnfinishedExecution,
  db,
  findWorkflowExecution,
  type TenantScope,
  updateWorkflowFields,
  workflow,
} from "@wraps/db";
import { sql } from "drizzle-orm";

import { log } from "../../lib/logger";
import { deleteScheduledStep } from "../../services/workflow-queue";

const CANCELLABLE_STATUSES = new Set([
  "pending",
  "active",
  "paused",
  "waiting",
]);

type CancelResult = { success: true } | { success: false; error: string };

export async function cancelWorkflowExecution(params: {
  executionId: string;
  scope: TenantScope;
}): Promise<CancelResult> {
  const { executionId, scope } = params;

  const exec = await findWorkflowExecution(executionId, scope);

  if (!exec) {
    return { success: false, error: "Execution not found" };
  }

  if (!CANCELLABLE_STATUSES.has(exec.status)) {
    return {
      success: false,
      error: `Execution in "${exec.status}" status cannot be cancelled`,
    };
  }

  // Clean up any scheduled steps
  const cleanups: Promise<void>[] = [];
  if (exec.delaySchedulerName) {
    cleanups.push(
      deleteScheduledStep(exec.delaySchedulerName).catch((err) => {
        log.error("Failed to delete delay scheduler during cancel", err, {
          schedulerName: exec.delaySchedulerName,
        });
      })
    );
  }
  if (exec.waitTimeoutSchedulerName) {
    cleanups.push(
      deleteScheduledStep(exec.waitTimeoutSchedulerName).catch((err) => {
        log.error("Failed to delete timeout scheduler during cancel", err, {
          schedulerName: exec.waitTimeoutSchedulerName,
        });
      })
    );
  }
  await Promise.all(cleanups);

  // Atomically cancel execution and adjust workflow stats.
  // The update checks the status again to prevent double-cancel race.
  const claimed = await db.transaction(async (tx) => {
    const updated = await cancelUnfinishedExecution(executionId, scope, tx);

    if (!updated) {
      return false;
    }

    await updateWorkflowFields(
      exec.workflowId,
      scope,
      {
        activeExecutions: sql`GREATEST(0, ${workflow.activeExecutions} - 1)`,
      },
      tx
    );

    return true;
  });

  if (!claimed) {
    return {
      success: false,
      error: "Execution was already cancelled or is no longer active",
    };
  }

  log.info("Workflow execution cancelled", {
    executionId: exec.id,
    workflowId: exec.workflowId,
    previousStatus: exec.status,
  });

  return { success: true };
}
