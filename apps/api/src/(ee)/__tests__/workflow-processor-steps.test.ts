/**
 * Workflow Processor Step Handler Tests
 *
 * Tests individual step handlers via `handler(type:"execute")` and direct
 * import for exported helpers. Covers: processStep edge cases, send_email,
 * send_sms, delay, condition, update_contact, wait_for_email_engagement,
 * subscribe_topic, unsubscribe_topic.
 */

import { Agent } from "undici";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withWorkflowQueries } from "../../__tests__/__helpers__/workflow-queries";

import {
  makeContact,
  makeExecution,
  makeSQSEvent,
  makeWorkflow,
} from "./fixtures/workflow-fixtures";

// ─────────────────────────────────────────────────────────────────────────────
// Module-level mocks
// ─────────────────────────────────────────────────────────────────────────────

const mockEnqueueWorkflowStep = vi.fn();
const mockEnqueueWorkflowStepBatch = vi.fn();
const mockScheduleWaitTimeout = vi.fn().mockResolvedValue("sched-wait-123");
const mockScheduleWorkflowStep = vi.fn().mockResolvedValue("sched-step-123");
const mockDeleteScheduledStep = vi.fn();
const mockCreateNextWorkflowSchedule = vi.fn();
const mockFetch = vi.fn();

// Track SES/SMS send calls via constructor capture
const sesSendCalls: unknown[][] = [];
const smsSendCalls: unknown[][] = [];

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

let sesSendOverride: (() => Promise<unknown>) | null = null;

vi.mock("@aws-sdk/client-sesv2", () => {
  class MockSESv2Client {
    send(...args: unknown[]) {
      sesSendCalls.push(args);
      if (sesSendOverride) return sesSendOverride();
      return Promise.resolve({ MessageId: "ses-msg-1" });
    }
  }
  // biome-ignore lint: constructor returns input for pass-through
  function SendEmailCommand(this: unknown, input: unknown) {
    return input;
  }
  return { SESv2Client: MockSESv2Client, SendEmailCommand };
});

vi.mock("@aws-sdk/client-pinpoint-sms-voice-v2", () => {
  class MockPinpointSMSVoiceV2Client {
    send(...args: unknown[]) {
      smsSendCalls.push(args);
      return Promise.resolve({ MessageId: "sms-msg-1" });
    }
  }
  // biome-ignore lint: constructor returns input for pass-through
  function SendTextMessageCommand(this: unknown, input: unknown) {
    return input;
  }
  return {
    PinpointSMSVoiceV2Client: MockPinpointSMSVoiceV2Client,
    SendTextMessageCommand,
  };
});

vi.mock("@react-email/render", () => ({
  toPlainText: vi.fn().mockReturnValue("plain text fallback"),
}));

vi.mock("@wraps/email", async () => {
  // Real implementations for the pure transforms: the send paths now depend
  // on transformVariablesForSes converting authoring syntax ({{var|fallback}},
  // dotted paths) before local rendering — an identity mock would hide a
  // regression where untransformed syntax reaches the renderer.
  const actual =
    await vi.importActual<typeof import("@wraps/email")>("@wraps/email");
  return {
    generateSESTemplateName: vi.fn().mockReturnValue("ses-tmpl-name"),
    // Real resolveAppUrl: it deliberately throws rather than defaulting to the
    // Wraps platform, and a stub returning a URL would hide that.
    resolveAppUrl: actual.resolveAppUrl,
    SESTemplateNotOwnedError: actual.SESTemplateNotOwnedError,
    transformVariablesForSes: vi.fn(actual.transformVariablesForSes),
    toSesVariableName: vi.fn(actual.toSesVariableName),
    upsertSESTemplate: vi.fn(),
  };
});

vi.mock("handlebars", () => ({
  default: {
    compile: vi
      .fn()
      .mockReturnValue(
        (data: Record<string, string>) => `compiled:${JSON.stringify(data)}`
      ),
  },
}));

vi.mock("../../lib/activation-tracking", () => ({
  trackFirstEmailSent: vi.fn(),
}));

vi.mock("../../lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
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

vi.mock("../../services/workflow-scheduler", () => ({
  createNextWorkflowSchedule: mockCreateNextWorkflowSchedule,
}));

vi.mock("@wraps/db", async () => {
  const actual = await vi.importActual<typeof import("@wraps/db")>("@wraps/db");
  const mocked = withWorkflowQueries({
    ...actual,
    db: {
      select: mockDbSelect,
      update: mockDbUpdate,
      insert: mockDbInsert,
      transaction: mockDbTransaction,
      query: { workflowExecution: mockDbQueryWorkflowExecution },
    },
    contactIdsMatchingCondition: vi.fn().mockResolvedValue([]),
    sql: (strings: TemplateStringsArray, ..._values: unknown[]) => ({
      sql: strings.join("?"),
    }),
  });
  return {
    ...mocked,
    updateContactTopics: vi.fn(mocked.updateContactTopics),
    findExecutionAllTenants: async () =>
      (await mockDbQueryWorkflowExecution.findFirst()) ?? null,
  };
});

const mockDnsLookup = vi
  .fn()
  .mockResolvedValue({ address: "93.184.216.34", family: 4 });
vi.mock("node:dns/promises", () => ({
  default: { lookup: mockDnsLookup },
  lookup: mockDnsLookup,
}));

vi.stubGlobal("fetch", mockFetch);

// Recipient-facing link bases have no platform fallback — the send step throws
// unless the deployment configures its own URLs.
process.env.API_BASE_URL = "https://api.test.local";

const {
  handler,
  handleUpdateContact,
  handleWaitForEmailEngagement,
  handleWebhook,
} = await import("../workers/workflow-processor");

const { updateContactTopics: mockUpdateContactTopics } = await import(
  "@wraps/db"
);

const { trackFirstEmailSent: mockTrackFirstEmailSent } = await import(
  "../../lib/activation-tracking"
);

// ─────────────────────────────────────────────────────────────────────────────
// Shared helpers
// ─────────────────────────────────────────────────────────────────────────────

function setupProcessStep(opts: {
  execution?: Record<string, unknown>;
  workflow?: Record<string, unknown>;
  contact?: Record<string, unknown>;
  stepExecStatus?: string;
}) {
  const exec = makeExecution(opts.execution);
  // Steps tests need a valid defaultFrom for send_email/send_sms steps
  const wf = makeWorkflow({
    defaultFrom: "noreply@test.com",
    defaultFromName: "Test",
    ...opts.workflow,
  });
  const ct = makeContact(opts.contact);

  mockDbQueryWorkflowExecution.findFirst.mockResolvedValue(exec);

  let selectCallCount = 0;
  mockDbSelect.mockImplementation(() => {
    selectCallCount++;
    if (selectCallCount === 1) {
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([wf]),
          }),
        }),
      };
    }
    if (selectCallCount === 2) {
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([ct]),
          }),
        }),
      };
    }
    // Default for step-handler-specific selects
    return {
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([]),
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      }),
    };
  });

  // Simulate ON CONFLICT ... WHERE behavior:
  // - "executing" (first claim): returns the new row
  // - "completed" or "already_executing": WHERE rejects → empty RETURNING
  const isBlocked =
    opts.stepExecStatus === "completed" ||
    opts.stepExecStatus === "already_executing";
  mockDbInsert.mockReturnValue({
    values: vi.fn().mockReturnValue({
      onConflictDoUpdate: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue(
          isBlocked
            ? []
            : [
                {
                  id: "se-1",
                  status: "executing",
                  idempotencyKey: `${exec.id}-${exec.currentStepId}`,
                },
              ]
        ),
      }),
      onConflictDoNothing: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([]),
      }),
    }),
  });

  mockDbUpdate.mockReturnValue({
    set: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([exec]),
      }),
    }),
  });

  return { exec, wf, ct };
}

/** The step completed and stored why it sent nothing. A step that threw has no such result. */
function expectSkipRecorded(reason: string) {
  expect(mockDbUpdate.mock.results[0]?.value.set).toHaveBeenCalledWith(
    expect.objectContaining({
      status: "completed",
      result: expect.objectContaining({ skipped: true, reason }),
    })
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockFetch.mockReset();
  mockDnsLookup.mockResolvedValue({ address: "93.184.216.34", family: 4 });
  sesSendCalls.length = 0;
  smsSendCalls.length = 0;
  sesSendOverride = null;
  mockDbTransaction.mockImplementation(async (callback: Function) =>
    callback({
      select: mockDbSelect,
      update: mockDbUpdate,
      insert: mockDbInsert,
    })
  );
});

// Tests below stub link-base env vars; restore them so sibling files in the
// same vitest process are not poisoned.
afterEach(() => {
  vi.unstubAllEnvs();
});

// ═══════════════════════════════════════════════════════════════════════════
// Suite 1: processStep edge cases
// ═══════════════════════════════════════════════════════════════════════════

describe("processStep edge cases", () => {
  const executeJob = (stepId = "step-1") => ({
    type: "execute" as const,
    executionId: "exec-1",
    stepId,
    organizationId: "org-1",
  });

  it("returns early when execution not found", async () => {
    mockDbQueryWorkflowExecution.findFirst.mockResolvedValue(null);
    const result = await handler(makeSQSEvent(executeJob()));
    expect(result.batchItemFailures).toEqual([]);
    expect(mockDbSelect).not.toHaveBeenCalled();
  });

  it("returns early when execution completed", async () => {
    mockDbQueryWorkflowExecution.findFirst.mockResolvedValue(
      makeExecution({ status: "completed" })
    );
    const result = await handler(makeSQSEvent(executeJob()));
    expect(result.batchItemFailures).toEqual([]);
    expect(mockDbSelect).not.toHaveBeenCalled();
  });

  it("returns early when execution cancelled", async () => {
    mockDbQueryWorkflowExecution.findFirst.mockResolvedValue(
      makeExecution({ status: "cancelled" })
    );
    const result = await handler(makeSQSEvent(executeJob()));
    expect(result.batchItemFailures).toEqual([]);
    expect(mockDbSelect).not.toHaveBeenCalled();
  });

  it("fails execution when contact not found", async () => {
    mockDbQueryWorkflowExecution.findFirst.mockResolvedValue(makeExecution());
    let selectCount = 0;
    mockDbSelect.mockImplementation(() => {
      selectCount++;
      if (selectCount === 1) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([makeWorkflow()]),
            }),
          }),
        };
      }
      return {
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      };
    });
    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([makeExecution()]),
        }),
      }),
    });
    const result = await handler(makeSQSEvent(executeJob()));
    expect(result.batchItemFailures).toEqual([]);
    expect(mockDbUpdate).toHaveBeenCalled();
  });

  it("fails execution when step not in workflow", async () => {
    setupProcessStep({});
    const result = await handler(makeSQSEvent(executeJob("nonexistent-step")));
    expect(result.batchItemFailures).toEqual([]);
    expect(mockDbUpdate).toHaveBeenCalled();
  });

  it("skips when step already completed (idempotency)", async () => {
    setupProcessStep({ stepExecStatus: "completed" });
    const result = await handler(makeSQSEvent(executeJob()));
    expect(result.batchItemFailures).toEqual([]);
    expect(mockEnqueueWorkflowStep).not.toHaveBeenCalled();
  });

  it("skips when step already executing (concurrent race condition)", async () => {
    // Simulate: another SQS message already claimed this step.
    // ON CONFLICT ... WHERE status NOT IN ('executing','completed') fails,
    // so RETURNING gives back an empty array.
    const exec = makeExecution();
    const wf = makeWorkflow();
    const ct = makeContact();

    mockDbQueryWorkflowExecution.findFirst.mockResolvedValue(exec);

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
            limit: vi.fn().mockResolvedValue([ct]),
          }),
        }),
      };
    });

    // ON CONFLICT WHERE clause rejects → empty RETURNING
    mockDbInsert.mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoUpdate: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([]),
        }),
      }),
    });

    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([exec]),
        }),
      }),
    });

    mockFetch.mockResolvedValue({ status: 200, ok: true });

    const result = await handler(makeSQSEvent(executeJob()));

    // Step should NOT be executed — no fetch, no enqueue
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockEnqueueWorkflowStep).not.toHaveBeenCalled();
    // Should return SUCCESS (graceful skip), not a batchItemFailure
    expect(result.batchItemFailures).toEqual([]);
  });

  it("completes execution on exit step", async () => {
    setupProcessStep({
      workflow: {
        steps: [
          { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
          { id: "step-1", type: "exit", config: { type: "exit" } },
        ],
      },
      execution: { currentStepId: "step-1" },
    });
    const result = await handler(makeSQSEvent(executeJob()));
    expect(result.batchItemFailures).toEqual([]);
    expect(mockDbUpdate).toHaveBeenCalled();
    expect(mockEnqueueWorkflowStep).not.toHaveBeenCalled();
  });

  it("fails execution when step handler throws", async () => {
    setupProcessStep({
      workflow: {
        steps: [
          { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
          {
            id: "step-1",
            type: "webhook",
            config: {
              type: "webhook",
              url: "https://hook.example.com",
              method: "POST",
            },
          },
        ],
      },
    });
    mockFetch.mockRejectedValue(new Error("Network error"));
    const result = await handler(makeSQSEvent(executeJob()));
    expect(result.batchItemFailures).toEqual([]);
    expect(mockFetch).toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Suite 2: handleSendEmail
// ═══════════════════════════════════════════════════════════════════════════

describe("handleSendEmail", () => {
  const emailStep = {
    id: "step-email",
    type: "send_email",
    config: {
      type: "send_email",
      templateId: "tmpl-1",
      from: null,
      fromName: null,
      replyTo: null,
    },
  };

  const emailJob = {
    type: "execute" as const,
    executionId: "exec-1",
    stepId: "step-email",
    organizationId: "org-1",
  };

  function setupEmailTest(
    opts: {
      contact?: Record<string, unknown>;
      execution?: Record<string, unknown>;
      workflow?: Record<string, unknown>;
      template?: Record<string, unknown> | null;
    } = {}
  ) {
    const exec = makeExecution({
      currentStepId: "step-email",
      ...opts.execution,
    });
    const ct = makeContact(opts.contact);
    const wf = makeWorkflow({
      defaultFrom: "noreply@test.com",
      defaultFromName: "Test",
      steps: [
        { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
        emailStep,
      ],
      transitions: [
        {
          id: "t1",
          fromStepId: "trigger-1",
          toStepId: "step-email",
          condition: null,
        },
      ],
      ...opts.workflow,
    });

    const defaultTemplate = {
      id: "tmpl-1",
      name: "Welcome",
      subject: "Hello {{firstName}}",
      compiledHtml: "<h1>Hi {{firstName}}</h1>",
      emailType: "marketing",
      sesTemplateName: "ses-tmpl-1",
    };

    mockDbQueryWorkflowExecution.findFirst.mockResolvedValue(exec);

    let selectCallCount = 0;
    mockDbSelect.mockImplementation(() => {
      selectCallCount++;
      const chain = (rows: unknown[]) => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(rows),
          }),
        }),
      });

      switch (selectCallCount) {
        case 1:
          return chain([wf]);
        case 2:
          return chain([ct]);
        case 3:
          return chain([
            {
              awsAccountId: wf.awsAccountId,
              defaultFrom: wf.defaultFrom,
              defaultFromName: wf.defaultFromName,
              defaultReplyTo: wf.defaultReplyTo,
            },
          ]);
        case 4:
          return chain([{ region: "us-east-1" }]);
        case 5:
          return opts.template === null
            ? chain([])
            : chain([opts.template || defaultTemplate]);
        case 6:
          return chain([{ name: "Test Org" }]);
        default:
          return chain([]);
      }
    });

    // insert call 1: step execution claim (workflow-processor.ts, unchanged).
    // insert call 2+: the messageSend claim-before-send insert
    // (handleSendEmail, plan 034) — succeeds by default so the existing
    // "normal single send" tests below still exercise a real send. Tests
    // that specifically exercise the lost-claim/replay/reclaim branches
    // override this per-test (see "handleSendEmail — messageSend claim").
    let insertCallCount = 0;
    mockDbInsert.mockImplementation(() => {
      insertCallCount++;
      if (insertCallCount === 1) {
        return {
          values: vi.fn().mockReturnValue({
            onConflictDoUpdate: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([
                {
                  id: "se-1",
                  status: "executing",
                  idempotencyKey: "exec-1-step-email",
                },
              ]),
            }),
          }),
        };
      }
      return {
        values: vi.fn().mockReturnValue({
          onConflictDoNothing: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: "ms-claim-1" }]),
          }),
        }),
      };
    });

    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([exec]),
        }),
      }),
    });

    return { exec, wf, ct };
  }

  it("skips when contact has no email", async () => {
    setupEmailTest({ contact: { email: null } });
    const result = await handler(makeSQSEvent(emailJob));
    expect(result.batchItemFailures).toEqual([]);
    expect(sesSendCalls).toHaveLength(0);
    expectSkipRecorded("no_email");
  });

  it("skips when contact bounced", async () => {
    setupEmailTest({ contact: { emailStatus: "bounced" } });
    const result = await handler(makeSQSEvent(emailJob));
    expect(result.batchItemFailures).toEqual([]);
    expect(sesSendCalls).toHaveLength(0);
    expectSkipRecorded("email_status_bounced");
  });

  it("skips when contact unsubscribed", async () => {
    setupEmailTest({ contact: { emailStatus: "unsubscribed" } });
    const result = await handler(makeSQSEvent(emailJob));
    expect(result.batchItemFailures).toEqual([]);
    expect(sesSendCalls).toHaveLength(0);
    expectSkipRecorded("email_status_unsubscribed");
  });

  it("skips when contact complained", async () => {
    setupEmailTest({ contact: { emailStatus: "complained" } });
    const result = await handler(makeSQSEvent(emailJob));
    expect(result.batchItemFailures).toEqual([]);
    expect(sesSendCalls).toHaveLength(0);
    expectSkipRecorded("email_status_complained");
  });

  // The gap the allowlist closed. This gate listed unsubscribed, bounced and
  // complained by hand and so had no opinion about "suppressed" — the status
  // processSuppression writes for every address SES refuses at the account
  // suppression list. The send left here, SES rejected it, and it returned as
  // a synthetic bounce counted against this workflow.
  it("skips when contact suppressed", async () => {
    setupEmailTest({ contact: { emailStatus: "suppressed" } });
    const result = await handler(makeSQSEvent(emailJob));
    expect(result.batchItemFailures).toEqual([]);
    expect(sesSendCalls).toHaveLength(0);
    expectSkipRecorded("email_status_suppressed");
  });

  // The property, not the enumeration: a status no build knows about must not
  // reach SES either.
  it("skips a status the allowlist does not name", async () => {
    setupEmailTest({ contact: { emailStatus: "quarantined" } });
    const result = await handler(makeSQSEvent(emailJob));
    expect(result.batchItemFailures).toEqual([]);
    expect(sesSendCalls).toHaveLength(0);
    expectSkipRecorded("email_status_quarantined");
  });

  it("skips when no AWS account configured", async () => {
    setupEmailTest();
    // Override 3rd select to return no awsAccountId
    const origImpl = mockDbSelect.getMockImplementation()!;
    let count = 0;
    mockDbSelect.mockImplementation((...args: unknown[]) => {
      count++;
      if (count === 3) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ awsAccountId: null }]),
            }),
          }),
        };
      }
      return origImpl(...args);
    });
    const result = await handler(makeSQSEvent(emailJob));
    expect(result.batchItemFailures).toEqual([]);
    expect(sesSendCalls).toHaveLength(0);
    expectSkipRecorded("no_aws_account");
  });

  it("throws when template not found", async () => {
    setupEmailTest({ template: null });
    const result = await handler(makeSQSEvent(emailJob));
    expect(result.batchItemFailures).toEqual([]);
    expect(mockDbUpdate).toHaveBeenCalled();
  });

  it("throws when template has no compiledHtml", async () => {
    setupEmailTest({
      template: {
        id: "tmpl-1",
        name: "Welcome",
        subject: "Hello",
        compiledHtml: null,
        emailType: "marketing",
        sesTemplateName: null,
      },
    });
    const result = await handler(makeSQSEvent(emailJob));
    expect(result.batchItemFailures).toEqual([]);
    expect(mockDbUpdate).toHaveBeenCalled();
  });

  it("sends via SES template when sesTemplateName exists", async () => {
    setupEmailTest();
    await handler(makeSQSEvent(emailJob));
    expect(sesSendCalls).toHaveLength(1);
    const sendInput = sesSendCalls[0][0] as Record<string, unknown>;
    const content = sendInput.Content as Record<string, unknown>;
    expect(content.Template).toBeDefined();
    expect((content.Template as Record<string, unknown>).TemplateName).toBe(
      "ses-tmpl-1"
    );
  });

  it("auto-publishes template then sends via SES template", async () => {
    const { upsertSESTemplate } = await import("@wraps/email");
    (upsertSESTemplate as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      undefined
    );

    setupEmailTest({
      template: {
        id: "tmpl-1",
        name: "Welcome",
        subject: "Hello {{firstName}}",
        compiledHtml: "<h1>Hi {{firstName}}</h1>",
        emailType: "marketing",
        sesTemplateName: null,
      },
    });

    await handler(makeSQSEvent(emailJob));
    expect(upsertSESTemplate).toHaveBeenCalled();
    expect(sesSendCalls).toHaveLength(1);
    const content = (sesSendCalls[0][0] as Record<string, unknown>)
      .Content as Record<string, unknown>;
    expect(content.Template).toBeDefined();
  });

  it("falls back to raw HTML when auto-publish fails", async () => {
    const { upsertSESTemplate } = await import("@wraps/email");
    (upsertSESTemplate as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("SES error")
    );

    setupEmailTest({
      template: {
        id: "tmpl-1",
        name: "Welcome",
        subject: "Hello {{firstName}}",
        compiledHtml: "<h1>Hi {{firstName}}</h1>",
        emailType: "marketing",
        sesTemplateName: null,
      },
    });

    await handler(makeSQSEvent(emailJob));
    expect(sesSendCalls).toHaveLength(1);
    const content = (sesSendCalls[0][0] as Record<string, unknown>)
      .Content as Record<string, unknown>;
    expect(content.Simple).toBeDefined();
  });

  it("transforms authoring syntax before local rendering on the raw path", async () => {
    // {{firstName|there}} is the documented fallback syntax. Handlebars can't
    // parse the pipe — if it reaches the renderer untransformed, the strict
    // renderer throws and the send is blocked even though the template is
    // valid. The handler must run transformVariablesForSes first.
    const { upsertSESTemplate } = await import("@wraps/email");
    (upsertSESTemplate as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("SES error")
    );

    setupEmailTest({
      template: {
        id: "tmpl-1",
        name: "Welcome",
        subject: "Hello {{firstName|there}}",
        compiledHtml: "<h1>Hi {{contact.firstName|friend}}</h1>",
        emailType: "marketing",
        sesTemplateName: null,
      },
    });

    await handler(makeSQSEvent(emailJob));

    const Handlebars = (await import("handlebars")).default;
    const compiledTemplates = vi
      .mocked(Handlebars.compile)
      .mock.calls.map((c) => String(c[0]));
    expect(
      compiledTemplates.some((t) =>
        t.includes("{{#if firstName}}{{firstName}}{{else}}there{{/if}}")
      )
    ).toBe(true);
    // The raw pipe syntax must never reach the renderer.
    expect(compiledTemplates.some((t) => t.includes("|"))).toBe(false);
  });

  it("adds List-Unsubscribe headers for marketing", async () => {
    setupEmailTest();
    await handler(makeSQSEvent(emailJob));
    const content = (sesSendCalls[0][0] as Record<string, unknown>)
      .Content as Record<string, unknown>;
    const tmplContent = content.Template as Record<string, unknown>;
    const headers = tmplContent.Headers as Array<{
      Name: string;
      Value: string;
    }>;
    expect(headers).toBeDefined();
    expect(headers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ Name: "List-Unsubscribe" }),
        expect.objectContaining({ Name: "List-Unsubscribe-Post" }),
      ])
    );
  });

  it("no unsubscribe headers for transactional", async () => {
    vi.stubEnv("API_BASE_URL", "https://api.customer.test");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://mail.customer.test");
    setupEmailTest({
      template: {
        id: "tmpl-1",
        name: "Welcome",
        subject: "Hello",
        compiledHtml: "<h1>Hi</h1>",
        emailType: "transactional",
        sesTemplateName: "ses-tmpl-1",
      },
    });
    await handler(makeSQSEvent(emailJob));
    const content = (sesSendCalls[0][0] as Record<string, unknown>)
      .Content as Record<string, unknown>;
    const tmplContent = content.Template as Record<string, unknown>;
    const templateData = JSON.parse(
      tmplContent.TemplateData as string
    ) as Record<string, unknown>;
    // The deployment's own URLs, never the Wraps platform's: a self-hosted
    // customer's token is meaningless to app.wraps.dev / api.wraps.dev.
    expect(templateData.unsubscribeUrl).toBe(
      "https://api.customer.test/unsubscribe/mock-token"
    );
    expect(templateData.preferencesUrl).toBe(
      "https://mail.customer.test/preferences/mock-token"
    );
    expect(tmplContent.Headers).toBeUndefined();
  });

  // The send step builds the recipient-facing unsubscribe and preference links
  // itself. A self-hosted deployment's token means nothing to the Wraps
  // platform, so a silent fallback mails contacts a dead link on another
  // company's domain — failing the send is the lesser harm.
  it("builds unsubscribe and preference links from the deployment's own URLs", async () => {
    vi.stubEnv("API_BASE_URL", "https://api.customer.test");
    vi.stubEnv("APP_BASE_URL", "https://mail.customer.test");
    // APP_BASE_URL is what the worker Lambda actually receives; clear the
    // higher-precedence vars so this asserts the variable the worker gets.
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    vi.stubEnv("BETTER_AUTH_URL", "");
    setupEmailTest();

    await handler(makeSQSEvent(emailJob));

    expect(sesSendCalls).toHaveLength(1);
    const content = (sesSendCalls[0][0] as Record<string, unknown>)
      .Content as Record<string, unknown>;
    const tmplContent = content.Template as Record<string, unknown>;
    const templateData = JSON.parse(
      tmplContent.TemplateData as string
    ) as Record<string, unknown>;
    expect(templateData.unsubscribeUrl).toBe(
      "https://api.customer.test/unsubscribe/mock-token"
    );
    expect(templateData.preferencesUrl).toBe(
      "https://mail.customer.test/preferences/mock-token"
    );
  });

  it("never sends a wraps.dev link when the deployment's URLs are unset", async () => {
    vi.stubEnv("API_BASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_API_URL", "");
    vi.stubEnv("APP_BASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    vi.stubEnv("BETTER_AUTH_URL", "");
    setupEmailTest();

    const result = await handler(makeSQSEvent(emailJob));

    expect(sesSendCalls).toHaveLength(0);
    expect(result.batchItemFailures).toEqual([]);
    expect(JSON.stringify(sesSendCalls)).not.toContain("wraps.dev");

    // Failed for the right reason — not merely failed.
    const failedUpdate = mockDbUpdate.mock.results.find((r: any) => {
      const setCalls = r.value?.set?.mock?.calls;
      return setCalls?.some((c: unknown[]) => {
        const arg = c[0] as Record<string, unknown>;
        return (
          arg?.status === "failed" &&
          typeof arg?.error === "string" &&
          (arg.error as string).includes("API_BASE_URL")
        );
      });
    });
    expect(failedUpdate).toBeDefined();
  });

  it("records messageSend and updates contact metrics", async () => {
    setupEmailTest();
    await handler(makeSQSEvent(emailJob));
    expect(mockDbInsert).toHaveBeenCalledTimes(2);
    expect(mockDbUpdate).toHaveBeenCalled();
  });

  it("includes trigger data and properties in replacement data", async () => {
    setupEmailTest({
      execution: {
        triggerData: { source: "api", plan: "pro" },
        currentStepId: "step-email",
      },
      contact: { firstName: "Jane", properties: { tier: "gold" } },
    });
    await handler(makeSQSEvent(emailJob));
    expect(sesSendCalls).toHaveLength(1);
    const content = (sesSendCalls[0][0] as Record<string, unknown>)
      .Content as Record<string, unknown>;
    const tmplContent = content.Template as Record<string, unknown>;
    const templateData = JSON.parse(tmplContent.TemplateData as string);
    expect(templateData.firstName).toBe("Jane");
    expect(templateData.tier).toBe("gold");
    expect(templateData.source).toBe("api");
    expect(templateData.plan).toBe("pro");
  });

  it("pads TemplateData with empty strings for vars present in template but absent from trigger data", async () => {
    // Template references {{workflowName}} but the trigger event does not supply it.
    // Without padding, SES hard-fails rendering (RenderingFailure) — silent non-delivery.
    // The fix: after building replacementData, extract all canonical vars from subject+html
    // and ensure every var that is referenced but missing gets set to "".
    setupEmailTest({
      template: {
        id: "tmpl-1",
        name: "Welcome",
        subject: "Welcome to {{workflowName}}",
        compiledHtml: "<h1>Hi {{firstName}}, welcome to {{workflowName}}</h1>",
        emailType: "marketing",
        sesTemplateName: "ses-tmpl-1",
      },
      // triggerData does NOT contain workflowName
      execution: {
        triggerData: { source: "api" },
        currentStepId: "step-email",
      },
      contact: { firstName: "Jane" },
    });
    await handler(makeSQSEvent(emailJob));
    expect(sesSendCalls).toHaveLength(1);
    const content = (sesSendCalls[0][0] as Record<string, unknown>)
      .Content as Record<string, unknown>;
    const tmplContent = content.Template as Record<string, unknown>;
    const templateData = JSON.parse(
      tmplContent.TemplateData as string
    ) as Record<string, unknown>;
    // Known var from trigger data should remain
    expect(templateData.source).toBe("api");
    // Contact field should remain
    expect(templateData.firstName).toBe("Jane");
    // Missing var referenced in subject+html must be padded to "" (not absent)
    expect(
      Object.prototype.hasOwnProperty.call(templateData, "workflowName")
    ).toBe(true);
    expect(templateData.workflowName).toBe("");
  });

  it("uses step-level subject override instead of template subject", async () => {
    const overrideStep = {
      ...emailStep,
      config: {
        ...emailStep.config,
        subject: "Custom: {{firstName}}, check this out",
      },
    };
    setupEmailTest({
      contact: { firstName: "Jane" },
      workflow: {
        steps: [
          { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
          overrideStep,
        ],
      },
    });
    await handler(makeSQSEvent(emailJob));
    expect(sesSendCalls).toHaveLength(1);
    const content = (sesSendCalls[0][0] as Record<string, unknown>)
      .Content as Record<string, unknown>;
    // Subject override forces raw HTML path even when SES template exists
    expect(content.Simple).toBeDefined();
    expect(content.Template).toBeUndefined();
  });

  it("tracks the first email without the recipient's address", async () => {
    setupEmailTest({ contact: { email: "workflow-user@example.com" } });
    await handler(makeSQSEvent(emailJob));
    expect(mockTrackFirstEmailSent).toHaveBeenCalledTimes(1);
    expect(vi.mocked(mockTrackFirstEmailSent).mock.calls[0]).toEqual([
      "org-1",
      { channel: "email", source: "workflow" },
    ]);
  });

  // ─────────────────────────────────────────────────────────────────────────
  // From address resolution fallback chain
  // ─────────────────────────────────────────────────────────────────────────

  it("falls back to org defaultFrom when workflow and step have no from", async () => {
    setupEmailTest({
      workflow: { defaultFrom: null, defaultFromName: null },
    });

    // The org extension query is select #7 (after the 6 existing selects).
    // Override the mock to return org defaults on call 7.
    const origImpl = mockDbSelect.getMockImplementation()!;
    let count = 0;
    mockDbSelect.mockImplementation((...args: unknown[]) => {
      count++;
      if (count === 7) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([
                {
                  defaultFrom: "orgdefault@example.com",
                  defaultFromName: "Org Sender",
                },
              ]),
            }),
          }),
        };
      }
      return origImpl(...args);
    });

    await handler(makeSQSEvent(emailJob));
    expect(sesSendCalls).toHaveLength(1);
    const sendInput = sesSendCalls[0][0] as Record<string, string>;
    expect(sendInput.FromEmailAddress).toBe(
      "Org Sender <orgdefault@example.com>"
    );
  });

  it("skips email with no_sender_configured when no from address anywhere", async () => {
    setupEmailTest({
      workflow: { defaultFrom: null, defaultFromName: null },
    });

    // select #7 (org extension) returns empty — no defaults configured
    // The default case in setupEmailTest already returns [] for calls > 6

    await handler(makeSQSEvent(emailJob));

    // Should NOT attempt to send via SES
    expect(sesSendCalls).toHaveLength(0);

    // Step execution should still be updated (the processor always updates)
    expect(mockDbUpdate).toHaveBeenCalled();
  });

  it("throws actionable error on IAM permission denial", async () => {
    setupEmailTest();

    const accessDenied = new Error(
      "is not authorized to perform `ses:SendEmail`"
    );
    accessDenied.name = "AccessDeniedException";
    sesSendOverride = () => Promise.reject(accessDenied);

    await handler(makeSQSEvent(emailJob));

    // Step execution should be marked failed with the helpful message
    const updateCalls = mockDbUpdate.mock.calls;
    const setCalls = updateCalls.flatMap((call: unknown[]) => {
      const result = (mockDbUpdate as ReturnType<typeof vi.fn>).mock.results;
      return result.map((r: any) => r.value?.set?.mock?.calls);
    });
    // The error should contain the helpful message (checked via the update set call)
    const failedUpdate = mockDbUpdate.mock.results.find((r: any) => {
      const setCalls = r.value?.set?.mock?.calls;
      return setCalls?.some((c: unknown[]) => {
        const arg = c[0] as Record<string, unknown>;
        return (
          arg?.status === "failed" &&
          typeof arg?.error === "string" &&
          (arg.error as string).includes("wraps platform update-role")
        );
      });
    });
    expect(failedUpdate).toBeDefined();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Suite 3: handleSendSms
// ═══════════════════════════════════════════════════════════════════════════

describe("handleSendSms", () => {
  const smsStep = {
    id: "step-sms",
    type: "send_sms",
    config: { type: "send_sms", body: "Hello from Wraps!", senderId: null },
  };

  const smsJob = {
    type: "execute" as const,
    executionId: "exec-1",
    stepId: "step-sms",
    organizationId: "org-1",
  };

  function setupSmsTest(
    opts: {
      contact?: Record<string, unknown>;
      workflow?: Record<string, unknown>;
      smsConfig?: Record<string, unknown>;
    } = {}
  ) {
    const step = {
      ...smsStep,
      config: { ...smsStep.config, ...opts.smsConfig },
    };
    const exec = makeExecution({ currentStepId: "step-sms" });
    const ct = makeContact({ phone: "+15551234567", ...opts.contact });
    const wf = makeWorkflow({
      steps: [
        { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
        step,
      ],
      transitions: [
        {
          id: "t1",
          fromStepId: "trigger-1",
          toStepId: "step-sms",
          condition: null,
        },
      ],
      ...opts.workflow,
    });

    mockDbQueryWorkflowExecution.findFirst.mockResolvedValue(exec);

    let selectCallCount = 0;
    mockDbSelect.mockImplementation(() => {
      selectCallCount++;
      const chain = (rows: unknown[]) => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(rows),
          }),
        }),
      });
      switch (selectCallCount) {
        case 1:
          return chain([wf]);
        case 2:
          return chain([ct]);
        case 3:
          return chain([
            {
              awsAccountId: wf.awsAccountId,
              defaultSenderId: wf.defaultSenderId,
            },
          ]);
        case 4:
          return chain([{ region: "us-east-1" }]);
        default:
          return chain([]);
      }
    });

    let insertCallCount = 0;
    mockDbInsert.mockImplementation(() => {
      insertCallCount++;
      if (insertCallCount === 1) {
        // Step execution insert with onConflictDoUpdate
        return {
          values: vi.fn().mockReturnValue({
            onConflictDoUpdate: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([
                {
                  id: "se-1",
                  status: "executing",
                  idempotencyKey: "exec-1-step-sms",
                },
              ]),
            }),
          }),
        };
      }
      // messageSend insert (plain insert, no conflict handler)
      return {
        values: vi.fn().mockResolvedValue(undefined),
      };
    });

    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([exec]),
        }),
      }),
    });
  }

  it("skips when no phone", async () => {
    setupSmsTest({ contact: { phone: null } });
    const result = await handler(makeSQSEvent(smsJob));
    expect(result.batchItemFailures).toEqual([]);
    expect(smsSendCalls).toHaveLength(0);
    expectSkipRecorded("no_phone");
  });

  it("skips when invalid E.164", async () => {
    setupSmsTest({ contact: { phone: "555-bad" } });
    const result = await handler(makeSQSEvent(smsJob));
    expect(result.batchItemFailures).toEqual([]);
    expect(smsSendCalls).toHaveLength(0);
    expectSkipRecorded("invalid_phone_format");
  });

  it("skips when no AWS account", async () => {
    setupSmsTest();
    const origImpl = mockDbSelect.getMockImplementation()!;
    let count = 0;
    mockDbSelect.mockImplementation((...args: unknown[]) => {
      count++;
      if (count === 3) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue([{ awsAccountId: null }]),
            }),
          }),
        };
      }
      return origImpl(...args);
    });
    const result = await handler(makeSQSEvent(smsJob));
    expect(result.batchItemFailures).toEqual([]);
    expect(smsSendCalls).toHaveLength(0);
    expectSkipRecorded("no_aws_account");
  });

  it("skips when no message body", async () => {
    setupSmsTest({ smsConfig: { body: "" } });
    const result = await handler(makeSQSEvent(smsJob));
    expect(result.batchItemFailures).toEqual([]);
    expect(smsSendCalls).toHaveLength(0);
    expectSkipRecorded("no_message_body");
  });

  it("sends with senderId from config", async () => {
    setupSmsTest({ smsConfig: { senderId: "MyBrand" } });
    await handler(makeSQSEvent(smsJob));
    expect(smsSendCalls).toHaveLength(1);
    const input = smsSendCalls[0][0] as Record<string, unknown>;
    expect(input.OriginationIdentity).toBe("MyBrand");
  });

  it("happy path: sends with variable substitution and updates metrics", async () => {
    setupSmsTest();
    await handler(makeSQSEvent(smsJob));
    expect(smsSendCalls).toHaveLength(1);
    const input = smsSendCalls[0][0] as Record<string, unknown>;
    expect(input.DestinationPhoneNumber).toBe("+15551234567");
    // Body passed through Handlebars substituteVariables (mock returns "compiled:...")
    const body = input.MessageBody as string;
    expect(body).toContain("test@example.com");
    expect(body).toContain("Test"); // firstName
    expect(input.ConfigurationSetName).toBe("wraps-sms-config");
    expect(mockDbUpdate).toHaveBeenCalled();
  });

  it("normalizes dot-notation variables via transformVariablesForSes", async () => {
    const { transformVariablesForSes } = await import("@wraps/email");
    setupSmsTest({ smsConfig: { body: "Hello {{contact.firstName}}" } });
    await handler(makeSQSEvent(smsJob));
    expect(smsSendCalls).toHaveLength(1);
    expect(transformVariablesForSes).toHaveBeenCalledWith(
      "Hello {{contact.firstName}}"
    );
  });

  it("normalizes fallback syntax via transformVariablesForSes", async () => {
    const { transformVariablesForSes } = await import("@wraps/email");
    setupSmsTest({ smsConfig: { body: "Hi {{firstName|there}}" } });
    await handler(makeSQSEvent(smsJob));
    expect(smsSendCalls).toHaveLength(1);
    expect(transformVariablesForSes).toHaveBeenCalledWith(
      "Hi {{firstName|there}}"
    );
  });

  it("normalizes mixed variable formats before substitution", async () => {
    const { transformVariablesForSes } = await import("@wraps/email");
    const body = "Hi {{contact.firstName|there}}, email: {{email}}";
    setupSmsTest({ smsConfig: { body } });
    await handler(makeSQSEvent(smsJob));
    expect(smsSendCalls).toHaveLength(1);
    expect(transformVariablesForSes).toHaveBeenCalledWith(body);
  });

  it("records SMS send in messageSend table", async () => {
    setupSmsTest();
    await handler(makeSQSEvent(smsJob));
    expect(smsSendCalls).toHaveLength(1);

    // Verify db.insert was called for messageSend (second insert call after step execution)
    const insertCalls = mockDbInsert.mock.calls;
    // First insert = step execution, subsequent inserts = messageSend
    expect(insertCalls.length).toBeGreaterThanOrEqual(2);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Suite 4: handleDelay
// ═══════════════════════════════════════════════════════════════════════════

describe("handleDelay", () => {
  const delayJob = {
    type: "execute" as const,
    executionId: "exec-1",
    stepId: "step-delay",
    organizationId: "org-1",
  };

  function setupDelayTest(unit: string, amount: number, hasNextStep = true) {
    const delayStep = {
      id: "step-delay",
      type: "delay",
      config: { type: "delay", unit, amount },
    };
    const transitions = hasNextStep
      ? [
          {
            id: "t1",
            fromStepId: "trigger-1",
            toStepId: "step-delay",
            condition: null,
          },
          {
            id: "t2",
            fromStepId: "step-delay",
            toStepId: "step-next",
            condition: null,
          },
        ]
      : [
          {
            id: "t1",
            fromStepId: "trigger-1",
            toStepId: "step-delay",
            condition: null,
          },
        ];

    const exec = makeExecution({ currentStepId: "step-delay" });
    const wf = makeWorkflow({
      steps: [
        { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
        delayStep,
        {
          id: "step-next",
          type: "webhook",
          config: { type: "webhook", url: "https://x.com", method: "POST" },
        },
      ],
      transitions,
    });
    const ct = makeContact();

    mockDbQueryWorkflowExecution.findFirst.mockResolvedValue(exec);

    // processStep prelude: workflow, contact
    // handleDelay: workflow (again) for transitions
    let selectCallCount = 0;
    mockDbSelect.mockImplementation(() => {
      selectCallCount++;
      const chain = (rows: unknown[]) => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(rows),
          }),
        }),
      });
      switch (selectCallCount) {
        case 1:
          return chain([wf]);
        case 2:
          return chain([ct]);
        case 3:
          return chain([wf]); // handleDelay reloads workflow
        default:
          return chain([]);
      }
    });

    mockDbInsert.mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoUpdate: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([
            {
              id: "se-1",
              status: "executing",
              idempotencyKey: "exec-1-step-delay",
            },
          ]),
        }),
      }),
    });

    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([exec]),
        }),
      }),
    });
  }

  it("converts minutes to seconds", async () => {
    setupDelayTest("minutes", 5);
    await handler(makeSQSEvent(delayJob));
    expect(mockScheduleWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({ delaySeconds: 300 })
    );
  });

  it("converts hours to seconds", async () => {
    setupDelayTest("hours", 2);
    await handler(makeSQSEvent(delayJob));
    expect(mockScheduleWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({ delaySeconds: 7200 })
    );
  });

  it("converts days to seconds", async () => {
    setupDelayTest("days", 1);
    await handler(makeSQSEvent(delayJob));
    expect(mockScheduleWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({ delaySeconds: 86_400 })
    );
  });

  it("completes execution when no next transition", async () => {
    setupDelayTest("minutes", 5, false);
    const result = await handler(makeSQSEvent(delayJob));
    expect(result.batchItemFailures).toEqual([]);
    expect(mockScheduleWorkflowStep).not.toHaveBeenCalled();
    expect(mockDbUpdate).toHaveBeenCalled();
  });

  it("schedules next step and pauses execution", async () => {
    setupDelayTest("hours", 1);
    await handler(makeSQSEvent(delayJob));
    expect(mockScheduleWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({
        executionId: "exec-1",
        stepId: "step-next",
        organizationId: "org-1",
      })
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Suite 5: handleCondition
// ═══════════════════════════════════════════════════════════════════════════

describe("handleCondition", () => {
  const conditionJob = {
    type: "execute" as const,
    executionId: "exec-1",
    stepId: "step-cond",
    organizationId: "org-1",
  };

  function setupConditionTest(
    condConfig: Record<string, unknown>,
    contact: Record<string, unknown> = {},
    execution: Record<string, unknown> = {},
    stepOverrides: Record<string, unknown> = {}
  ) {
    const condStep = {
      id: "step-cond",
      type: "condition",
      config: { type: "condition", ...condConfig },
      ...stepOverrides,
    };

    setupProcessStep({
      execution: { currentStepId: "step-cond", ...execution },
      contact,
      workflow: {
        steps: [
          { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
          condStep,
          {
            id: "step-yes",
            type: "webhook",
            config: { type: "webhook", url: "https://x.com", method: "POST" },
          },
          {
            id: "step-no",
            type: "webhook",
            config: { type: "webhook", url: "https://y.com", method: "POST" },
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
            toStepId: "step-yes",
            condition: { branch: "yes" },
          },
          {
            id: "t3",
            fromStepId: "step-cond",
            toStepId: "step-no",
            condition: { branch: "no" },
          },
        ],
      },
    });
  }

  it("reads from contact first-class field", async () => {
    setupConditionTest(
      { field: "firstName", operator: "equals", value: "Jane" },
      { firstName: "Jane" }
    );
    await handler(makeSQSEvent(conditionJob));
    expect(mockEnqueueWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({ stepId: "step-yes" })
    );
  });

  it("reads from contact.properties", async () => {
    setupConditionTest(
      { field: "tier", operator: "equals", value: "gold" },
      { properties: { tier: "gold" } }
    );
    await handler(makeSQSEvent(conditionJob));
    expect(mockEnqueueWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({ stepId: "step-yes" })
    );
  });

  it("strips properties. prefix when looking up custom properties", async () => {
    setupConditionTest(
      { field: "properties.plan", operator: "equals", value: "pro" },
      { properties: { plan: "pro" } }
    );
    await handler(makeSQSEvent(conditionJob));
    expect(mockEnqueueWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({ stepId: "step-yes" })
    );
  });

  it("strips properties. prefix and takes no branch when value differs", async () => {
    setupConditionTest(
      { field: "properties.plan", operator: "equals", value: "enterprise" },
      { properties: { plan: "pro" } }
    );
    await handler(makeSQSEvent(conditionJob));
    expect(mockEnqueueWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({ stepId: "step-no" })
    );
  });

  it("reads from triggerData", async () => {
    setupConditionTest(
      { field: "source", operator: "equals", value: "api" },
      {},
      { triggerData: { source: "api" } }
    );
    await handler(makeSQSEvent(conditionJob));
    expect(mockEnqueueWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({ stepId: "step-yes" })
    );
  });

  it("returns no when field not found", async () => {
    setupConditionTest(
      { field: "nonexistent", operator: "equals", value: "anything" },
      {}
    );
    await handler(makeSQSEvent(conditionJob));
    expect(mockEnqueueWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({ stepId: "step-no" })
    );
  });

  it("strips contact. prefix to read first-class field", async () => {
    setupConditionTest(
      { field: "contact.firstName", operator: "equals", value: "Jane" },
      { firstName: "Jane" }
    );
    await handler(makeSQSEvent(conditionJob));
    expect(mockEnqueueWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({ stepId: "step-yes" })
    );
  });

  it("strips contact.properties. prefix to read custom property", async () => {
    setupConditionTest(
      {
        field: "contact.properties.onboardingPath",
        operator: "equals",
        value: "start_building",
      },
      { properties: { onboardingPath: "start_building" } }
    );
    await handler(makeSQSEvent(conditionJob));
    expect(mockEnqueueWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({ stepId: "step-yes" })
    );
  });

  it("falls back to branchless continuation when the matching branch is empty", async () => {
    const condStep = {
      id: "step-cond",
      type: "condition",
      config: {
        type: "condition",
        field: "contact.properties.onboardingPath",
        operator: "equals",
        value: "start_building",
      },
    };

    setupProcessStep({
      execution: { currentStepId: "step-cond" },
      contact: { properties: { onboardingPath: "start_building" } },
      workflow: {
        steps: [
          { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
          condStep,
          {
            id: "step-after",
            type: "webhook",
            config: { type: "webhook", url: "https://x.com", method: "POST" },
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
            toStepId: "step-after",
            condition: null,
          },
        ],
      },
    });

    await handler(makeSQSEvent(conditionJob));

    expect(mockEnqueueWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({ stepId: "step-after" })
    );
  });

  it("strips contact. prefix for is_true on custom property", async () => {
    setupConditionTest(
      { field: "contact.hasConnectedAws", operator: "is_true" },
      { properties: { hasConnectedAws: true } }
    );
    await handler(makeSQSEvent(conditionJob));
    expect(mockEnqueueWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({ stepId: "step-yes" })
    );
  });

  it("cascade engagement: opened -> yes", async () => {
    setupConditionTest(
      { field: "engagement.status", operator: "equals", value: "true" },
      {},
      {},
      { cascadeGroupId: "cascade-1" }
    );
    const origImpl = mockDbSelect.getMockImplementation()!;
    let count = 0;
    mockDbSelect.mockImplementation((...args: unknown[]) => {
      count++;
      if (count === 3) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ branch: "opened" }]),
              }),
              limit: vi.fn().mockResolvedValue([{ branch: "opened" }]),
            }),
          }),
        };
      }
      return origImpl(...args);
    });
    await handler(makeSQSEvent(conditionJob));
    expect(mockEnqueueWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({ stepId: "step-yes" })
    );
  });

  it("cascade engagement: timeout -> no", async () => {
    setupConditionTest(
      { field: "engagement.status", operator: "equals", value: "true" },
      {},
      {},
      { cascadeGroupId: "cascade-1" }
    );
    const origImpl = mockDbSelect.getMockImplementation()!;
    let count = 0;
    mockDbSelect.mockImplementation((...args: unknown[]) => {
      count++;
      if (count === 3) {
        return {
          from: vi.fn().mockReturnValue({
            where: vi.fn().mockReturnValue({
              orderBy: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{ branch: "timeout" }]),
              }),
              limit: vi.fn().mockResolvedValue([{ branch: "timeout" }]),
            }),
          }),
        };
      }
      return origImpl(...args);
    });
    await handler(makeSQSEvent(conditionJob));
    expect(mockEnqueueWorkflowStep).toHaveBeenCalledWith(
      expect.objectContaining({ stepId: "step-no" })
    );
  });
});

describe("handleWebhook", () => {
  it("returns a blocked result for invalid protocols without calling fetch", async () => {
    const result = await handleWebhook(
      {
        type: "webhook",
        url: "ftp://example.com/hook",
        method: "POST",
      } as never,
      makeContact() as never,
      makeExecution() as never
    );

    expect(result).toEqual({
      action: "next",
      data: expect.objectContaining({
        error: expect.stringContaining("Webhook URL must use http(s)"),
        blocked: true,
      }),
    });
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockDnsLookup).not.toHaveBeenCalled();
  });

  it("returns a blocked result when DNS resolves to a blocked address", async () => {
    mockDnsLookup.mockResolvedValue({ address: "169.254.169.254", family: 4 });

    const result = await handleWebhook(
      {
        type: "webhook",
        url: "https://internal.example.com/hook",
        method: "POST",
      } as never,
      makeContact() as never,
      makeExecution() as never
    );

    expect(result).toEqual({
      action: "next",
      data: expect.objectContaining({
        error: expect.stringContaining(
          "Webhook URL resolves to blocked address"
        ),
        blocked: true,
      }),
    });
    expect(result.data.error).toContain("internal.example.com");
    expect(result.data.error).toContain("169.254.169.254");
    expect(mockDnsLookup).toHaveBeenCalledWith("internal.example.com");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("returns error without throwing when fetch times out (AbortError)", async () => {
    const abortError = new Error("The operation was aborted");
    abortError.name = "AbortError";
    mockFetch.mockRejectedValue(abortError);

    const result = await handleWebhook(
      {
        type: "webhook",
        url: "https://example.com/hook",
        method: "POST",
      } as never,
      makeContact() as never,
      makeExecution() as never
    );

    expect(result.action).toBe("next");
    expect(result.data).toEqual(
      expect.objectContaining({
        error: expect.stringContaining("aborted"),
      })
    );
    expect(result.data.status).toBeUndefined();
    expect(mockFetch).toHaveBeenCalled();
  });

  it("returns {status, ok} in data for non-2xx responses", async () => {
    mockFetch.mockResolvedValue({ status: 500, ok: false });

    const result = await handleWebhook(
      {
        type: "webhook",
        url: "https://example.com/hook",
        method: "POST",
      } as never,
      makeContact() as never,
      makeExecution() as never
    );

    expect(result.action).toBe("next");
    expect(result.data).toEqual(
      expect.objectContaining({
        status: 500,
        ok: false,
      })
    );
    expect(result.data.error).toBeUndefined();
  });

  it("returns error without throwing on network error (ECONNRESET)", async () => {
    const networkError = new Error("read ECONNRESET");
    (networkError as { code?: string }).code = "ECONNRESET";
    mockFetch.mockRejectedValue(networkError);

    const result = await handleWebhook(
      {
        type: "webhook",
        url: "https://example.com/hook",
        method: "POST",
      } as never,
      makeContact() as never,
      makeExecution() as never
    );

    expect(result.action).toBe("next");
    expect(result.data).toEqual(
      expect.objectContaining({
        error: expect.stringContaining("ECONNRESET"),
      })
    );
    expect(result.data.status).toBeUndefined();
  });

  it("passes the SSRF-safe dispatcher to fetch and destroys it after a response", async () => {
    mockFetch.mockResolvedValue({ status: 200, ok: true });

    await handleWebhook(
      {
        type: "webhook",
        url: "https://example.com/hook",
        method: "POST",
      } as never,
      makeContact() as never,
      makeExecution() as never
    );

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const options = mockFetch.mock.calls[0][1] as {
      dispatcher: Agent;
      redirect: string;
    };
    expect(options.dispatcher).toBeInstanceOf(Agent);
    expect(options.redirect).toBe("manual");
    expect(options.dispatcher.destroyed).toBe(true);
  });

  it("destroys the dispatcher when fetch throws", async () => {
    mockFetch.mockRejectedValue(new Error("read ECONNRESET"));

    await handleWebhook(
      {
        type: "webhook",
        url: "https://example.com/hook",
        method: "POST",
      } as never,
      makeContact() as never,
      makeExecution() as never
    );

    const options = mockFetch.mock.calls[0][1] as { dispatcher: Agent };
    expect(options.dispatcher.destroyed).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Suite 6: handleUpdateContact (direct import)
// ═══════════════════════════════════════════════════════════════════════════

describe("handleUpdateContact", () => {
  it("sets first-class field (firstName)", async () => {
    const ct = makeContact({ firstName: "Old" });
    const config = {
      type: "update_contact" as const,
      updates: [
        { field: "firstName", operation: "set" as const, value: "New" },
      ],
    };
    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([ct]),
        }),
      }),
    });
    const result = await handleUpdateContact(config as never, ct as never);
    expect(result.action).toBe("next");
    const setArg = mockDbUpdate.mock.results[0].value.set.mock.calls[0][0];
    expect(setArg.firstName).toBe("New");
  });

  it("sets custom property", async () => {
    const ct = makeContact({ properties: {} });
    const config = {
      type: "update_contact" as const,
      updates: [{ field: "tier", operation: "set" as const, value: "gold" }],
    };
    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([ct]),
        }),
      }),
    });
    const result = await handleUpdateContact(config as never, ct as never);
    expect(result.action).toBe("next");
    const setArg = mockDbUpdate.mock.results[0].value.set.mock.calls[0][0];
    expect(setArg.properties.tier).toBe("gold");
  });

  it("unsets first-class field", async () => {
    const ct = makeContact({ firstName: "Old" });
    const config = {
      type: "update_contact" as const,
      updates: [{ field: "firstName", operation: "unset" as const }],
    };
    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([ct]),
        }),
      }),
    });
    await handleUpdateContact(config as never, ct as never);
    const setArg = mockDbUpdate.mock.results[0].value.set.mock.calls[0][0];
    expect(setArg.firstName).toBeNull();
  });

  it("unsets custom property", async () => {
    const ct = makeContact({ properties: { tier: "gold" } });
    const config = {
      type: "update_contact" as const,
      updates: [{ field: "tier", operation: "unset" as const }],
    };
    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([ct]),
        }),
      }),
    });
    await handleUpdateContact(config as never, ct as never);
    const setArg = mockDbUpdate.mock.results[0].value.set.mock.calls[0][0];
    expect(setArg.properties.tier).toBeUndefined();
  });

  it("increments property", async () => {
    const ct = makeContact({ properties: { score: 10 } });
    const config = {
      type: "update_contact" as const,
      updates: [{ field: "score", operation: "increment" as const, value: 5 }],
    };
    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([ct]),
        }),
      }),
    });
    await handleUpdateContact(config as never, ct as never);
    const setArg = mockDbUpdate.mock.results[0].value.set.mock.calls[0][0];
    expect(setArg.properties.score).toBe(15);
  });

  it("decrements property", async () => {
    const ct = makeContact({ properties: { score: 10 } });
    const config = {
      type: "update_contact" as const,
      updates: [{ field: "score", operation: "decrement" as const, value: 3 }],
    };
    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([ct]),
        }),
      }),
    });
    await handleUpdateContact(config as never, ct as never);
    const setArg = mockDbUpdate.mock.results[0].value.set.mock.calls[0][0];
    expect(setArg.properties.score).toBe(7);
  });

  it("appends to array", async () => {
    const ct = makeContact({ properties: { tags: ["a"] } });
    const config = {
      type: "update_contact" as const,
      updates: [{ field: "tags", operation: "append" as const, value: "b" }],
    };
    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([ct]),
        }),
      }),
    });
    await handleUpdateContact(config as never, ct as never);
    const setArg = mockDbUpdate.mock.results[0].value.set.mock.calls[0][0];
    expect(setArg.properties.tags).toEqual(["a", "b"]);
  });

  it("removes from array", async () => {
    const ct = makeContact({ properties: { tags: ["a", "b", "c"] } });
    const config = {
      type: "update_contact" as const,
      updates: [{ field: "tags", operation: "remove" as const, value: "b" }],
    };
    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([ct]),
        }),
      }),
    });
    await handleUpdateContact(config as never, ct as never);
    const setArg = mockDbUpdate.mock.results[0].value.set.mock.calls[0][0];
    expect(setArg.properties.tags).toEqual(["a", "c"]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Suite 7: handleWaitForEmailEngagement (direct import)
// ═══════════════════════════════════════════════════════════════════════════

describe("handleWaitForEmailEngagement", () => {
  const makeEngConfig = (timeout?: number) => ({
    type: "wait_for_email_engagement" as const,
    timeoutSeconds: timeout,
  });

  it("finds messageId from previous send_email step", async () => {
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([
              {
                result: { messageId: "msg-abc" },
                stepId: "cascade-1-send-0",
              },
            ]),
          }),
        }),
      }),
    });
    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    });
    const exec = makeExecution();
    const step = {
      id: "step-wait",
      type: "wait_for_email_engagement",
      config: makeEngConfig(),
      cascadeGroupId: "cascade-1",
    };
    const result = await handleWaitForEmailEngagement(
      makeEngConfig() as never,
      exec as never,
      step as never,
      "org-1"
    );
    expect(result.action).toBe("wait");
    expect(mockScheduleWaitTimeout).toHaveBeenCalled();
    const setCall = mockDbUpdate.mock.results[0].value.set.mock.calls[0][0];
    expect(setCall.waitingForEvent).toContain("msg-abc");
  });

  it("uses unknown when no previous send step", async () => {
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      }),
    });
    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    });
    const exec = makeExecution();
    const step = {
      id: "step-wait",
      type: "wait_for_email_engagement",
      config: makeEngConfig(),
    };
    await handleWaitForEmailEngagement(
      makeEngConfig() as never,
      exec as never,
      step as never,
      "org-1"
    );
    const setCall = mockDbUpdate.mock.results[0].value.set.mock.calls[0][0];
    expect(setCall.waitingForEvent).toContain("unknown");
  });

  it("uses default 3-day timeout", async () => {
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      }),
    });
    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    });
    const exec = makeExecution();
    const step = {
      id: "step-wait",
      type: "wait_for_email_engagement",
      config: makeEngConfig(),
    };
    await handleWaitForEmailEngagement(
      makeEngConfig() as never,
      exec as never,
      step as never,
      "org-1"
    );
    expect(mockScheduleWaitTimeout).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutSeconds: 259_200 })
    );
  });

  it("scopes by cascadeGroupId", async () => {
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([]),
          }),
        }),
      }),
    });
    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    });
    const exec = makeExecution();
    const step = {
      id: "step-wait",
      type: "wait_for_email_engagement",
      config: makeEngConfig(),
      cascadeGroupId: "cascade-5",
    };
    await handleWaitForEmailEngagement(
      makeEngConfig() as never,
      exec as never,
      step as never,
      "org-1"
    );
    expect(mockDbSelect).toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Suite 8: Topic handlers
// ═══════════════════════════════════════════════════════════════════════════

describe("Topic handlers", () => {
  /** The step looks the topic up in the contact's scope before the write. */
  function answerTopicLookup() {
    const processStepSelect = mockDbSelect.getMockImplementation();
    let selectCalls = 0;
    mockDbSelect.mockImplementation((...args: unknown[]) => {
      selectCalls++;
      // 1 is the workflow and 2 the contact; the step itself reads the topic.
      return selectCalls === 3
        ? {
            from: () => ({
              where: () => ({
                limit: async () => [{ id: "topic-1", tenantId: null }],
              }),
            }),
          }
        : processStepSelect?.(...args);
    });
  }

  it("subscribeTopic upserts contact-topic", async () => {
    const subscribeStep = {
      id: "step-sub",
      type: "subscribe_topic",
      config: { type: "subscribe_topic", topicId: "topic-1", channel: "email" },
    };
    setupProcessStep({
      execution: { currentStepId: "step-sub" },
      workflow: {
        steps: [
          { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
          subscribeStep,
        ],
        transitions: [
          {
            id: "t1",
            fromStepId: "trigger-1",
            toStepId: "step-sub",
            condition: null,
          },
        ],
      },
    });
    answerTopicLookup();
    let insertCallCount = 0;
    mockDbInsert.mockImplementation(() => {
      insertCallCount++;
      if (insertCallCount === 1) {
        return {
          values: vi.fn().mockReturnValue({
            onConflictDoUpdate: vi.fn().mockReturnValue({
              returning: vi
                .fn()
                .mockResolvedValue([{ id: "se-1", status: "executing" }]),
            }),
          }),
        };
      }
      return {
        select: vi.fn().mockReturnValue({
          onConflictDoUpdate: vi.fn().mockReturnValue({
            returning: vi
              .fn()
              .mockResolvedValue([
                { contactId: "contact-1", topicId: "topic-1" },
              ]),
          }),
        }),
      };
    });
    await handler(
      makeSQSEvent({
        type: "execute",
        executionId: "exec-1",
        stepId: "step-sub",
        organizationId: "org-1",
      })
    );
    expect(mockDbInsert).toHaveBeenCalledTimes(2);
  });

  it("unsubscribeTopic updates status", async () => {
    const unsubStep = {
      id: "step-unsub",
      type: "unsubscribe_topic",
      config: {
        type: "unsubscribe_topic",
        topicId: "topic-1",
        channel: "email",
      },
    };
    setupProcessStep({
      execution: { currentStepId: "step-unsub" },
      workflow: {
        steps: [
          { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
          unsubStep,
        ],
        transitions: [
          {
            id: "t1",
            fromStepId: "trigger-1",
            toStepId: "step-unsub",
            condition: null,
          },
        ],
      },
    });
    answerTopicLookup();
    const result = await handler(
      makeSQSEvent({
        type: "execute",
        executionId: "exec-1",
        stepId: "step-unsub",
        organizationId: "org-1",
      })
    );
    expect(result.batchItemFailures).toEqual([]);
    expect(mockDbUpdate).toHaveBeenCalled();
    expect(mockUpdateContactTopics).toHaveBeenCalledExactlyOnceWith(
      { organizationId: "org-1", tenantId: null },
      { contactIds: ["contact-1"], topicIds: ["topic-1"] },
      { status: "unsubscribed", unsubscribedAt: expect.any(Date) }
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Suite: messageSend INSERT retry logic
// ═══════════════════════════════════════════════════════════════════════════

// Plan 034 rewrote handleSendEmail to claim-before-send: the messageSend row
// is now INSERTed (status 'queued') BEFORE the SES call, and the retry loop
// that used to guard a post-send INSERT now guards the post-send UPDATE that
// marks the claimed row 'sent'. These two tests used to drive INSERT
// failures; they now drive UPDATE failures against that same retry loop, and
// the retry-exhaustion test's expectation flips: the update loop no longer
// rethrows (see workflow-step-handlers.ts's comment on that loop, and plan
// 034 R4) — SES already accepted the message by the time this UPDATE runs,
// so a persistent DB error here must log and give up, not fail the step.
describe("handleSendEmail — messageSend mark-sent UPDATE retry", () => {
  const emailStep = {
    id: "step-email",
    type: "send_email",
    config: {
      type: "send_email",
      templateId: "tmpl-1",
      from: null,
      fromName: null,
      replyTo: null,
    },
  };

  const emailJob = {
    type: "execute" as const,
    executionId: "exec-1",
    stepId: "step-email",
    organizationId: "org-1",
  };

  function setupSelects(
    wf: Record<string, unknown>,
    ct: Record<string, unknown>,
    defaultTemplate: Record<string, unknown>
  ) {
    let selectCallCount = 0;
    mockDbSelect.mockImplementation(() => {
      selectCallCount++;
      const chain = (rows: unknown[]) => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(rows),
          }),
        }),
      });
      switch (selectCallCount) {
        case 1:
          return chain([wf]);
        case 2:
          return chain([ct]);
        case 3:
          return chain([
            {
              awsAccountId: wf.awsAccountId,
              defaultFrom: wf.defaultFrom,
              defaultFromName: wf.defaultFromName,
              defaultReplyTo: wf.defaultReplyTo,
            },
          ]);
        case 4:
          return chain([{ region: "us-east-1" }]);
        case 5:
          return chain([defaultTemplate]);
        case 6:
          return chain([{ name: "Test Org" }]);
        default:
          return chain([]);
      }
    });
  }

  /** Chain shape awaitable directly (no .returning()) AND chainable to .returning() —
   * matches how different db.update(...) call sites in this codebase are used. */
  function awaitableWhere(resolvedValue: unknown[]) {
    const p = Promise.resolve(undefined) as Promise<undefined> & {
      returning: () => Promise<unknown[]>;
    };
    p.returning = vi.fn().mockResolvedValue(resolvedValue);
    return p;
  }

  it("retries the mark-sent UPDATE up to 3 times when DB throws on first attempt, succeeds on retry", async () => {
    const exec = makeExecution({ currentStepId: "step-email" });
    const ct = makeContact({});
    const wf = makeWorkflow({
      defaultFrom: "noreply@test.com",
      defaultFromName: "Test",
      steps: [
        { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
        emailStep,
      ],
      transitions: [
        {
          id: "t1",
          fromStepId: "trigger-1",
          toStepId: "step-email",
          condition: null,
        },
      ],
    });
    const defaultTemplate = {
      id: "tmpl-1",
      name: "Welcome",
      subject: "Hello {{firstName}}",
      compiledHtml: "<h1>Hi {{firstName}}</h1>",
      emailType: "marketing",
      sesTemplateName: "ses-tmpl-1",
    };

    mockDbQueryWorkflowExecution.findFirst.mockResolvedValue(exec);
    setupSelects(wf, ct, defaultTemplate);

    // insert call 1: step execution claim. insert call 2: messageSend
    // claim-before-send — both succeed; this suite is about the UPDATE that
    // marks the claim 'sent', not the claim itself.
    let insertCallCount = 0;
    mockDbInsert.mockImplementation(() => {
      insertCallCount++;
      if (insertCallCount === 1) {
        return {
          values: vi.fn().mockReturnValue({
            onConflictDoUpdate: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([
                {
                  id: "se-1",
                  status: "executing",
                  idempotencyKey: "exec-1-step-email",
                },
              ]),
            }),
          }),
        };
      }
      return {
        values: vi.fn().mockReturnValue({
          onConflictDoNothing: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: "ms-claim-1" }]),
          }),
        }),
      };
    });

    // The mark-sent UPDATE (set({status: "sent", ...})) fails once with a
    // transient error, then succeeds. Every other db.update(...) call site
    // (stepExec completion, contact metrics, workflowExecution claim) always
    // succeeds immediately.
    let sentUpdateAttempts = 0;
    mockDbUpdate.mockImplementation(() => ({
      set: (setArgs: Record<string, unknown>) => {
        if (setArgs?.status === "sent") {
          sentUpdateAttempts++;
          if (sentUpdateAttempts === 1) {
            return {
              where: () =>
                Promise.reject(
                  Object.assign(new Error("connection failure"), {
                    code: "08006",
                  })
                ),
            };
          }
        }
        return { where: () => awaitableWhere([exec]) };
      },
    }));

    await handler(makeSQSEvent(emailJob));

    // Exactly one SES send regardless of how many times the DB write retries
    // — the retry is purely a bookkeeping concern, SES was already called.
    expect(sesSendCalls).toHaveLength(1);
    expect(sentUpdateAttempts).toBeGreaterThanOrEqual(2);
    expect(sentUpdateAttempts).toBeLessThanOrEqual(3);
  });

  it("logs (does not throw) after 3 failed mark-sent UPDATE attempts — an SES-accepted send must not be reported as a failed step", async () => {
    const exec = makeExecution({ currentStepId: "step-email" });
    const ct = makeContact({});
    const wf = makeWorkflow({
      defaultFrom: "noreply@test.com",
      defaultFromName: "Test",
      steps: [
        { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
        emailStep,
      ],
      transitions: [
        {
          id: "t1",
          fromStepId: "trigger-1",
          toStepId: "step-email",
          condition: null,
        },
      ],
    });
    const defaultTemplate = {
      id: "tmpl-1",
      name: "Welcome",
      subject: "Hello {{firstName}}",
      compiledHtml: "<h1>Hi {{firstName}}</h1>",
      emailType: "marketing",
      sesTemplateName: "ses-tmpl-1",
    };

    mockDbQueryWorkflowExecution.findFirst.mockResolvedValue(exec);
    setupSelects(wf, ct, defaultTemplate);

    let insertCallCount = 0;
    mockDbInsert.mockImplementation(() => {
      insertCallCount++;
      if (insertCallCount === 1) {
        return {
          values: vi.fn().mockReturnValue({
            onConflictDoUpdate: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([
                {
                  id: "se-1",
                  status: "executing",
                  idempotencyKey: "exec-1-step-email",
                },
              ]),
            }),
          }),
        };
      }
      return {
        values: vi.fn().mockReturnValue({
          onConflictDoNothing: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([{ id: "ms-claim-1" }]),
          }),
        }),
      };
    });

    // All mark-sent UPDATE attempts fail with a transient Postgres error.
    // Every other db.update(...) call site succeeds immediately, so the step
    // itself can still be observed completing (not failing) around this.
    let sentUpdateAttempts = 0;
    const otherUpdateSetCalls: Record<string, unknown>[] = [];
    mockDbUpdate.mockImplementation(() => ({
      set: (setArgs: Record<string, unknown>) => {
        if (setArgs?.status === "sent") {
          sentUpdateAttempts++;
          return {
            where: () =>
              Promise.reject(
                Object.assign(new Error("connection failure"), {
                  code: "08006",
                })
              ),
          };
        }
        otherUpdateSetCalls.push(setArgs);
        return { where: () => awaitableWhere([exec]) };
      },
    }));

    const { log: mockLog } = await import("../../lib/logger");
    await handler(makeSQSEvent(emailJob));

    // All 3 attempts must have been made.
    expect(sentUpdateAttempts).toBe(3);
    // log.error must record the permanent bookkeeping failure.
    expect(mockLog.error).toHaveBeenCalledWith(
      expect.stringMatching(/messageSend.*sent|retry.*exhaust/i),
      expect.anything(),
      expect.objectContaining({ executionId: exec.id, channel: "email" })
    );
    // The isolation rule under test: SES already accepted the message, so
    // exhausting the bookkeeping retries must NOT mark the step (or the
    // stepExec row) 'failed' — that would report a failed send to the
    // customer despite mail being in flight, and duplicate it on any
    // eventual reclaim. Every OTHER update in this run (stepExec completion
    // included) must reflect success, never 'failed'.
    expect(otherUpdateSetCalls.some((call) => call.status === "failed")).toBe(
      false
    );
    expect(
      otherUpdateSetCalls.some((call) => call.status === "completed")
    ).toBe(true);
  });
});

describe("handleSendSms — messageSend INSERT retry", () => {
  const smsStep = {
    id: "step-sms",
    type: "send_sms",
    config: { type: "send_sms", body: "Hello!", senderId: null },
  };

  const smsJob = {
    type: "execute" as const,
    executionId: "exec-1",
    stepId: "step-sms",
    organizationId: "org-1",
  };

  it("retries messageSend INSERT up to 3 times when DB throws on first attempt", async () => {
    const exec = makeExecution({ currentStepId: "step-sms" });
    const ct = makeContact({ phone: "+15551234567" });
    const wf = makeWorkflow({
      steps: [
        { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
        smsStep,
      ],
      transitions: [
        {
          id: "t1",
          fromStepId: "trigger-1",
          toStepId: "step-sms",
          condition: null,
        },
      ],
    });

    mockDbQueryWorkflowExecution.findFirst.mockResolvedValue(exec);

    let selectCallCount = 0;
    mockDbSelect.mockImplementation(() => {
      selectCallCount++;
      const chain = (rows: unknown[]) => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(rows),
          }),
        }),
      });
      switch (selectCallCount) {
        case 1:
          return chain([wf]);
        case 2:
          return chain([ct]);
        case 3:
          return chain([
            {
              awsAccountId: wf.awsAccountId,
              defaultSenderId: wf.defaultSenderId,
            },
          ]);
        case 4:
          return chain([{ region: "us-east-1" }]);
        default:
          return chain([]);
      }
    });

    // insert call 1: step execution claim (succeeds)
    // insert call 2+: messageSend — fail first attempt, succeed on second
    let insertCallCount = 0;
    let messageSendAttempts = 0;
    mockDbInsert.mockImplementation(() => {
      insertCallCount++;
      if (insertCallCount === 1) {
        return {
          values: vi.fn().mockReturnValue({
            onConflictDoUpdate: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([
                {
                  id: "se-1",
                  status: "executing",
                  idempotencyKey: "exec-1-step-sms",
                },
              ]),
            }),
          }),
        };
      }
      messageSendAttempts++;
      if (messageSendAttempts === 1) {
        return {
          values: vi
            .fn()
            .mockRejectedValue(
              Object.assign(new Error("connection failure"), { code: "08006" })
            ),
        };
      }
      return { values: vi.fn().mockResolvedValue(undefined) };
    });

    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([exec]),
        }),
      }),
    });

    await handler(makeSQSEvent(smsJob));

    // messageSend should have been attempted at least twice (1 failure + 1 success)
    // and no more than 3 times (the max retry count)
    expect(messageSendAttempts).toBeGreaterThanOrEqual(2);
    expect(messageSendAttempts).toBeLessThanOrEqual(3);
    // SMS should have been sent
    expect(smsSendCalls).toHaveLength(1);
  });

  it("calls log.error and rethrows after 3 failed messageSend INSERT attempts (retry exhaustion)", async () => {
    const exec = makeExecution({ currentStepId: "step-sms" });
    const ct = makeContact({ phone: "+15551234567" });
    const wf = makeWorkflow({
      steps: [
        { id: "trigger-1", type: "trigger", config: { type: "trigger" } },
        smsStep,
      ],
      transitions: [
        {
          id: "t1",
          fromStepId: "trigger-1",
          toStepId: "step-sms",
          condition: null,
        },
      ],
    });

    mockDbQueryWorkflowExecution.findFirst.mockResolvedValue(exec);

    let selectCallCount = 0;
    mockDbSelect.mockImplementation(() => {
      selectCallCount++;
      const chain = (rows: unknown[]) => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue(rows),
          }),
        }),
      });
      switch (selectCallCount) {
        case 1:
          return chain([wf]);
        case 2:
          return chain([ct]);
        case 3:
          return chain([
            {
              awsAccountId: wf.awsAccountId,
              defaultSenderId: wf.defaultSenderId,
            },
          ]);
        case 4:
          return chain([{ region: "us-east-1" }]);
        default:
          return chain([]);
      }
    });

    let insertCallCount = 0;
    let messageSendAttempts = 0;
    mockDbInsert.mockImplementation(() => {
      insertCallCount++;
      if (insertCallCount === 1) {
        return {
          values: vi.fn().mockReturnValue({
            onConflictDoUpdate: vi.fn().mockReturnValue({
              returning: vi.fn().mockResolvedValue([
                {
                  id: "se-1",
                  status: "executing",
                  idempotencyKey: "exec-1-step-sms",
                },
              ]),
            }),
          }),
        };
      }
      // All messageSend INSERT attempts fail with a transient Postgres error
      messageSendAttempts++;
      return {
        values: vi
          .fn()
          .mockRejectedValue(
            Object.assign(new Error("connection failure"), { code: "08006" })
          ),
      };
    });

    mockDbUpdate.mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([exec]),
        }),
      }),
    });

    const { log: mockLog } = await import("../../lib/logger");
    await handler(makeSQSEvent(smsJob));

    // All 3 attempts must have been made
    expect(messageSendAttempts).toBe(3);
    // log.error must be called to record the permanent failure
    expect(mockLog.error).toHaveBeenCalledWith(
      expect.stringMatching(/messageSend.*3|3.*attempt|retry.*exhaust/i),
      expect.anything(),
      expect.objectContaining({ executionId: exec.id, channel: "sms" })
    );
  });
});
