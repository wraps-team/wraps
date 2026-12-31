/**
 * Workflow DLQ Consumer
 *
 * Processes messages that failed 3 SQS retries and landed in the dead-letter
 * queue. Marks affected workflow executions as "failed" in the database so
 * they are visible in the dashboard instead of silently expiring.
 *
 * IMPORTANT: This handler must never throw. A throw from a DLQ consumer
 * causes pointless SQS retries with no DLQ-of-DLQ to catch them.
 */

// Initialize Sentry before all other imports
import "../../lib/sentry";

import { captureException, wrapHandler } from "@sentry/aws-serverless";
import {
  db,
  findExecutionAllTenants,
  findLatestUnfinishedExecution,
  findWorkflowWithTenant,
  finishExecution,
  type TriggerConfig,
} from "@wraps/db";
import type { SQSEvent, SQSHandler } from "aws-lambda";

import { flushLogger, log } from "../../lib/logger";
import type { WorkflowJob } from "../../services/workflow-queue";
import { notifyWorkflowExecutionFailed } from "../services/workflow-failure-notification";
import { createNextWorkflowSchedule } from "../services/workflow-scheduler";

const TERMINAL_STATUSES = new Set(["completed", "cancelled", "failed"]);

export const handler: SQSHandler = wrapHandler(async (event: SQSEvent) => {
  for (const record of event.Records) {
    try {
      const job: WorkflowJob = JSON.parse(record.body);

      log.warn("DLQ: processing failed job", {
        type: job.type,
        messageId: record.messageId,
        receiveCount: record.attributes.ApproximateReceiveCount,
      });

      switch (job.type) {
        case "execute":
          await handleExecute(job);
          break;
        case "resume":
          await handleResume(job);
          break;
        case "trigger":
          await handleTrigger(job);
          break;
        case "schedule-trigger":
          await handleScheduleTrigger(job);
          break;
      }
    } catch (error) {
      // Never throw from a DLQ consumer — which also means the execution is
      // left in whatever non-terminal state it was in, invisible to the
      // dashboard and to SQS alike. This capture is the only signal.
      captureException(error, {
        tags: { worker: "workflow-dlq-consumer", stage: "record" },
        extra: { messageId: record.messageId },
      });
      log.error("DLQ: failed to process record", error, {
        messageId: record.messageId,
        body: record.body.slice(0, 500),
      });
    }
  }
  await flushLogger().catch(() => {});
});

async function handleExecute(job: Extract<WorkflowJob, { type: "execute" }>) {
  await failExecution(
    job.executionId,
    `Step ${job.stepId} failed after SQS retries exhausted`,
    job.stepId,
    job.organizationId
  );
}

async function handleResume(job: Extract<WorkflowJob, { type: "resume" }>) {
  // Load execution to get currentStepId
  const execution = await findExecutionAllTenants(
    job.executionId,
    job.organizationId
  );

  if (!execution) {
    log.warn("DLQ: resume — execution not found", {
      executionId: job.executionId,
    });
    return;
  }

  if (TERMINAL_STATUSES.has(execution.status)) {
    log.info("DLQ: resume — execution already terminal", {
      executionId: job.executionId,
      status: execution.status,
    });
    return;
  }

  await failExecution(
    job.executionId,
    `Resume (${job.branch}) failed after SQS retries exhausted`,
    execution.currentStepId ?? "unknown",
    job.organizationId
  );
}

async function handleTrigger(job: Extract<WorkflowJob, { type: "trigger" }>) {
  // Check if an execution was created before the failure
  const execution = await findLatestUnfinishedExecution(
    { workflowId: job.workflowId, contactId: job.contactId },
    job.organizationId
  );

  if (execution) {
    await failExecution(
      execution.id,
      "Trigger failed after SQS retries exhausted",
      execution.currentStepId ?? "trigger",
      job.organizationId
    );
    return;
  }

  log.warn("DLQ: trigger — no active execution found, nothing to fail", {
    workflowId: job.workflowId,
    contactId: job.contactId,
  });
}

async function handleScheduleTrigger(
  job: Extract<WorkflowJob, { type: "schedule-trigger" }>
) {
  const wf = await findWorkflowWithTenant(job.workflowId, job.organizationId);

  // A workflow of a tenant can't run yet, so its chain stops.
  if (
    !wf ||
    wf.status !== "enabled" ||
    wf.triggerType !== "schedule" ||
    wf.tenantId !== null
  ) {
    log.warn("DLQ: schedule-trigger — workflow not eligible for chain repair", {
      workflowId: job.workflowId,
      status: wf?.status,
      triggerType: wf?.triggerType,
    });
    return;
  }

  const config = wf.triggerConfig as TriggerConfig;
  if (!config.schedule) {
    log.warn("DLQ: schedule-trigger — no cron expression", {
      workflowId: job.workflowId,
    });
    return;
  }

  try {
    await createNextWorkflowSchedule(
      {
        workflowId: wf.id,
        organizationId: wf.organizationId,
        cronExpression: config.schedule,
        timezone: config.timezone,
      },
      { legacyRetire: "best-effort" }
    );
    log.info("DLQ: schedule-trigger — chain repaired", {
      workflowId: wf.id,
    });
  } catch (error) {
    // Last repair attempt for a broken cron chain: nothing re-schedules this
    // workflow after this point, so it silently stops running forever.
    captureException(error, {
      tags: { worker: "workflow-dlq-consumer", stage: "chain-repair" },
      extra: { workflowId: wf.id, organizationId: wf.organizationId },
    });
    log.error("DLQ: schedule-trigger — chain repair failed", error, {
      workflowId: wf.id,
    });
  }
}

/**
 * Mark an execution as failed and update workflow counters.
 *
 * Duplicated from workflow-processor to avoid pulling in SES/Pinpoint/Handlebars
 * transitive dependencies into this lightweight Lambda.
 *
 * Both updates (execution status + workflow counter) run inside a transaction so
 * they succeed or fail atomically — a partial failure cannot leave counters drifted.
 */
async function failExecution(
  executionId: string,
  error: string,
  stepId: string,
  organizationId: string
): Promise<void> {
  const workflowId = await db.transaction(async (tx) => {
    const failedWorkflowId = await finishExecution(
      executionId,
      organizationId,
      { status: "failed", error, errorStepId: stepId },
      tx
    );
    if (failedWorkflowId) {
      log.warn("DLQ: execution marked as failed", {
        executionId,
        workflowId: failedWorkflowId,
        error,
        stepId,
      });
    } else {
      log.warn("DLQ: failExecution returned no rows", { executionId });
    }
    return failedWorkflowId;
  });

  if (workflowId) {
    await notifyWorkflowExecutionFailed({
      organizationId,
      workflowId,
      executionId,
      error,
    });
  }
}
