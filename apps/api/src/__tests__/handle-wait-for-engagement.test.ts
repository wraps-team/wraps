/**
 * handleWaitForEmailEngagement Tests
 *
 * Tests the wait_for_email_engagement workflow step handler, focusing on:
 * 1. CascadeGroupId scoping — only matches send_email steps in the same group
 * 2. Timeout scheduling
 * 3. Execution state update
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

// Track DB interactions
let lastExecutionUpdate: Record<string, unknown> | null = null;

// Mock send_email step execution for the "completed" query
let mockPreviousStepExecs: Record<string, unknown>[] = [];

const mockScheduleWaitTimeout = vi.fn((..._args: any[]) =>
  Promise.resolve("scheduler-1")
);

const mockFindLatestCompletedStep = vi.fn((..._args: unknown[]) =>
  Promise.resolve(mockPreviousStepExecs[0] ?? null)
);

vi.mock("@wraps/db", () => ({
  db: {},
  findLatestCompletedStep: (...args: unknown[]) =>
    mockFindLatestCompletedStep(...args),
  updateExecutionFields: (
    _id: string,
    _organizationId: string,
    fields: Record<string, unknown>
  ) => {
    lastExecutionUpdate = fields;
    return Promise.resolve();
  },
  contact: { id: "contact.id", organizationId: "contact.organizationId" },
  CASCADE_ENGAGEMENT_FIELD: "engagement.status",
  awsAccount: {},
  contactTopic: {},
  messageSend: {},
  organization: {},
  template: {},
  workflow: {},
  workflowExecution: {},
  workflowStepExecution: {},
}));

vi.mock("@wraps/email", () => ({
  generateSESTemplateName: vi.fn(),
  transformVariablesForSes: vi.fn(),
  upsertSESTemplate: vi.fn(),
}));

vi.mock("@react-email/render", () => ({
  toPlainText: vi.fn(() => ""),
}));

vi.mock("../lib/activation-tracking", () => ({
  trackFirstEmailSent: vi.fn(),
}));

vi.mock("../lib/unsubscribe-token", () => ({
  generateUnsubscribeToken: vi.fn(),
}));

vi.mock("../services/credentials", () => ({
  getCredentials: vi.fn(),
}));

// Mock paths relative to THIS test file (src/__tests__/) to reach src/services/
vi.mock("../services/workflow-queue", () => ({
  deleteScheduledStep: vi.fn(),
  enqueueWorkflowStep: vi.fn(),
  enqueueWorkflowStepBatch: vi.fn(),
  scheduleWaitTimeout: (...args: any[]) => mockScheduleWaitTimeout(...args),
  scheduleWorkflowStep: vi.fn(),
}));

vi.mock("../services/workflow-scheduler", () => ({
  createNextWorkflowSchedule: vi.fn(),
}));

vi.mock("handlebars", () => ({
  default: { compile: vi.fn(() => vi.fn(() => "")) },
}));

const mockExecution = {
  id: "exec-1",
  workflowId: "wf-1",
  contactId: "contact-1",
  status: "active",
} as any;

function makeStep(overrides: Record<string, unknown> = {}) {
  return {
    id: "wait-1",
    type: "wait_for_email_engagement",
    name: "Wait",
    position: { x: 0, y: 0 },
    config: { type: "wait_for_email_engagement" },
    ...overrides,
  } as any;
}

beforeEach(() => {
  lastExecutionUpdate = null;
  mockPreviousStepExecs = [];
  vi.clearAllMocks();
});

describe("handleWaitForEmailEngagement", () => {
  it("returns wait action", async () => {
    const { handleWaitForEmailEngagement } = await import(
      "../(ee)/workers/workflow-processor"
    );

    const result = await handleWaitForEmailEngagement(
      { type: "wait_for_email_engagement", timeoutSeconds: 7200 },
      mockExecution,
      makeStep(),
      "org-1"
    );

    expect(result).toEqual({ action: "wait" });
  });

  it("schedules timeout with correct parameters", async () => {
    const { handleWaitForEmailEngagement } = await import(
      "../(ee)/workers/workflow-processor"
    );

    await handleWaitForEmailEngagement(
      { type: "wait_for_email_engagement", timeoutSeconds: 7200 },
      mockExecution,
      makeStep(),
      "org-1"
    );

    expect(mockScheduleWaitTimeout).toHaveBeenCalledWith({
      executionId: "exec-1",
      stepId: "wait-1",
      organizationId: "org-1",
      timeoutSeconds: 7200,
    });
  });

  it("updates execution to waiting state with message ID", async () => {
    mockPreviousStepExecs = [
      {
        stepId: "send-0",
        result: { messageId: "msg-abc" },
        completedAt: new Date(),
      },
    ];

    const { handleWaitForEmailEngagement } = await import(
      "../(ee)/workers/workflow-processor"
    );

    await handleWaitForEmailEngagement(
      { type: "wait_for_email_engagement", timeoutSeconds: 7200 },
      mockExecution,
      makeStep(),
      "org-1"
    );

    expect(lastExecutionUpdate?.status).toBe("waiting");
    expect(lastExecutionUpdate?.waitingForEvent).toBe(
      "email_engagement:msg-abc"
    );
    expect(lastExecutionUpdate?.waitTimeoutSchedulerName).toBe("scheduler-1");
  });

  it("uses 'unknown' when no previous email step found", async () => {
    mockPreviousStepExecs = [];

    const { handleWaitForEmailEngagement } = await import(
      "../(ee)/workers/workflow-processor"
    );

    await handleWaitForEmailEngagement(
      { type: "wait_for_email_engagement", timeoutSeconds: 7200 },
      mockExecution,
      makeStep(),
      "org-1"
    );

    expect(lastExecutionUpdate?.waitingForEvent).toBe(
      "email_engagement:unknown"
    );
  });

  it("applies cascadeGroupId filter when present", async () => {
    const { handleWaitForEmailEngagement } = await import(
      "../(ee)/workers/workflow-processor"
    );

    await handleWaitForEmailEngagement(
      { type: "wait_for_email_engagement", timeoutSeconds: 7200 },
      mockExecution,
      makeStep({ id: "recover-cart-wait-0", cascadeGroupId: "recover-cart" }),
      "org-1"
    );

    expect(mockFindLatestCompletedStep).toHaveBeenCalledWith(
      "exec-1",
      "send_email",
      "recover-cart-send-%"
    );
  });

  it("does not apply cascadeGroupId filter when absent", async () => {
    const { handleWaitForEmailEngagement } = await import(
      "../(ee)/workers/workflow-processor"
    );

    await handleWaitForEmailEngagement(
      { type: "wait_for_email_engagement", timeoutSeconds: 7200 },
      mockExecution,
      makeStep(), // No cascadeGroupId
      "org-1"
    );

    expect(mockFindLatestCompletedStep).toHaveBeenCalledWith(
      "exec-1",
      "send_email",
      undefined
    );
  });

  it("defaults to 3 days timeout when not specified", async () => {
    const { handleWaitForEmailEngagement } = await import(
      "../(ee)/workers/workflow-processor"
    );

    await handleWaitForEmailEngagement(
      { type: "wait_for_email_engagement" } as any,
      mockExecution,
      makeStep(),
      "org-1"
    );

    expect(mockScheduleWaitTimeout).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutSeconds: 259_200 })
    );
  });
});
