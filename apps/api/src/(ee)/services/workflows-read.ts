/**
 * Read-only workflow queries for the public API.
 *
 * The queries are in `packages/db/src/repositories/workflows.ts` and
 * `workflow-executions.ts`. The dashboard actions in
 * `apps/web/src/actions/(ee)/workflows.ts` (listWorkflows, getWorkflow,
 * listWorkflowExecutions, getWorkflowExecution) call the same functions. Only
 * the engagement per step in `getExecutionForOrg` is a copy of the one in
 * `getWorkflowExecution`: keep the two in step when either changes.
 *
 * Every query on workflows, executions and contacts takes the caller's tenant
 * scope (including by-id lookups). Nothing here reads the request or the session;
 * callers build the scope from `authContext`.
 */

import {
  db,
  findWorkflowExecutionWithSteps,
  findWorkflowWithCreator,
  listWorkflowExecutions,
  listWorkflowsWithCreator,
  messageSend,
  type TenantScope,
  type WorkflowExecutionStatus,
} from "@wraps/db";
import { and, eq } from "drizzle-orm";

export type WorkflowListStatus = "draft" | "enabled" | "paused" | "archived";

export type StepEngagement = {
  channel: "email" | "sms";
  status: string;
  sentAt: Date | null;
  deliveredAt: Date | null;
  openedAt: Date | null;
  clickedAt: Date | null;
  bouncedAt: Date | null;
  complainedAt: Date | null;
  optedOutAt: Date | null;
  clickedUrl: string | null;
  bounceType: string | null;
  bounceSubType: string | null;
};

export type ListWorkflowsInput = {
  page: number;
  pageSize: number;
  search?: string;
  status?: WorkflowListStatus;
};

export function listWorkflowsForOrg(
  scope: TenantScope,
  input: ListWorkflowsInput
) {
  return listWorkflowsWithCreator(scope, input);
}

export function getWorkflowForOrg(scope: TenantScope, id: string) {
  return findWorkflowWithCreator(id, scope);
}

export type ListExecutionsInput = {
  page: number;
  pageSize: number;
  status?: WorkflowExecutionStatus;
};

export function listExecutionsForWorkflow(
  scope: TenantScope,
  workflowId: string,
  input: ListExecutionsInput
) {
  return listWorkflowExecutions(workflowId, scope, input);
}

/**
 * One execution with its step trace, contact, workflow name and per-step
 * engagement. Returns null when the execution is not in `scope`.
 */
export async function getExecutionForOrg(
  scope: TenantScope,
  executionId: string
) {
  const exec = await findWorkflowExecutionWithSteps(executionId, scope);

  if (!exec) {
    return null;
  }

  const sends =
    exec.stepExecutions.length > 0
      ? await db
          .select({
            id: messageSend.id,
            channel: messageSend.channel,
            status: messageSend.status,
            messageId: messageSend.messageId,
            sentAt: messageSend.sentAt,
            deliveredAt: messageSend.deliveredAt,
            openedAt: messageSend.openedAt,
            clickedAt: messageSend.clickedAt,
            bouncedAt: messageSend.bouncedAt,
            complainedAt: messageSend.complainedAt,
            optedOutAt: messageSend.optedOutAt,
            clickedUrl: messageSend.clickedUrl,
            bounceType: messageSend.bounceType,
            bounceSubType: messageSend.bounceSubType,
          })
          .from(messageSend)
          .where(
            and(
              eq(messageSend.workflowExecutionId, executionId),
              eq(messageSend.organizationId, scope.organizationId)
            )
          )
          .limit(100)
      : [];

  // Step execution ID -> engagement, matched via the step result's messageId.
  const sendsByMessageId = new Map(
    sends.flatMap((s) => (s.messageId ? [[s.messageId, s] as const] : []))
  );
  const stepEngagement: Record<string, StepEngagement> = {};
  for (const step of exec.stepExecutions) {
    if (step.stepType !== "send_email" && step.stepType !== "send_sms") {
      continue;
    }
    const result = step.result as Record<string, unknown> | null;
    const msgId = result?.messageId;
    if (typeof msgId !== "string" || !msgId) {
      continue;
    }
    const send = sendsByMessageId.get(msgId);
    if (!send) {
      continue;
    }
    stepEngagement[step.id] = {
      channel: send.channel as "email" | "sms",
      status: send.status,
      sentAt: send.sentAt,
      deliveredAt: send.deliveredAt,
      openedAt: send.openedAt,
      clickedAt: send.clickedAt,
      bouncedAt: send.bouncedAt,
      complainedAt: send.complainedAt,
      optedOutAt: send.optedOutAt,
      clickedUrl: send.clickedUrl,
      bounceType: send.bounceType,
      bounceSubType: send.bounceSubType,
    };
  }

  return { ...exec, stepEngagement };
}
