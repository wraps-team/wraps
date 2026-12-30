/**
 * Workflow Trigger Routes
 *
 * API endpoints for directly triggering workflows.
 * Used for workflows with triggerType "api" that are triggered
 * by external systems or customer code.
 */

import {
  type ContactRecord,
  claimFailedExecutionForRetry,
  db,
  findContactByEmailInOrg,
  findContactById,
  findContactsByEmailsInOrg,
  findContactsByIdsInOrg,
  findWorkflow,
  findWorkflowExecution,
  MAX_WORKFLOW_RETRIES,
  ownScope,
  rollBackExecutionRetry,
  type TenantScope,
  updateWorkflowFields,
  workflow,
} from "@wraps/db";
import { sql } from "drizzle-orm";
import { t } from "elysia";

import { log } from "../../lib/logger";
import { requirePermission } from "../../lib/require-permission";
import { createAuthenticatedRoutes, getAuth } from "../../middleware/auth";
import { rateLimitMiddleware } from "../../middleware/rate-limit";
import {
  enqueueWorkflowStep,
  enqueueWorkflowStepBatch,
  type WorkflowJob,
} from "../../services/workflow-queue";
import { cancelWorkflowExecution } from "../services/workflow-cancel";
import { isRetryableStep } from "../workers/workflow-utils";

// Common response schemas
const _errorResponse = t.Object({
  success: t.Literal(false),
  error: t.String({ description: "Error message" }),
});

// OpenAPI 3.0 compatible arbitrary properties object
const dataSchema = t.Optional(
  t.Object(
    {},
    { additionalProperties: true, description: "Data to pass to the workflow" }
  )
);

// Body returned when requirePermission denies the caller.
const permissionDeniedResponse = t.Object({
  error: t.String(),
});

export const workflowsRoutes = createAuthenticatedRoutes("/v1/workflows")
  .use(rateLimitMiddleware)

  /**
   * Trigger a workflow via API
   *
   * POST /v1/workflows/:workflowId/trigger
   *
   * Triggers a specific workflow for a contact. The workflow must have
   * triggerType "api" and be enabled.
   */
  .post(
    "/:workflowId/trigger",
    async (ctx) => {
      const gate = await requirePermission(ctx, "workflows", ["write"]);
      if (!gate.ok) {
        return gate.body;
      }
      const { params, body } = ctx;
      const auth = getAuth(ctx);
      const { workflowId } = params;
      const { contactId, contactEmail, data } = body;

      // Find the workflow
      const wf = await findWorkflow(workflowId, ownScope(auth.organizationId));

      if (!wf) {
        return {
          success: false,
          error: "Workflow not found",
        };
      }

      // Check workflow is enabled
      if (wf.status !== "enabled") {
        return {
          success: false,
          error: "Workflow is not enabled",
        };
      }

      // Check workflow has api trigger type
      if (wf.triggerType !== "api") {
        return {
          success: false,
          error: `Workflow has trigger type "${wf.triggerType}", expected "api"`,
        };
      }

      // Find the contact, in the workflow's scope: a workflow only starts for
      // contacts of its own scope.
      const contactScope: TenantScope = {
        organizationId: auth.organizationId,
        tenantId: wf.tenantId,
      };
      let contactRecord: ContactRecord | null = null;

      if (contactId) {
        contactRecord = await findContactById(contactId, contactScope);
      } else if (contactEmail) {
        contactRecord = await findContactByEmailInOrg(
          contactEmail,
          contactScope
        );
      }

      if (!contactRecord) {
        return {
          success: false,
          error: "Contact not found",
        };
      }

      // Enqueue the workflow trigger
      await enqueueWorkflowStep({
        type: "trigger",
        workflowId: wf.id,
        contactId: contactRecord.id,
        organizationId: auth.organizationId,
        eventData: data || {},
      });

      log.info("Workflow API trigger", {
        workflowId: wf.id,
        contactId: contactRecord.id,
      });

      return {
        success: true,
        message: "Workflow triggered successfully",
        workflowId: wf.id,
        workflowName: wf.name,
        contactId: contactRecord.id,
      };
    },
    {
      params: t.Object({
        workflowId: t.String({
          description: "Workflow ID to trigger",
          maxLength: 36,
        }),
      }),
      body: t.Object({
        contactId: t.Optional(
          t.String({ description: "Contact ID", maxLength: 36 })
        ),
        contactEmail: t.Optional(
          t.String({
            description: "Contact email (alternative to contactId)",
            maxLength: 255,
          })
        ),
        data: dataSchema,
      }),
      response: {
        200: t.Object({
          success: t.Boolean(),
          message: t.Optional(t.String()),
          workflowId: t.Optional(t.String()),
          workflowName: t.Optional(t.String()),
          contactId: t.Optional(t.String()),
          error: t.Optional(t.String()),
        }),
        403: permissionDeniedResponse,
      },
      detail: {
        summary: "Trigger workflow",
        description:
          "Trigger a specific workflow for a contact. The workflow must have triggerType 'api' and be enabled.",
        tags: ["workflows"],
      },
    }
  )

  /**
   * Batch trigger a workflow for multiple contacts
   *
   * POST /v1/workflows/:workflowId/trigger/batch
   *
   * Triggers a workflow for multiple contacts at once.
   */
  .post(
    "/:workflowId/trigger/batch",
    async (ctx) => {
      const gate = await requirePermission(ctx, "workflows", ["write"]);
      if (!gate.ok) {
        return gate.body;
      }
      const { params, body } = ctx;
      const auth = getAuth(ctx);
      const { workflowId } = params;
      const { contacts, data } = body;

      // Find the workflow
      const wf = await findWorkflow(workflowId, ownScope(auth.organizationId));

      if (!wf) {
        return {
          success: false,
          error: "Workflow not found",
        };
      }

      // Check workflow is enabled
      if (wf.status !== "enabled") {
        return {
          success: false,
          error: "Workflow is not enabled",
        };
      }

      // Check workflow has api trigger type
      if (wf.triggerType !== "api") {
        return {
          success: false,
          error: `Workflow has trigger type "${wf.triggerType}", expected "api"`,
        };
      }

      const results = {
        triggered: 0,
        errors: [] as string[],
      };

      // Batch fetch all contacts in 2 queries (by ID and by email) instead of N queries
      const contactIds = contacts
        .filter((c) => c.contactId)
        .map((c) => c.contactId as string);
      const contactEmails = contacts
        .filter((c) => c.contactEmail && !c.contactId)
        .map((c) => c.contactEmail as string);

      // A workflow only starts for contacts of its own scope.
      const contactScope: TenantScope = {
        organizationId: auth.organizationId,
        tenantId: wf.tenantId,
      };

      // Fetch contacts by ID
      const contactsById = new Map<string, ContactRecord>();
      if (contactIds.length > 0) {
        const foundById = await findContactsByIdsInOrg(
          contactScope,
          contactIds
        );
        for (const c of foundById) {
          contactsById.set(c.id, c);
        }
      }

      // Fetch contacts by email
      const contactsByEmail = new Map<string, ContactRecord>();
      if (contactEmails.length > 0) {
        const foundByEmail = await findContactsByEmailsInOrg(
          contactScope,
          contactEmails
        );
        for (const c of foundByEmail) {
          if (c.email) {
            contactsByEmail.set(c.email, c);
          }
        }
      }

      // Process each contact request and collect jobs for batch enqueue.
      // Deduplicate by resolved contactId to prevent double-triggering.
      const jobs: WorkflowJob[] = [];
      const seenContactIds = new Set<string>();
      for (const c of contacts) {
        let contactRecord: ContactRecord | undefined;

        if (c.contactId) {
          contactRecord = contactsById.get(c.contactId);
        } else if (c.contactEmail) {
          contactRecord = contactsByEmail.get(c.contactEmail);
        }

        if (!contactRecord) {
          results.errors.push(
            `Contact not found: ${c.contactId || c.contactEmail}`
          );
          continue;
        }

        if (seenContactIds.has(contactRecord.id)) {
          continue;
        }
        seenContactIds.add(contactRecord.id);

        jobs.push({
          type: "trigger",
          workflowId: wf.id,
          contactId: contactRecord.id,
          organizationId: auth.organizationId,
          eventData: { ...(data || {}), ...(c.data || {}) },
        });

        results.triggered++;
      }

      // Batch enqueue all trigger jobs
      await enqueueWorkflowStepBatch(jobs);

      log.info("Workflow API batch trigger", {
        workflowId: wf.id,
        triggered: results.triggered,
      });

      return {
        success: results.errors.length === 0,
        workflowId: wf.id,
        workflowName: wf.name,
        ...results,
      };
    },
    {
      params: t.Object({
        workflowId: t.String({
          description: "Workflow ID to trigger",
          maxLength: 36,
        }),
      }),
      body: t.Object({
        contacts: t.Array(
          t.Object({
            contactId: t.Optional(t.String({ maxLength: 36 })),
            contactEmail: t.Optional(t.String({ maxLength: 255 })),
            data: t.Optional(t.Object({}, { additionalProperties: true })),
          }),
          {
            description: "List of contacts to trigger the workflow for",
            maxItems: 1000,
          }
        ),
        data: t.Optional(
          t.Object(
            {},
            {
              additionalProperties: true,
              description: "Common data to pass to all workflow triggers",
            }
          )
        ),
      }),
      response: {
        200: t.Object({
          success: t.Boolean(),
          workflowId: t.Optional(t.String()),
          workflowName: t.Optional(t.String()),
          triggered: t.Optional(
            t.Number({ description: "Number of contacts triggered" })
          ),
          errors: t.Optional(
            t.Array(t.String(), { description: "Error messages if any" })
          ),
          error: t.Optional(t.String()),
        }),
        403: permissionDeniedResponse,
      },
      detail: {
        summary: "Batch trigger workflow",
        description:
          "Trigger a workflow for multiple contacts at once. Each contact can have its own data that gets merged with common data.",
        tags: ["workflows"],
      },
    }
  )

  /**
   * Retry a failed workflow execution
   *
   * POST /v1/workflows/executions/:executionId/retry
   *
   * Resets the failed execution to active and re-enqueues the failed step
   * for processing. Completed steps are preserved.
   */
  .post(
    "/executions/:executionId/retry",
    async (ctx) => {
      const gate = await requirePermission(ctx, "workflows", ["write"]);
      if (!gate.ok) {
        return gate.body;
      }
      const { params } = ctx;
      const auth = getAuth(ctx);
      const { executionId } = params;
      const scope = ownScope(auth.organizationId);

      const exec = await findWorkflowExecution(executionId, scope);

      if (!exec) {
        return { success: false, error: "Execution not found" };
      }

      if (exec.status !== "failed") {
        return {
          success: false,
          error: "Only failed executions can be retried",
        };
      }

      if (!exec.errorStepId) {
        return { success: false, error: "No error step to retry from" };
      }

      if (
        !isRetryableStep(
          exec.definitionSnapshot as { steps: { id: string }[] } | null,
          exec.errorStepId
        )
      ) {
        return {
          success: false,
          error: `Step ${exec.errorStepId} is not part of this execution's workflow definition, so it cannot be retried`,
        };
      }

      if ((exec.retryCount ?? 0) >= MAX_WORKFLOW_RETRIES) {
        return {
          success: false,
          error: `Max retries reached (${MAX_WORKFLOW_RETRIES}). Fix the underlying issue before retrying.`,
        };
      }

      const errorStepId = exec.errorStepId;

      // Reset execution and fix workflow stats atomically.
      // The claim only succeeds on a failed execution, which prevents
      // double-counting if two retry requests race — only one wins.
      const claimed = await db.transaction(async (tx) => {
        const updated = await claimFailedExecutionForRetry(
          executionId,
          scope,
          errorStepId,
          tx
        );

        if (!updated) {
          return false;
        }

        await updateWorkflowFields(
          exec.workflowId,
          scope,
          {
            activeExecutions: sql`${workflow.activeExecutions} + 1`,
            failedExecutions: sql`GREATEST(0, ${workflow.failedExecutions} - 1)`,
          },
          tx
        );

        return true;
      });

      if (!claimed) {
        return {
          success: false,
          error: "Execution is no longer in failed state",
        };
      }

      // Enqueue the failed step for re-processing
      try {
        await enqueueWorkflowStep({
          type: "execute",
          executionId: exec.id,
          stepId: errorStepId,
          organizationId: auth.organizationId,
        });
      } catch (error) {
        await db.transaction(async (tx) => {
          const rolledBack = await rollBackExecutionRetry(
            executionId,
            scope,
            {
              stepId: errorStepId,
              error: exec.error ?? "Retry enqueue failed",
            },
            tx
          );

          if (!rolledBack) {
            return;
          }

          await updateWorkflowFields(
            exec.workflowId,
            scope,
            {
              activeExecutions: sql`GREATEST(0, ${workflow.activeExecutions} - 1)`,
              failedExecutions: sql`${workflow.failedExecutions} + 1`,
            },
            tx
          );
        });

        log.error("Workflow execution retry enqueue failed", error, {
          executionId: exec.id,
          stepId: errorStepId,
          workflowId: exec.workflowId,
        });
        return {
          success: false,
          error: "Failed to enqueue execution retry",
        };
      }

      log.info("Workflow execution retry", {
        executionId: exec.id,
        stepId: errorStepId,
        workflowId: exec.workflowId,
      });

      return { success: true, message: "Execution retry started" };
    },
    {
      params: t.Object({
        executionId: t.String({
          description: "Execution ID to retry",
          maxLength: 36,
        }),
      }),
      response: {
        200: t.Object({
          success: t.Boolean(),
          message: t.Optional(t.String()),
          error: t.Optional(t.String()),
        }),
        403: permissionDeniedResponse,
      },
      detail: {
        summary: "Retry failed execution",
        description:
          "Retry a failed workflow execution from the step where it failed. Completed steps are preserved.",
        tags: ["workflows"],
      },
    }
  )

  /**
   * Cancel a workflow execution
   *
   * POST /v1/workflows/executions/:executionId/cancel
   *
   * Cancels an active execution, cleans up schedulers, adjusts workflow stats.
   */
  .post(
    "/executions/:executionId/cancel",
    async (ctx) => {
      const gate = await requirePermission(ctx, "workflows", ["write"]);
      if (!gate.ok) {
        return gate.body;
      }
      const { params } = ctx;
      const auth = getAuth(ctx);

      return cancelWorkflowExecution({
        executionId: params.executionId,
        scope: ownScope(auth.organizationId),
      });
    },
    {
      params: t.Object({
        executionId: t.String({
          description: "Execution ID to cancel",
          maxLength: 36,
        }),
      }),
      response: {
        200: t.Object({
          success: t.Boolean(),
          error: t.Optional(t.String()),
        }),
        403: permissionDeniedResponse,
      },
      detail: {
        summary: "Cancel workflow execution",
        description:
          "Cancel an active workflow execution. Cleans up schedulers and adjusts workflow stats.",
        tags: ["workflows"],
      },
    }
  );
