/**
 * Workflow Scheduler Service Tests
 *
 * One-time EventBridge Schedules for schedule-triggered workflows. Each
 * workflow's schedule name carries its full workflow id, so no two workflows
 * (in any org) share one. Schedules created under the earlier short name are
 * retired only when their target names this workflow and this org.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Kind = "create" | "delete" | "get" | "update";
type Params = Record<string, unknown> & { Name?: string };

// Every command constructed, in order, and an optional per-kind responder.
// With no responder, Get answers NotFound and everything else succeeds.
const { mockSend, sent, responders } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  sent: [] as Array<{ kind: string; params: Record<string, unknown> }>,
  responders: {} as Record<string, (params: Params) => unknown>,
}));

vi.mock("@aws-sdk/client-scheduler", () => {
  const command = (kind: string) =>
    class {
      kind = kind;
      params: Record<string, unknown>;
      constructor(params: Record<string, unknown>) {
        this.params = params;
        sent.push({ kind, params });
      }
    };
  return {
    SchedulerClient: class MockSchedulerClient {
      send = mockSend;
    },
    CreateScheduleCommand: command("create"),
    DeleteScheduleCommand: command("delete"),
    GetScheduleCommand: command("get"),
    UpdateScheduleCommand: command("update"),
  };
});

function notFound(message = "Schedule not found"): Error {
  const error = new Error(message);
  error.name = "ResourceNotFoundException";
  return error;
}

function accessDenied(): Error {
  const error = new Error("Access denied");
  error.name = "AccessDeniedException";
  return error;
}

/** A Delete responder that fails only for the legacy-named schedule. */
function legacyDeleteDenied(params: Params) {
  if (params.Name === LEGACY_NAME) {
    throw accessDenied();
  }
  return {};
}

function throttled(): Error {
  const error = new Error("Rate exceeded");
  error.name = "ThrottlingException";
  return error;
}

async function defaultSend(cmd: { kind: Kind; params: Params }) {
  const responder = responders[cmd.kind];
  if (responder) {
    return responder(cmd.params);
  }
  if (cmd.kind === "get") {
    throw notFound();
  }
  return {};
}

const calls = (kind: Kind) =>
  sent.filter((c) => c.kind === kind).map((c) => c.params as Params);
const order = () => sent.map((c) => `${c.kind}:${c.params.Name}`);

// Workflow ids are UUIDs. WF_1 and WF_2 share their first 8 characters.
const WF_1 = "aaaaaaaa-0000-4000-8000-000000000001";
const WF_2 = "aaaaaaaa-0000-4000-8000-000000000002";
const ORG_X = "org-x";
const ORG_Y = "org-y";
const LEGACY_NAME = "wraps-wf-sched-aaaaaaaa";

/** A Get responder: the legacy name exists and targets this workflow and org. */
function legacyTargets(workflowId: string, organizationId: string) {
  return (params: Params) => {
    if (params.Name !== LEGACY_NAME) {
      throw notFound();
    }
    return {
      Name: LEGACY_NAME,
      Target: {
        Input: JSON.stringify({
          type: "schedule-trigger",
          workflowId,
          organizationId,
        }),
      },
    };
  };
}

const originalEnv = process.env;

function configure(configured: boolean, nodeEnv = "development") {
  process.env.SCHEDULER_ROLE_ARN = configured
    ? "arn:aws:iam::role/scheduler"
    : "";
  process.env.WORKFLOW_QUEUE_ARN = configured
    ? "arn:aws:sqs:us-east-1:queue"
    : "";
  process.env.SCHEDULER_GROUP_NAME = "wraps-workflows";
  process.env.NODE_ENV = nodeEnv;
}

function loadScheduler() {
  return import("../services/workflow-scheduler");
}

beforeEach(() => {
  vi.resetModules();
  sent.length = 0;
  for (const key of Object.keys(responders)) {
    delete responders[key];
  }
  mockSend.mockReset().mockImplementation(defaultSend);
  process.env = { ...originalEnv };
});

afterEach(() => {
  process.env = originalEnv;
});

// =============================================================================
// createNextWorkflowSchedule
// =============================================================================

describe("createNextWorkflowSchedule", () => {
  it("returns the schedule name in dev when config is not set", async () => {
    configure(false);
    const { createNextWorkflowSchedule } = await loadScheduler();

    const result = await createNextWorkflowSchedule({
      workflowId: WF_1,
      organizationId: ORG_X,
      cronExpression: "0 9 * * 1",
    });

    expect(result).toBe(`wraps-wf-sched-${WF_1}`);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it("throws in production when config is not set", async () => {
    configure(false, "production");
    const { createNextWorkflowSchedule } = await loadScheduler();

    await expect(
      createNextWorkflowSchedule({
        workflowId: WF_1,
        organizationId: ORG_X,
        cronExpression: "0 9 * * 1",
      })
    ).rejects.toThrow(
      "EventBridge Scheduler not configured for workflow schedules"
    );
  });

  it("creates a one-time schedule targeting the workflow queue", async () => {
    configure(true);
    const { createNextWorkflowSchedule } = await loadScheduler();

    const result = await createNextWorkflowSchedule({
      workflowId: WF_1,
      organizationId: ORG_X,
      cronExpression: "0 9 * * 1",
      timezone: "America/New_York",
    });

    expect(result).toBe(`wraps-wf-sched-${WF_1}`);
    const [create] = calls("create");
    expect(calls("create")).toHaveLength(1);
    expect(create.Name).toBe(`wraps-wf-sched-${WF_1}`);
    expect(create.GroupName).toBe("wraps-workflows");
    expect(create.ScheduleExpressionTimezone).toBe("UTC");
    expect(create.FlexibleTimeWindow).toEqual({ Mode: "OFF" });
    expect(create.ActionAfterCompletion).toBe("DELETE");
    expect(create.ScheduleExpression).toMatch(
      /^at\(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\)$/
    );

    const target = create.Target as Record<string, string>;
    expect(target.Arn).toBe("arn:aws:sqs:us-east-1:queue");
    expect(target.RoleArn).toBe("arn:aws:iam::role/scheduler");
    expect(JSON.parse(target.Input ?? "{}")).toEqual({
      type: "schedule-trigger",
      workflowId: WF_1,
      organizationId: ORG_X,
    });
  });

  it("returns a name for a cron with future runs", async () => {
    configure(false);
    const { createNextWorkflowSchedule } = await loadScheduler();

    const result = await createNextWorkflowSchedule({
      workflowId: WF_1,
      organizationId: ORG_X,
      cronExpression: "0 9 * * *",
    });

    expect(result).not.toBeNull();
  });

  it("derives the same name for the same workflow", async () => {
    configure(false);
    const { createNextWorkflowSchedule } = await loadScheduler();

    const name1 = await createNextWorkflowSchedule({
      workflowId: WF_1,
      organizationId: ORG_X,
      cronExpression: "0 9 * * 1",
    });
    const name2 = await createNextWorkflowSchedule({
      workflowId: WF_1,
      organizationId: ORG_X,
      cronExpression: "0 10 * * 1",
    });

    expect(name1).toBe(name2);
  });

  it("gives two workflows sharing an 8-character id prefix different schedules", async () => {
    configure(true);
    const { createNextWorkflowSchedule } = await loadScheduler();

    await createNextWorkflowSchedule({
      workflowId: WF_1,
      organizationId: ORG_X,
      cronExpression: "0 9 * * 1",
    });
    await createNextWorkflowSchedule({
      workflowId: WF_2,
      organizationId: ORG_Y,
      cronExpression: "0 9 * * 1",
    });

    const [first, second] = calls("create");
    expect(first.Name).not.toBe(second.Name);
  });
});

// =============================================================================
// Legacy short-name schedules
// =============================================================================

describe("legacy schedule retirement", () => {
  it("create retires a legacy schedule targeting this workflow before creating the new one", async () => {
    configure(true);
    responders.get = legacyTargets(WF_1, ORG_X);
    const { createNextWorkflowSchedule } = await loadScheduler();

    await createNextWorkflowSchedule({
      workflowId: WF_1,
      organizationId: ORG_X,
      cronExpression: "0 9 * * 1",
    });

    expect(order()).toEqual([
      `get:${LEGACY_NAME}`,
      `delete:${LEGACY_NAME}`,
      `create:wraps-wf-sched-${WF_1}`,
    ]);
  });

  it("create leaves a legacy schedule whose target names another org's workflow", async () => {
    configure(true);
    responders.get = legacyTargets(WF_2, ORG_Y);
    const { createNextWorkflowSchedule } = await loadScheduler();

    await createNextWorkflowSchedule({
      workflowId: WF_1,
      organizationId: ORG_X,
      cronExpression: "0 9 * * 1",
    });

    expect(calls("delete")).toEqual([]);
    expect(calls("create").map((c) => c.Name)).toEqual([
      `wraps-wf-sched-${WF_1}`,
    ]);
  });

  it("create leaves a legacy schedule naming this workflow under another org", async () => {
    configure(true);
    responders.get = legacyTargets(WF_1, ORG_Y);
    const { createNextWorkflowSchedule } = await loadScheduler();

    await createNextWorkflowSchedule({
      workflowId: WF_1,
      organizationId: ORG_X,
      cronExpression: "0 9 * * 1",
    });

    expect(calls("delete")).toEqual([]);
  });

  it("create sends no Create when the legacy check fails", async () => {
    configure(true);
    responders.get = () => {
      throw throttled();
    };
    const { createNextWorkflowSchedule } = await loadScheduler();

    await expect(
      createNextWorkflowSchedule({
        workflowId: WF_1,
        organizationId: ORG_X,
        cronExpression: "0 9 * * 1",
      })
    ).rejects.toThrow("Rate exceeded");
    expect(calls("create")).toEqual([]);
  });

  it("create sends no Create when deleting the legacy schedule fails", async () => {
    configure(true);
    responders.get = legacyTargets(WF_1, ORG_X);
    responders.delete = legacyDeleteDenied;
    const { createNextWorkflowSchedule } = await loadScheduler();

    await expect(
      createNextWorkflowSchedule({
        workflowId: WF_1,
        organizationId: ORG_X,
        cronExpression: "0 9 * * 1",
      })
    ).rejects.toThrow("Access denied");
    expect(calls("create")).toEqual([]);
  });

  it("the chain still creates the next schedule when the legacy check fails", async () => {
    configure(true);
    responders.get = () => {
      throw throttled();
    };
    const { createNextWorkflowSchedule } = await loadScheduler();

    const name = await createNextWorkflowSchedule(
      {
        workflowId: WF_1,
        organizationId: ORG_X,
        cronExpression: "0 9 * * 1",
      },
      { legacyRetire: "best-effort" }
    );

    expect(name).toBe(`wraps-wf-sched-${WF_1}`);
    expect(calls("create").map((c) => c.Name)).toEqual([
      `wraps-wf-sched-${WF_1}`,
    ]);
  });

  it("the chain still creates the next schedule when deleting the legacy schedule fails", async () => {
    configure(true);
    responders.get = legacyTargets(WF_1, ORG_X);
    responders.delete = legacyDeleteDenied;
    const { createNextWorkflowSchedule } = await loadScheduler();

    await createNextWorkflowSchedule(
      {
        workflowId: WF_1,
        organizationId: ORG_X,
        cronExpression: "0 9 * * 1",
      },
      { legacyRetire: "best-effort" }
    );

    expect(calls("create").map((c) => c.Name)).toEqual([
      `wraps-wf-sched-${WF_1}`,
    ]);
  });

  it("the chain retires a legacy schedule that targets this workflow before creating", async () => {
    configure(true);
    responders.get = legacyTargets(WF_1, ORG_X);
    const { createNextWorkflowSchedule } = await loadScheduler();

    await createNextWorkflowSchedule(
      {
        workflowId: WF_1,
        organizationId: ORG_X,
        cronExpression: "0 9 * * 1",
      },
      { legacyRetire: "best-effort" }
    );

    expect(order()).toEqual([
      `get:${LEGACY_NAME}`,
      `delete:${LEGACY_NAME}`,
      `create:wraps-wf-sched-${WF_1}`,
    ]);
  });

  it("update retires a legacy schedule targeting this workflow before updating", async () => {
    configure(true);
    responders.get = legacyTargets(WF_1, ORG_X);
    const { updateWorkflowSchedule } = await loadScheduler();

    await updateWorkflowSchedule({
      workflowId: WF_1,
      organizationId: ORG_X,
      cronExpression: "0 9 * * 1",
    });

    expect(order()).toEqual([
      `get:${LEGACY_NAME}`,
      `delete:${LEGACY_NAME}`,
      `update:wraps-wf-sched-${WF_1}`,
    ]);
  });

  it("update sends no Update when deleting the legacy schedule fails", async () => {
    configure(true);
    responders.get = legacyTargets(WF_1, ORG_X);
    responders.delete = legacyDeleteDenied;
    const { updateWorkflowSchedule } = await loadScheduler();

    await expect(
      updateWorkflowSchedule({
        workflowId: WF_1,
        organizationId: ORG_X,
        cronExpression: "0 9 * * 1",
      })
    ).rejects.toThrow("Access denied");
    expect(calls("update")).toEqual([]);
    expect(calls("create")).toEqual([]);
  });

  it("update falls back to one Create when the new schedule does not exist yet", async () => {
    configure(true);
    responders.get = legacyTargets(WF_1, ORG_X);
    responders.update = () => {
      throw notFound();
    };
    const { updateWorkflowSchedule } = await loadScheduler();

    await updateWorkflowSchedule({
      workflowId: WF_1,
      organizationId: ORG_X,
      cronExpression: "0 9 * * 1",
    });

    expect(calls("delete").map((c) => c.Name)).toEqual([LEGACY_NAME]);
    expect(calls("create").map((c) => c.Name)).toEqual([
      `wraps-wf-sched-${WF_1}`,
    ]);
  });

  it("update sends no Update or Create when the legacy check fails", async () => {
    configure(true);
    responders.get = () => {
      throw throttled();
    };
    const { updateWorkflowSchedule } = await loadScheduler();

    await expect(
      updateWorkflowSchedule({
        workflowId: WF_1,
        organizationId: ORG_X,
        cronExpression: "0 9 * * 1",
      })
    ).rejects.toThrow("Rate exceeded");
    expect(calls("update")).toEqual([]);
    expect(calls("create")).toEqual([]);
  });
});

// =============================================================================
// deleteWorkflowSchedule
// =============================================================================

describe("deleteWorkflowSchedule", () => {
  it("skips deletion when config is not set in dev", async () => {
    configure(false);
    const { deleteWorkflowSchedule } = await loadScheduler();

    await deleteWorkflowSchedule(WF_1, ORG_X);

    expect(mockSend).not.toHaveBeenCalled();
  });

  it("deletes the workflow's schedule and a legacy schedule targeting it", async () => {
    configure(true);
    responders.get = legacyTargets(WF_1, ORG_X);
    const { deleteWorkflowSchedule } = await loadScheduler();

    await deleteWorkflowSchedule(WF_1, ORG_X);

    expect(calls("delete").map((c) => c.Name)).toEqual([
      `wraps-wf-sched-${WF_1}`,
      LEGACY_NAME,
    ]);
    expect(
      calls("delete").every((c) => c.GroupName === "wraps-workflows")
    ).toBe(true);
  });

  it("deletes the current schedule before it retires the legacy one", async () => {
    configure(true);
    responders.get = legacyTargets(WF_1, ORG_X);
    const { deleteWorkflowSchedule } = await loadScheduler();

    await deleteWorkflowSchedule(WF_1, ORG_X);

    expect(order()).toEqual([
      `delete:wraps-wf-sched-${WF_1}`,
      `get:${LEGACY_NAME}`,
      `delete:${LEGACY_NAME}`,
    ]);
  });

  it("deletes the current schedule even when the legacy check fails", async () => {
    configure(true);
    responders.get = () => {
      throw throttled();
    };
    const { deleteWorkflowSchedule } = await loadScheduler();

    await expect(deleteWorkflowSchedule(WF_1, ORG_X)).rejects.toThrow(
      "Rate exceeded"
    );
    expect(calls("delete").map((c) => c.Name)).toEqual([
      `wraps-wf-sched-${WF_1}`,
    ]);
  });

  it("re-throws a failed legacy delete", async () => {
    configure(true);
    responders.get = legacyTargets(WF_1, ORG_X);
    responders.delete = legacyDeleteDenied;
    const { deleteWorkflowSchedule } = await loadScheduler();

    await expect(deleteWorkflowSchedule(WF_1, ORG_X)).rejects.toThrow(
      "Access denied"
    );
  });

  it("leaves a legacy schedule whose target names another org's workflow", async () => {
    configure(true);
    responders.get = legacyTargets(WF_2, ORG_Y);
    const { deleteWorkflowSchedule } = await loadScheduler();

    await deleteWorkflowSchedule(WF_1, ORG_X);

    expect(calls("delete").map((c) => c.Name)).toEqual([
      `wraps-wf-sched-${WF_1}`,
    ]);
  });

  it("names a different schedule than another org's workflow sharing an 8-character id prefix", async () => {
    configure(true);
    const { deleteWorkflowSchedule, updateWorkflowSchedule } =
      await loadScheduler();

    await updateWorkflowSchedule({
      workflowId: WF_1,
      organizationId: ORG_X,
      cronExpression: "0 9 * * 1",
    });
    await deleteWorkflowSchedule(WF_2, ORG_Y);

    const [updated] = calls("update");
    const deleted = calls("delete").map((c) => c.Name);
    expect(deleted).not.toContain(updated.Name);
  });

  it("treats an already-deleted schedule as done", async () => {
    configure(true);
    responders.delete = () => {
      throw notFound();
    };
    const { deleteWorkflowSchedule } = await loadScheduler();

    await expect(deleteWorkflowSchedule(WF_1, ORG_X)).resolves.toBeUndefined();
  });

  it("treats a NotFound whose name was flattened to Error as done", async () => {
    configure(true);
    // AWS SDK v3 sometimes returns name: "Error" with the real type only in message
    responders.delete = () => {
      throw new Error("ResourceNotFoundException: Schedule not found");
    };
    const { deleteWorkflowSchedule } = await loadScheduler();

    await expect(deleteWorkflowSchedule(WF_1, ORG_X)).resolves.toBeUndefined();
  });

  it("re-throws other delete errors", async () => {
    configure(true);
    responders.delete = () => {
      const error = new Error("Access denied");
      error.name = "AccessDeniedException";
      throw error;
    };
    const { deleteWorkflowSchedule } = await loadScheduler();

    await expect(deleteWorkflowSchedule(WF_1, ORG_X)).rejects.toThrow(
      "Access denied"
    );
  });

  it("re-throws a failed legacy check", async () => {
    configure(true);
    responders.get = () => {
      throw throttled();
    };
    const { deleteWorkflowSchedule } = await loadScheduler();

    await expect(deleteWorkflowSchedule(WF_1, ORG_X)).rejects.toThrow(
      "Rate exceeded"
    );
  });
});

// =============================================================================
// Schedule name format
// =============================================================================

describe("Schedule name format", () => {
  it("carries the full workflow id within EventBridge's 64-character limit", async () => {
    configure(false);
    const { createNextWorkflowSchedule } = await loadScheduler();

    const name = await createNextWorkflowSchedule({
      workflowId: WF_1,
      organizationId: ORG_X,
      cronExpression: "0 9 * * *",
    });

    expect(name).toBe(`wraps-wf-sched-${WF_1}`);
    expect(name).toMatch(/^[0-9A-Za-z\-_.]{1,64}$/);
  });
});

// =============================================================================
// WorkflowJob type - schedule-trigger
// =============================================================================

describe("WorkflowJob schedule-trigger type", () => {
  it("should accept schedule-trigger job type", () => {
    const job = {
      type: "schedule-trigger" as const,
      workflowId: "wf-123",
      organizationId: "org-456",
    };

    expect(job.type).toBe("schedule-trigger");
    expect(job.workflowId).toBeDefined();
    expect(job.organizationId).toBeDefined();
  });

  it("should serialize to valid JSON for SQS payload", () => {
    const job = {
      type: "schedule-trigger" as const,
      workflowId: "wf-123",
      organizationId: "org-456",
    };

    const serialized = JSON.stringify(job);
    const parsed = JSON.parse(serialized);

    expect(parsed.type).toBe("schedule-trigger");
    expect(parsed.workflowId).toBe("wf-123");
    expect(parsed.organizationId).toBe("org-456");
  });
});
