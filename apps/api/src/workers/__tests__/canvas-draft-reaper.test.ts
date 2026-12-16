/**
 * The reaper Lambda refuses to run without the template renderer: a keep
 * there would save the draft uncompiled. The service and the database are
 * mocked: no connection is made.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  reapIdleCanvasDrafts: vi.fn(),
  closeDbConnection: vi.fn(async () => {}),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  flushLogger: vi.fn(async () => {}),
}));

vi.mock("../../lib/sentry", () => ({}));
vi.mock("../../lib/logger", () => ({
  log: mocks.log,
  flushLogger: mocks.flushLogger,
}));
vi.mock("@sentry/aws-serverless", () => ({
  withMonitor: (_slug: string, fn: () => unknown) => fn(),
  wrapHandler: (fn: unknown) => fn,
}));
vi.mock("@wraps/db", () => ({ closeDbConnection: mocks.closeDbConnection }));
vi.mock("../../services/canvas-draft-reaper", () => ({
  reapIdleCanvasDrafts: mocks.reapIdleCanvasDrafts,
}));

import { handler } from "../canvas-draft-reaper";

const context = { getRemainingTimeInMillis: () => 300_000 };
// biome-ignore lint/suspicious/noExplicitAny: the Lambda event is unused
const invoke = () => (handler as any)({}, context, () => {});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.reapIdleCanvasDrafts.mockResolvedValue({
    kept: 1,
    discarded: 0,
    skipped: 0,
    left: 2,
    failed: 0,
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("canvas-draft-reaper handler", () => {
  it("throws without TEMPLATE_RENDERER_FUNCTION and reaps nothing", async () => {
    vi.stubEnv("TEMPLATE_RENDERER_FUNCTION", "");

    await expect(invoke()).rejects.toThrow("TEMPLATE_RENDERER_FUNCTION");

    expect(mocks.reapIdleCanvasDrafts).not.toHaveBeenCalled();
    expect(mocks.closeDbConnection).toHaveBeenCalledTimes(1);
  });

  it("reaps with the renderer set", async () => {
    vi.stubEnv("TEMPLATE_RENDERER_FUNCTION", "renderer-fn");

    await invoke();

    expect(mocks.reapIdleCanvasDrafts).toHaveBeenCalledTimes(1);
    expect(mocks.log.info).toHaveBeenCalledWith(
      "[canvas-draft-reaper] Run complete",
      { kept: 1, discarded: 0, skipped: 0, left: 2, failed: 0 }
    );
  });
});
