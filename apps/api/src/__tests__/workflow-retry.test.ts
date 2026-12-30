/**
 * Workflow Execution Retry Tests
 *
 * Tests the POST /v1/workflows/executions/:executionId/retry endpoint:
 * 1. Resets failed execution to active and enqueues retry
 * 2. Rejects non-failed executions
 * 3. Prevents IDOR (cross-org access)
 */

import { Elysia } from "elysia";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockFindWorkflowExecution,
  mockTransaction,
  mockClaimFailedExecution,
  mockRollBackRetry,
  mockEnqueueWorkflowStep,
} = vi.hoisted(() => ({
  mockFindWorkflowExecution: vi.fn(),
  mockTransaction: vi.fn(),
  mockClaimFailedExecution: vi.fn(),
  mockRollBackRetry: vi.fn(),
  mockEnqueueWorkflowStep: vi.fn(),
}));

vi.mock("@wraps/db", () => ({
  db: { transaction: mockTransaction },
  findWorkflowExecution: mockFindWorkflowExecution,
  claimFailedExecutionForRetry: mockClaimFailedExecution,
  rollBackExecutionRetry: mockRollBackRetry,
  updateWorkflowFields: vi.fn(),
  ownScope: (organizationId: string) => ({ organizationId, tenantId: null }),
  workflow: {
    id: "id",
    activeExecutions: "active_executions",
    failedExecutions: "failed_executions",
  },
  MAX_WORKFLOW_RETRIES: 5,
}));

vi.mock("drizzle-orm", () => ({
  sql: Object.assign(vi.fn(), { raw: vi.fn() }),
}));

vi.mock("../middleware/auth", () => ({
  getAuth: (ctx: { auth: unknown }) => ctx.auth,
  getAuthOptional: (ctx: { auth: unknown }) => ctx.auth ?? null,
  createAuthenticatedRoutes: vi.fn((prefix: string) =>
    new Elysia({ prefix }).derive(() => ({
      auth: {
        apiKeyId: "key-123",
        apiKeyScopes: [...FULL_ACCESS_PERMISSIONS],
        organizationId: "org-123",
        userId: "user-123",
        planId: "pro",
      },
      authError: null,
    }))
  ),
}));

vi.mock("../middleware/rate-limit", () => ({
  rateLimitMiddleware: new Elysia(),
}));

vi.mock("../services/workflow-queue", () => ({
  enqueueWorkflowStep: mockEnqueueWorkflowStep,
  enqueueWorkflowStepBatch: vi.fn(),
}));

vi.mock("../lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const { workflowsRoutes } = await import("../(ee)/routes/workflows");
const { FULL_ACCESS_PERMISSIONS } = await import("../services/api-keys");

function createApp() {
  return new Elysia().use(workflowsRoutes);
}

describe("Workflow Execution Retry", () => {
  beforeEach(() => {
    mockFindWorkflowExecution.mockReset();
    mockTransaction.mockReset();
    mockClaimFailedExecution.mockReset();
    mockRollBackRetry.mockReset();
    mockEnqueueWorkflowStep.mockReset();
  });

  it("resets failed execution to active and returns success", async () => {
    const failedExecution = {
      id: "exec-123",
      workflowId: "wf-456",
      organizationId: "org-123",
      status: "failed",
      errorStepId: "step-789",
      error: "Template not found",
    };

    mockFindWorkflowExecution.mockResolvedValueOnce(failedExecution);
    mockTransaction.mockImplementation(async (cb: Function) => cb({}));
    mockClaimFailedExecution.mockResolvedValue(true);
    mockEnqueueWorkflowStep.mockResolvedValueOnce(undefined);

    const app = createApp();
    const response = await app.handle(
      new Request("http://localhost/v1/workflows/executions/exec-123/retry", {
        method: "POST",
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(mockEnqueueWorkflowStep).toHaveBeenCalledWith({
      type: "execute",
      executionId: "exec-123",
      stepId: "step-789",
      organizationId: "org-123",
    });
  });

  it("rejects retry when retryCount has reached the ceiling of 5", async () => {
    mockFindWorkflowExecution.mockResolvedValueOnce({
      id: "exec-123",
      workflowId: "wf-456",
      organizationId: "org-123",
      status: "failed",
      errorStepId: "step-789",
      error: "Template not found",
      retryCount: 5,
    });

    const app = createApp();
    const response = await app.handle(
      new Request("http://localhost/v1/workflows/executions/exec-123/retry", {
        method: "POST",
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(false);
    expect(body.error).toBe(
      "Max retries reached (5). Fix the underlying issue before retrying."
    );
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockEnqueueWorkflowStep).not.toHaveBeenCalled();
  });

  it("allows retry at the boundary when retryCount is 4 (still under ceiling)", async () => {
    mockFindWorkflowExecution.mockResolvedValueOnce({
      id: "exec-123",
      workflowId: "wf-456",
      organizationId: "org-123",
      status: "failed",
      errorStepId: "step-789",
      error: "Template not found",
      retryCount: 4,
    });
    mockTransaction.mockImplementation(async (cb: Function) => cb({}));
    mockClaimFailedExecution.mockResolvedValue(true);
    mockEnqueueWorkflowStep.mockResolvedValueOnce(undefined);

    const app = createApp();
    const response = await app.handle(
      new Request("http://localhost/v1/workflows/executions/exec-123/retry", {
        method: "POST",
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.error).toBeUndefined();
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockEnqueueWorkflowStep).toHaveBeenCalledWith({
      type: "execute",
      executionId: "exec-123",
      stepId: "step-789",
      organizationId: "org-123",
    });
  });

  it("rejects non-failed execution with error", async () => {
    mockFindWorkflowExecution.mockResolvedValueOnce({
      id: "exec-123",
      workflowId: "wf-456",
      organizationId: "org-123",
      status: "active",
      errorStepId: null,
    });

    const app = createApp();
    const response = await app.handle(
      new Request("http://localhost/v1/workflows/executions/exec-123/retry", {
        method: "POST",
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(false);
    expect(body.error).toContain("failed");
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockEnqueueWorkflowStep).not.toHaveBeenCalled();
  });

  it("rejects execution from different org (IDOR prevention)", async () => {
    // Execution not found because org scoping filters it out
    mockFindWorkflowExecution.mockResolvedValueOnce(null);

    const app = createApp();
    const response = await app.handle(
      new Request(
        "http://localhost/v1/workflows/executions/exec-other-org/retry",
        { method: "POST" }
      )
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(false);
    expect(body.error).toContain("not found");
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockEnqueueWorkflowStep).not.toHaveBeenCalled();
  });

  it("rolls back retry state when enqueue fails", async () => {
    const failedExecution = {
      id: "exec-123",
      workflowId: "wf-456",
      organizationId: "org-123",
      status: "failed",
      errorStepId: "step-789",
      error: "Template not found",
    };

    mockFindWorkflowExecution.mockResolvedValueOnce(failedExecution);
    mockTransaction.mockImplementation(async (cb: Function) => cb({}));
    mockClaimFailedExecution.mockResolvedValue(true);
    mockRollBackRetry.mockResolvedValue(true);
    mockEnqueueWorkflowStep.mockRejectedValueOnce(new Error("SQS send failed"));

    const app = createApp();
    const response = await app.handle(
      new Request("http://localhost/v1/workflows/executions/exec-123/retry", {
        method: "POST",
      })
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(false);
    expect(body.error).toContain("enqueue");
    expect(mockTransaction).toHaveBeenCalledTimes(2);
  });
});
