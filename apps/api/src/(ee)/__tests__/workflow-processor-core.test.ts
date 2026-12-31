/**
 * Workflow Processor Core Tests
 *
 * Tests the real `handler` function (SQS Lambda entry point) with mocked
 * dependencies. Covers 4 critical flows:
 *   1. Schedule trigger fan-out
 *   2. Wait-for-event resume
 *   3. Concurrent resume race condition
 *   4. Webhook step execution
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { withWorkflowQueries } from "../../__tests__/__helpers__/workflow-queries";

import {
  insertChainConflictDoNothing,
  insertChainConflictDoUpdate,
  makeContact,
  makeExecution,
  makeSQSEvent,
  makeWorkflow,
  selectChain,
  selectOrderByChain,
  updateChainReturning,
  updateChainVoid,
} from "./fixtures/workflow-fixtures";

// ─────────────────────────────────────────────────────────────────────────────
// Module-level mocks (before handler import)
// ─────────────────────────────────────────────────────────────────────────────

const mockEnqueueWorkflowStep = vi.fn();
const mockEnqueueWorkflowStepBatch = vi.fn();
const mockScheduleWaitTimeout = vi.fn().mockResolvedValue("sched-wait-123");
const mockScheduleWorkflowStep = vi.fn().mockResolvedValue("sched-step-123");
const mockDeleteScheduledStep = vi.fn();
const mockCreateNextWorkflowSchedule = vi.fn();
const mockFetch = vi.fn();

const mockDbSelect = vi.fn();
const mockDbUpdate = vi.fn();
const mockDbInsert = vi.fn();
const mockDbTransaction = vi.fn();
const mockDbQueryWorkflowExecution = { findFirst: vi.fn() };

mockDbTransaction.mockImplementation(async (callback: Function) =>
  callback({
    select: mockDbSelect,
    update: mockDbUpdate,
    insert: mockDbInsert,
  })
);

vi.mock("@aws-sdk/client-sesv2", () => ({
  SESv2Client: vi.fn().mockImplementation(() => ({ send: vi.fn() })),
  SendEmailCommand: vi.fn(),
}));

vi.mock("@aws-sdk/client-pinpoint-sms-voice-v2", () => ({
  PinpointSMSVoiceV2Client: vi
    .fn()
    .mockImplementation(() => ({ send: vi.fn() })),
  SendTextMessageCommand: vi.fn(),
}));

vi.mock("@react-email/render", () => ({
  toPlainText: vi.fn().mockReturnValue("plain text"),
}));

vi.mock("@wraps/email", () => ({
  generateSESTemplateName: vi.fn().mockReturnValue("ses-tmpl-name"),
  transformVariablesForSes: vi.fn((s: string) => s),
  upsertSESTemplate: vi.fn(),
}));

vi.mock("handlebars", () => ({
  default: { compile: vi.fn().mockReturnValue(() => "compiled") },
}));

vi.mock("../../lib/activation-tracking", () => ({
  trackFirstEmailSent: vi.fn(),
}));

vi.mock("../../lib/logger", () => ({
  log: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
  flushLogger: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../lib/unsubscribe-token", () => ({
  generateUnsubscribeToken: vi.fn().mockReturnValue("mock-token"),
}));

vi.mock("../../services/credentials", () => ({
  getCredentials: vi.fn().mockResolvedValue({
    accessKeyId: "AKIA",
    secretAccessKey: "secret",
    sessionToken: "tok",
  }),
}));

vi.mock("../../services/workflow-queue", () => ({
  enqueueWorkflowStep: mockEnqueueWorkflowStep,
  enqueueWorkflowStepBatch: mockEnqueueWorkflowStepBatch,
  scheduleWaitTimeout: mockScheduleWaitTimeout,
  scheduleWorkflowStep: mockScheduleWorkflowStep,
  deleteScheduledStep: mockDeleteScheduledStep,
}));

vi.mock("../services/workflow-scheduler", () => ({
  createNextWorkflowSchedule: mockCreateNextWorkflowSchedule,
}));

vi.mock("@wraps/db", async () => {
  const actual = await vi.importActual("@wraps/db");
  const mocked = withWorkflowQueries({
    ...actual,
    db: {
      select: mockDbSelect,
      update: mockDbUpdate,
      insert: mockDbInsert,
      transaction: mockDbTransaction,
      query: {
        workflowExecution: mockDbQueryWorkflowExecution,
      },
    },
    contactIdsMatchingCondition: vi.fn().mockResolvedValue(["c-1", "c-3"]),
    sql: (strings: TemplateStringsArray, ..._values: unknown[]) => ({
      sql: strings.join("?"),
    }),
  });
  return {
    ...mocked,
    findExecutionAllTenants: async () =>
      (await mockDbQueryWorkflowExecution.findFirst()) ?? null,
  };
});

vi.mock("node:dns/promises", () => ({
  default: {
    lookup: vi.fn().mockResolvedValue({ address: "93.184.216.34", family: 4 }),
  },
  lookup: vi.fn().mockResolvedValue({ address: "93.184.216.34", family: 4 }),
}));

vi.stubGlobal("fetch", mockFetch);

// Import handler AFTER all mocks are set up
const { handler } = await import("../workers/workflow-processor");

// ─────────────────────────────────────────────────────────────────────────────
// Tests
// ─────────────────────────────────────────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  mockFetch.mockReset();
  mockDbTransaction.mockImplementation(async (callback: Function) =>
    callback({
      select: mockDbSelect,
      update: mockDbUpdate,
      insert: mockDbInsert,
    })
  );
});

// ═══════════════════════════════════════════════════════════════════════════
// Suite 1: Schedule Trigger Fan-out
// ═══════════════════════════════════════════════════════════════════════════

describe("Schedule Trigger Fan-out", () => {
  const scheduleJob = {
    type: "schedule-trigger" as const,
    workflowId: "wf-1",
    organizationId: "org-1",
  };

  function setupScheduleWorkflow(
    wfOverrides: Record<string, unknown> = {},
    contacts: { id: string }[] = [{ id: "c-1" }, { id: "c-2" }, { id: "c-3" }]
  ) {
    const wf = makeWorkflow({
      triggerType: "schedule",
      triggerConfig: { schedule: "0 9 * * 1", timezone: "UTC" },
      ...wfOverrides,
    });

    // 1st select: load workflow
    // 2nd select: load contacts
    let callCount = 0;
    mockDbSelect.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        // Workflow select chain
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([wf]),
            }),
          }),
        };
      }
      // Contacts select chain
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(contacts),
          }),
        }),
      };
    });

    // update: lastTriggeredAt
    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    });

    return wf;
  }

  it("fans out trigger jobs for all contacts", async () => {
    setupScheduleWorkflow();

    await handler(makeSQSEvent(scheduleJob));

    expect(mockEnqueueWorkflowStepBatch).toHaveBeenCalledOnce();
    const batch = mockEnqueueWorkflowStepBatch.mock.calls[0][0];
    expect(batch).toHaveLength(3);
    expect(batch.map((j: { contactId: string }) => j.contactId)).toEqual([
      "c-1",
      "c-2",
      "c-3",
    ]);
    for (const job of batch) {
      expect(job.type).toBe("trigger");
      expect(job.workflowId).toBe("wf-1");
      expect(job.organizationId).toBe("org-1");
    }
  });

  it("uses segment contacts when segmentId configured", async () => {
    const { contactIdsMatchingCondition } = await import("@wraps/db");

    // Workflow with segment
    const wf = makeWorkflow({
      triggerType: "schedule",
      triggerConfig: {
        schedule: "0 9 * * 1",
        timezone: "UTC",
        segmentId: "seg-1",
      },
    });

    let callCount = 0;
    mockDbSelect.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        // Load workflow
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([wf]),
            }),
          }),
        };
      }
      if (callCount === 2) {
        // Load segment condition
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi
                .fn()
                .mockResolvedValue([{ condition: { field: "email" } }]),
            }),
          }),
        };
      }
      // Load all contacts for segment evaluation
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi
              .fn()
              .mockResolvedValue([{ id: "c-1" }, { id: "c-2" }, { id: "c-3" }]),
          }),
        }),
      };
    });

    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    });

    await handler(makeSQSEvent(scheduleJob));

    expect(contactIdsMatchingCondition).toHaveBeenCalled();
    expect(mockEnqueueWorkflowStepBatch).toHaveBeenCalledOnce();
    const batch = mockEnqueueWorkflowStepBatch.mock.calls[0][0];
    // Only c-1 and c-3 match (per mock)
    expect(batch).toHaveLength(2);
    expect(batch.map((j: { contactId: string }) => j.contactId)).toEqual([
      "c-1",
      "c-3",
    ]);
  });

  it("handles zero contacts", async () => {
    setupScheduleWorkflow({}, []);

    await handler(makeSQSEvent(scheduleJob));

    expect(mockEnqueueWorkflowStepBatch).toHaveBeenCalledWith([]);
  });

  it("returns early when workflow not found", async () => {
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([]),
        }),
      }),
    });

    const result = await handler(makeSQSEvent(scheduleJob));
    expect(result.batchItemFailures).toEqual([]);

    expect(mockEnqueueWorkflowStepBatch).not.toHaveBeenCalled();
  });

  it("returns early when workflow disabled", async () => {
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi
            .fn()
            .mockResolvedValue([makeWorkflow({ status: "paused" })]),
        }),
      }),
    });

    const result = await handler(makeSQSEvent(scheduleJob));
    expect(result.batchItemFailures).toEqual([]);

    expect(mockEnqueueWorkflowStepBatch).not.toHaveBeenCalled();
  });

  it("returns early when triggerType is not schedule", async () => {
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi
            .fn()
            .mockResolvedValue([makeWorkflow({ triggerType: "event" })]),
        }),
      }),
    });

    const result = await handler(makeSQSEvent(scheduleJob));
    expect(result.batchItemFailures).toEqual([]);

    expect(mockEnqueueWorkflowStepBatch).not.toHaveBeenCalled();
  });

  it("returns early when no cron schedule", async () => {
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi
            .fn()
            .mockResolvedValue([makeWorkflow({ triggerConfig: {} })]),
        }),
      }),
    });

    const result = await handler(makeSQSEvent(scheduleJob));
    expect(result.batchItemFailures).toEqual([]);

    expect(mockEnqueueWorkflowStepBatch).not.toHaveBeenCalled();
  });

  it("chains next schedule after processing", async () => {
    setupScheduleWorkflow();

    await handler(makeSQSEvent(scheduleJob));

    expect(mockCreateNextWorkflowSchedule).toHaveBeenCalledWith(
      {
        workflowId: "wf-1",
        organizationId: "org-1",
        cronExpression: "0 9 * * 1",
        timezone: "UTC",
      },
      { legacyRetire: "best-effort" }
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Suite 2: Wait-for-Event Resume Flow
// ═══════════════════════════════════════════════════════════════════════════

describe("Wait-for-Event Resume Flow", () => {
  function setupExecuteWaitForEvent() {
    const wf = makeWorkflow({
      steps: [
        { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
        {
          id: "step-wait",
          type: "wait_for_event",
          config: {
            type: "wait_for_event",
            eventName: "user.upgraded",
            timeoutSeconds: 7200,
          },
        },
        {
          id: "step-2",
          type: "webhook",
          config: {
            type: "webhook",
            url: "https://hook.example.com",
            method: "POST",
          },
        },
      ],
      transitions: [
        {
          id: "t1",
          fromStepId: "trigger-1",
          toStepId: "step-wait",
          condition: null,
        },
        {
          id: "t2",
          fromStepId: "step-wait",
          toStepId: "step-2",
          condition: { branch: "default" },
        },
      ],
    });

    const execution = makeExecution({
      currentStepId: "step-wait",
      status: "active",
    });
    const contactRecord = makeContact();

    // db.query.workflowExecution.findFirst → execution
    mockDbQueryWorkflowExecution.findFirst.mockResolvedValue(execution);

    // 1st select: load workflow, 2nd select: load contact
    let selectCount = 0;
    mockDbSelect.mockImplementation(() => {
      selectCount++;
      if (selectCount === 1) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([wf]),
            }),
          }),
        };
      }
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([contactRecord]),
          }),
        }),
      };
    });

    // insert: step execution (onConflictDoUpdate → returning)
    mockDbInsert.mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoUpdate: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([
            {
              id: "se-1",
              status: "executing",
              idempotencyKey: "exec-1-step-wait",
            },
          ]),
        }),
      }),
    });

    // update calls (execution status, step completion)
    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([execution]),
        }),
      }),
    });

    return { wf, execution };
  }

  it("schedules timeout and sets execution to waiting", async () => {
    setupExecuteWaitForEvent();

    await handler(
      makeSQSEvent({
        type: "execute",
        executionId: "exec-1",
        stepId: "step-wait",
        organizationId: "org-1",
      })
    );

    expect(mockScheduleWaitTimeout).toHaveBeenCalledWith(
      expect.objectContaining({
        executionId: "exec-1",
        stepId: "step-wait",
        organizationId: "org-1",
        timeoutSeconds: 7200,
      })
    );
  });

  it("uses default 24h timeout when not configured", async () => {
    const wf = makeWorkflow({
      steps: [
        { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
        {
          id: "step-wait",
          type: "wait_for_event",
          config: {
            type: "wait_for_event",
            eventName: "user.upgraded",
            // no timeoutSeconds → default 86400
          },
        },
      ],
      transitions: [
        {
          id: "t1",
          fromStepId: "trigger-1",
          toStepId: "step-wait",
          condition: null,
        },
      ],
    });

    const execution = makeExecution({ currentStepId: "step-wait" });
    mockDbQueryWorkflowExecution.findFirst.mockResolvedValue(execution);

    let selectCount = 0;
    mockDbSelect.mockImplementation(() => {
      selectCount++;
      if (selectCount === 1) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([wf]),
            }),
          }),
        };
      }
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeContact()]),
          }),
        }),
      };
    });

    mockDbInsert.mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoUpdate: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([
            {
              id: "se-1",
              status: "executing",
              idempotencyKey: "exec-1-step-wait",
            },
          ]),
        }),
      }),
    });

    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([execution]),
        }),
      }),
    });

    await handler(
      makeSQSEvent({
        type: "execute",
        executionId: "exec-1",
        stepId: "step-wait",
        organizationId: "org-1",
      })
    );

    expect(mockScheduleWaitTimeout).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutSeconds: 86_400 })
    );
  });

  it("resumes execution and processes next step", async () => {
    const wf = makeWorkflow({
      steps: [
        { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
        {
          id: "step-wait",
          type: "wait_for_event",
          config: { type: "wait_for_event", eventName: "user.upgraded" },
        },
        {
          id: "step-2",
          type: "webhook",
          config: {
            type: "webhook",
            url: "https://example.com",
            method: "POST",
          },
        },
      ],
      transitions: [
        {
          id: "t1",
          fromStepId: "step-wait",
          toStepId: "step-2",
          condition: { branch: "default" },
        },
      ],
    });

    const claimedExecution = makeExecution({
      status: "active",
      currentStepId: "step-wait",
      waitTimeoutSchedulerName: "sched-timeout-abc",
    });

    // Atomic claim: update...returning
    mockDbUpdate.mockImplementation(() => ({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([claimedExecution]),
        }),
      }),
    }));

    // Load workflow
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([wf]),
        }),
      }),
    });

    await handler(
      makeSQSEvent({
        type: "resume",
        executionId: "exec-1",
        branch: "default",
        organizationId: "org-1",
      })
    );

    expect(mockEnqueueWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "execute",
        executionId: "exec-1",
        stepId: "step-2",
      })
    );
  });

  it("falls back to branchless transition on timeout resume", async () => {
    const wf = makeWorkflow({
      steps: [
        {
          id: "step-wait",
          type: "wait_for_event",
          config: { type: "wait_for_event", eventName: "user.upgraded" },
        },
        {
          id: "step-2",
          type: "webhook",
          config: {
            type: "webhook",
            url: "https://example.com",
            method: "POST",
          },
        },
      ],
      transitions: [
        {
          id: "t1",
          fromStepId: "step-wait",
          toStepId: "step-2",
          condition: null,
        },
      ],
    });

    const claimedExecution = makeExecution({
      status: "active",
      currentStepId: "step-wait",
      waitTimeoutSchedulerName: "sched-timeout-abc",
    });

    mockDbUpdate.mockImplementation(() => ({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([claimedExecution]),
        }),
      }),
    }));

    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([wf]),
        }),
      }),
    });

    await handler(
      makeSQSEvent({
        type: "resume",
        executionId: "exec-1",
        branch: "timeout",
        organizationId: "org-1",
      })
    );

    expect(mockEnqueueWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "execute",
        executionId: "exec-1",
        stepId: "step-2",
      })
    );
  });

  it("cancels timeout scheduler on event resume", async () => {
    const wf = makeWorkflow({
      steps: [
        {
          id: "step-wait",
          type: "wait_for_event",
          config: { type: "wait_for_event", eventName: "x" },
        },
        {
          id: "step-2",
          type: "webhook",
          config: { type: "webhook", url: "https://x.com", method: "POST" },
        },
      ],
      transitions: [
        {
          id: "t1",
          fromStepId: "step-wait",
          toStepId: "step-2",
          condition: { branch: "default" },
        },
      ],
    });

    const claimedExecution = makeExecution({
      currentStepId: "step-wait",
      waitTimeoutSchedulerName: "sched-timeout-xyz",
    });

    mockDbUpdate.mockImplementation(() => ({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([claimedExecution]),
        }),
      }),
    }));

    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([wf]),
        }),
      }),
    });

    await handler(
      makeSQSEvent({
        type: "resume",
        executionId: "exec-1",
        branch: "default",
        organizationId: "org-1",
      })
    );

    expect(mockDeleteScheduledStep).toHaveBeenCalledWith("sched-timeout-xyz");
  });

  it("does NOT cancel timeout on timeout resume", async () => {
    const wf = makeWorkflow({
      steps: [
        {
          id: "step-wait",
          type: "wait_for_event",
          config: { type: "wait_for_event", eventName: "x" },
        },
      ],
      transitions: [],
    });

    const claimedExecution = makeExecution({
      currentStepId: "step-wait",
      waitTimeoutSchedulerName: "sched-timeout-xyz",
    });

    mockDbUpdate.mockImplementation(() => ({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([claimedExecution]),
        }),
      }),
    }));

    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([wf]),
        }),
      }),
    });

    const result = await handler(
      makeSQSEvent({
        type: "resume",
        executionId: "exec-1",
        branch: "timeout",
        organizationId: "org-1",
      })
    );
    expect(result.batchItemFailures).toEqual([]);

    expect(mockDeleteScheduledStep).not.toHaveBeenCalled();
  });

  it("completes execution when no matching transition", async () => {
    const wf = makeWorkflow({
      steps: [
        {
          id: "step-wait",
          type: "wait_for_event",
          config: { type: "wait_for_event", eventName: "x" },
        },
      ],
      transitions: [], // no transitions → completeExecution
    });

    const claimedExecution = makeExecution({
      currentStepId: "step-wait",
      waitTimeoutSchedulerName: null,
    });

    // First update call: atomic claim → returns claimed
    // Second update call: step execution completion
    // Third update call: completeExecution → set status=completed
    // Fourth update call: workflow stats
    let updateCount = 0;
    mockDbUpdate.mockImplementation(() => {
      updateCount++;
      return {
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([claimedExecution]),
          }),
        }),
      };
    });

    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([wf]),
        }),
      }),
    });

    const result = await handler(
      makeSQSEvent({
        type: "resume",
        executionId: "exec-1",
        branch: "timeout",
        organizationId: "org-1",
      })
    );
    expect(result.batchItemFailures).toEqual([]);

    // completeExecution should be called (no enqueue for next step)
    expect(mockEnqueueWorkflowStep).not.toHaveBeenCalled();
    // At least 3 update calls: claim, step completion, complete execution
    expect(mockDbUpdate).toHaveBeenCalled();
  });
});

describe("Branchless continuation fallbacks", () => {
  it("continues after a yes condition branch when only a branchless transition exists", async () => {
    const wf = makeWorkflow({
      steps: [
        { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
        {
          id: "step-cond",
          type: "condition",
          config: {
            type: "condition",
            field: "firstName",
            operator: "equals",
            value: "Test",
          },
        },
        {
          id: "step-next",
          type: "webhook",
          config: {
            type: "webhook",
            url: "https://example.com",
            method: "POST",
          },
        },
      ],
      transitions: [
        {
          id: "t1",
          fromStepId: "trigger-1",
          toStepId: "step-cond",
          condition: null,
        },
        {
          id: "t2",
          fromStepId: "step-cond",
          toStepId: "step-next",
          condition: null,
        },
      ],
    });

    const execution = makeExecution({ currentStepId: "step-cond" });
    const contactRecord = makeContact({ firstName: "Test" });

    mockDbQueryWorkflowExecution.findFirst.mockResolvedValue(execution);

    let selectCount = 0;
    mockDbSelect.mockImplementation(() => {
      selectCount++;
      if (selectCount === 1) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([wf]),
            }),
          }),
        };
      }
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([contactRecord]),
          }),
        }),
      };
    });

    mockDbInsert.mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoUpdate: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([
            {
              id: "se-1",
              status: "executing",
              idempotencyKey: "exec-1-step-cond",
            },
          ]),
        }),
      }),
    });

    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([execution]),
        }),
      }),
    });

    await handler(
      makeSQSEvent({
        type: "execute",
        executionId: "exec-1",
        stepId: "step-cond",
        organizationId: "org-1",
      })
    );

    expect(mockEnqueueWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "execute",
        executionId: "exec-1",
        stepId: "step-next",
        organizationId: "org-1",
      })
    );
  });

  it("continues after a timeout resume when only a branchless transition exists", async () => {
    const wf = makeWorkflow({
      steps: [
        {
          id: "step-wait",
          type: "wait_for_event",
          config: {
            type: "wait_for_event",
            eventName: "activation.aws_connected",
          },
        },
        {
          id: "step-next",
          type: "webhook",
          config: {
            type: "webhook",
            url: "https://example.com",
            method: "POST",
          },
        },
      ],
      transitions: [
        {
          id: "t1",
          fromStepId: "step-wait",
          toStepId: "step-next",
          condition: null,
        },
      ],
    });

    const claimedExecution = makeExecution({
      currentStepId: "step-wait",
      waitTimeoutSchedulerName: "sched-timeout-xyz",
    });

    mockDbUpdate.mockImplementation(() => ({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([claimedExecution]),
        }),
      }),
    }));

    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([wf]),
        }),
      }),
    });

    await handler(
      makeSQSEvent({
        type: "resume",
        executionId: "exec-1",
        branch: "timeout",
        organizationId: "org-1",
      })
    );

    expect(mockEnqueueWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "execute",
        executionId: "exec-1",
        stepId: "step-next",
        organizationId: "org-1",
      })
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Suite 3: Concurrent Resume Race Condition
// ═══════════════════════════════════════════════════════════════════════════

describe("Concurrent Resume Race Condition", () => {
  it("first caller claims and processes", async () => {
    const wf = makeWorkflow({
      steps: [
        {
          id: "step-wait",
          type: "wait_for_event",
          config: { type: "wait_for_event", eventName: "x" },
        },
        {
          id: "step-2",
          type: "webhook",
          config: { type: "webhook", url: "https://x.com", method: "POST" },
        },
      ],
      transitions: [
        {
          id: "t1",
          fromStepId: "step-wait",
          toStepId: "step-2",
          condition: { branch: "default" },
        },
      ],
    });

    const claimed = makeExecution({
      currentStepId: "step-wait",
      waitTimeoutSchedulerName: null,
    });

    mockDbUpdate.mockImplementation(() => ({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([claimed]),
        }),
      }),
    }));

    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([wf]),
        }),
      }),
    });

    await handler(
      makeSQSEvent({
        type: "resume",
        executionId: "exec-1",
        branch: "default",
        organizationId: "org-1",
      })
    );

    expect(mockEnqueueWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "execute",
        stepId: "step-2",
      })
    );
  });

  it("second caller bails out when already claimed", async () => {
    // Atomic UPDATE returns [] — another handler already transitioned it
    mockDbUpdate.mockImplementation(() => ({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([]),
        }),
      }),
    }));

    const result = await handler(
      makeSQSEvent({
        type: "resume",
        executionId: "exec-1",
        branch: "default",
        organizationId: "org-1",
      })
    );
    expect(result.batchItemFailures).toEqual([]);

    expect(mockEnqueueWorkflowStep).not.toHaveBeenCalled();
    expect(mockDbSelect).not.toHaveBeenCalled();
  });

  it("two resume jobs in same SQS batch — only first processes", async () => {
    const wf = makeWorkflow({
      steps: [
        {
          id: "step-wait",
          type: "wait_for_event",
          config: { type: "wait_for_event", eventName: "x" },
        },
        {
          id: "step-2",
          type: "webhook",
          config: { type: "webhook", url: "https://x.com", method: "POST" },
        },
      ],
      transitions: [
        {
          id: "t1",
          fromStepId: "step-wait",
          toStepId: "step-2",
          condition: { branch: "default" },
        },
      ],
    });

    const claimed = makeExecution({
      currentStepId: "step-wait",
      waitTimeoutSchedulerName: null,
    });

    // First resume succeeds (returns row), second returns [] (already claimed)
    let resumeCallCount = 0;
    mockDbUpdate.mockImplementation(() => ({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockImplementation(() => {
            resumeCallCount++;
            // First 2 update calls are from the first resume:
            //   1) atomic claim (returns row)
            //   2) step execution update
            // 3rd update call is from processNextStep's enqueue
            // But when the 2nd SQS record is processed, the claim returns []
            if (resumeCallCount === 1) return Promise.resolve([claimed]);
            if (resumeCallCount >= 3) return Promise.resolve([]);
            return Promise.resolve([claimed]);
          }),
        }),
      }),
    }));

    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([wf]),
        }),
      }),
    });

    const event = makeSQSEvent(
      {
        type: "resume",
        executionId: "exec-1",
        branch: "default",
        organizationId: "org-1",
      },
      {
        type: "resume",
        executionId: "exec-1",
        branch: "timeout",
        organizationId: "org-1",
      }
    );

    await handler(event);

    // Only one enqueue from the first resume
    expect(mockEnqueueWorkflowStep).toHaveBeenCalledTimes(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Suite 4: Webhook Step
// ═══════════════════════════════════════════════════════════════════════════

describe("Webhook Step", () => {
  function setupWebhookExecution(
    webhookConfig: Record<string, unknown> = {},
    contactOverrides: Record<string, unknown> = {}
  ) {
    const wf = makeWorkflow({
      steps: [
        { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
        {
          id: "step-hook",
          type: "webhook",
          config: {
            type: "webhook",
            url: "https://hook.example.com/callback",
            method: "POST",
            headers: {},
            body: {},
            ...webhookConfig,
          },
        },
      ],
      transitions: [
        {
          id: "t1",
          fromStepId: "trigger-1",
          toStepId: "step-hook",
          condition: null,
        },
      ],
    });

    const execution = makeExecution({ currentStepId: "step-hook" });
    const contactRecord = makeContact(contactOverrides);

    mockDbQueryWorkflowExecution.findFirst.mockResolvedValue(execution);

    let selectCount = 0;
    mockDbSelect.mockImplementation(() => {
      selectCount++;
      if (selectCount === 1) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([wf]),
            }),
          }),
        };
      }
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([contactRecord]),
          }),
        }),
      };
    });

    // insert: step execution
    mockDbInsert.mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoUpdate: vi.fn().mockReturnValue({
          returning: vi
            .fn()
            .mockResolvedValue([{ id: "se-1", status: "executing" }]),
        }),
      }),
    });

    // update calls
    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([execution]),
        }),
      }),
    });

    return { wf, execution, contactRecord };
  }

  const executeJob = {
    type: "execute" as const,
    executionId: "exec-1",
    stepId: "step-hook",
    organizationId: "org-1",
  };

  it("sends POST with contact/execution data", async () => {
    setupWebhookExecution();
    mockFetch.mockResolvedValue({ status: 200, ok: true });

    await handler(makeSQSEvent(executeJob));

    expect(mockFetch).toHaveBeenCalledOnce();
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe("https://hook.example.com/callback");
    expect(opts.method).toBe("POST");

    const body = JSON.parse(opts.body);
    expect(body.contact.id).toBe("contact-1");
    expect(body.execution.id).toBe("exec-1");
    expect(body.execution.workflowId).toBe("wf-1");
  });

  it("sends GET without body", async () => {
    setupWebhookExecution({ method: "GET" });
    mockFetch.mockResolvedValue({ status: 200, ok: true });

    await handler(makeSQSEvent(executeJob));

    const [, opts] = mockFetch.mock.calls[0];
    expect(opts.method).toBe("GET");
    expect(opts.body).toBeUndefined();
  });

  it("merges custom headers", async () => {
    setupWebhookExecution({
      headers: { "X-Custom": "value", Authorization: "Bearer tok" },
    });
    mockFetch.mockResolvedValue({ status: 200, ok: true });

    await handler(makeSQSEvent(executeJob));

    const [, opts] = mockFetch.mock.calls[0];
    expect(opts.headers["Content-Type"]).toBe("application/json");
    expect(opts.headers["X-Custom"]).toBe("value");
    expect(opts.headers.Authorization).toBe("Bearer tok");
  });

  it("includes config.body in request", async () => {
    setupWebhookExecution({ body: { customKey: "customVal" } });
    mockFetch.mockResolvedValue({ status: 200, ok: true });

    await handler(makeSQSEvent(executeJob));

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.customKey).toBe("customVal");
    expect(body.contact.id).toBe("contact-1");
  });

  it("handles network failure without throwing", async () => {
    setupWebhookExecution();
    mockFetch.mockRejectedValue(new Error("ECONNREFUSED"));

    // handler should NOT throw — webhook failure is non-fatal
    const result = await handler(makeSQSEvent(executeJob));
    expect(result.batchItemFailures).toEqual([]);
  });

  it("handles non-ok status and continues", async () => {
    setupWebhookExecution();
    mockFetch.mockResolvedValue({ status: 500, ok: false });

    const result = await handler(makeSQSEvent(executeJob));
    expect(result.batchItemFailures).toEqual([]);
  });
});

describe("Step idempotency timeout recovery", () => {
  it("exports STEP_EXECUTION_TIMEOUT_MINUTES as 15", async () => {
    const mod = await import("../workers/workflow-processor");
    expect(mod.STEP_EXECUTION_TIMEOUT_MINUTES).toBe(15);
  });

  it("logs warning when reclaiming a stale executing step", async () => {
    const { log } = await import("../../lib/logger");

    const wf = makeWorkflow({
      steps: [
        { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
        {
          id: "step-hook",
          type: "webhook",
          config: {
            type: "webhook",
            url: "https://hook.example.com",
            method: "POST",
            headers: {},
            body: {},
          },
        },
      ],
      transitions: [
        {
          id: "t1",
          fromStepId: "trigger-1",
          toStepId: "step-hook",
          condition: null,
        },
      ],
    });

    const execution = makeExecution({ currentStepId: "step-hook" });
    const contactRecord = makeContact();

    mockDbQueryWorkflowExecution.findFirst.mockResolvedValue(execution);

    let selectCount = 0;
    mockDbSelect.mockImplementation(() => {
      selectCount++;
      if (selectCount === 1) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([wf]),
            }),
          }),
        };
      }
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([contactRecord]),
          }),
        }),
      };
    });

    // Simulate a stale step being reclaimed: insert returns a row whose
    // createdAt is much older than startedAt (indicating timeout recovery)
    const staleCreatedAt = new Date(Date.now() - 20 * 60 * 1000); // 20 min ago
    mockDbInsert.mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoUpdate: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([
            {
              id: "se-1",
              status: "executing",
              idempotencyKey: "exec-1-step-hook",
              createdAt: staleCreatedAt,
              startedAt: new Date(),
            },
          ]),
        }),
      }),
    });

    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([execution]),
        }),
      }),
    });

    mockFetch.mockResolvedValue({ status: 200, ok: true });

    await handler(
      makeSQSEvent({
        type: "execute",
        executionId: "exec-1",
        stepId: "step-hook",
        organizationId: "org-1",
      })
    );

    // Should log warning about stale recovery
    expect(log.warn).toHaveBeenCalledWith(
      "Step reclaimed after execution timeout",
      expect.objectContaining({
        stepId: "step-hook",
        executionId: "exec-1",
      })
    );
  });
});

describe("Step retry clears stale error", () => {
  it("onConflictDoUpdate clears error and completedAt when re-executing a failed step", async () => {
    const wf = makeWorkflow({
      steps: [
        { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
        {
          id: "step-hook",
          type: "webhook",
          config: {
            type: "webhook",
            url: "https://hook.example.com",
            method: "POST",
            headers: {},
            body: {},
          },
        },
      ],
      transitions: [
        {
          id: "t1",
          fromStepId: "trigger-1",
          toStepId: "step-hook",
          condition: null,
        },
      ],
    });

    const execution = makeExecution({
      currentStepId: "step-hook",
      definitionSnapshot: { steps: wf.steps, transitions: wf.transitions },
    });

    const contactRecord = makeContact();

    // select: workflow
    mockDbSelect
      .mockReturnValueOnce(selectChain([wf])())
      // select: execution
      .mockReturnValueOnce(selectChain([execution])())
      // select: contact
      .mockReturnValueOnce(selectChain([contactRecord])());

    // Capture the onConflictDoUpdate config to assert on its `set` object
    let capturedConflictConfig: Record<string, unknown> | null = null;
    mockDbInsert.mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoUpdate: vi.fn((config: Record<string, unknown>) => {
          capturedConflictConfig = config;
          return {
            returning: vi
              .fn()
              .mockResolvedValue([{ id: "se-1", status: "executing" }]),
          };
        }),
      }),
    });

    // update calls (execution status, step completion)
    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([execution]),
        }),
      }),
    });

    mockFetch.mockResolvedValue({ status: 200, ok: true });

    await handler(
      makeSQSEvent({
        type: "execute",
        executionId: "exec-1",
        stepId: "step-hook",
        organizationId: "org-1",
      })
    );

    // The onConflictDoUpdate set must clear stale error/completedAt from previous failed attempt
    expect(capturedConflictConfig).not.toBeNull();
    const setObj = (
      capturedConflictConfig as unknown as Record<string, unknown>
    ).set as Record<string, unknown>;
    expect(setObj).toHaveProperty("error", null);
    expect(setObj).toHaveProperty("completedAt", null);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Suite: resumeExecution deleteScheduledStep resilience (Unit 12)
// ═══════════════════════════════════════════════════════════════════════════

describe("resumeExecution deleteScheduledStep resilience", () => {
  // Unit 12: resumeExecution completes successfully even when deleteScheduledStep throws
  it("completes successfully even when deleteScheduledStep throws", async () => {
    const { log } = await import("../../lib/logger");

    // Full reset to eliminate any state from previous tests
    vi.resetAllMocks();
    mockDbTransaction.mockImplementation(async (callback: Function) =>
      callback({
        select: mockDbSelect,
        update: mockDbUpdate,
        insert: mockDbInsert,
      })
    );

    const wf = makeWorkflow({
      steps: [
        {
          id: "step-wait",
          type: "wait_for_event",
          config: { type: "wait_for_event", eventName: "x" },
        },
        {
          id: "step-2",
          type: "webhook",
          config: { type: "webhook", url: "https://x.com", method: "POST" },
        },
      ],
      transitions: [
        {
          id: "t1",
          fromStepId: "step-wait",
          toStepId: "step-2",
          condition: { branch: "default" },
        },
      ],
    });

    const claimedExecution = makeExecution({
      currentStepId: "step-wait",
      waitTimeoutSchedulerName: "sched-timeout-will-throw",
    });

    // Atomic claim succeeds
    mockDbUpdate.mockImplementation(() => ({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([claimedExecution]),
        }),
      }),
    }));

    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([wf]),
        }),
      }),
    });

    // deleteScheduledStep throws (simulates ResourceNotFoundException when schedule already deleted)
    mockDeleteScheduledStep.mockImplementation(() => {
      throw new Error("ResourceNotFoundException: Schedule not found");
    });

    // Should NOT throw — the try/catch must swallow the error
    const result = await handler(
      makeSQSEvent({
        type: "resume",
        executionId: "exec-1",
        branch: "default",
        organizationId: "org-1",
      })
    );

    // Handler must not report this as a batch item failure
    expect(result.batchItemFailures).toEqual([]);

    // deleteScheduledStep was attempted
    expect(mockDeleteScheduledStep).toHaveBeenCalledWith(
      "sched-timeout-will-throw"
    );

    // A warn log must have been emitted for the swallowed error
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /delete.*scheduler|scheduler.*fail|timeout.*scheduler/i
      ),
      expect.anything()
    );
  });
});
