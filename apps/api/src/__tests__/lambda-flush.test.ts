/** The Lambda handler flushes PostHog before it returns, and a failed flush never fails the response. */

import type { APIGatewayProxyEventV2, Context } from "aws-lambda";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockFlush } = vi.hoisted(() => ({ mockFlush: vi.fn() }));

vi.mock("../lib/sentry", () => ({}));
vi.mock("@sentry/aws-serverless", () => ({
  wrapHandler: (fn: unknown) => fn,
  captureException: vi.fn(),
}));
vi.mock("../lib/logger", () => ({ flushLogger: vi.fn(async () => {}) }));
vi.mock("../lib/posthog", () => ({
  getPostHogClient: vi.fn(() => ({ flush: mockFlush })),
}));
vi.mock("../index", () => ({
  app: {
    handle: vi.fn(async () => new Response("{}", { status: 200 })),
  },
}));

const event = {
  version: "2.0",
  routeKey: "ANY /v1/contacts",
  rawPath: "/v1/contacts",
  rawQueryString: "",
  headers: { host: "api.wraps.dev" },
  requestContext: {
    http: { method: "GET", path: "/v1/contacts", sourceIp: "203.0.113.1" },
    requestId: "r",
  },
  isBase64Encoded: false,
} as unknown as APIGatewayProxyEventV2;

beforeEach(() => {
  mockFlush.mockReset();
});

describe("Lambda handler PostHog flush", () => {
  it("flushes PostHog after handling the request", async () => {
    mockFlush.mockResolvedValue(undefined);
    const { handler } = await import("../lambda");
    const res = (await handler(event, {} as Context, () => {})) as {
      statusCode: number;
    };
    expect(res.statusCode).toBe(200);
    expect(mockFlush).toHaveBeenCalledTimes(1);
  });

  it("returns the response when the flush rejects", async () => {
    mockFlush.mockRejectedValue(new Error("network"));
    const { handler } = await import("../lambda");
    const res = (await handler(event, {} as Context, () => {})) as {
      statusCode: number;
    };
    expect(res.statusCode).toBe(200);
    expect(mockFlush).toHaveBeenCalledTimes(1);
  });

  it("returns the response when the flush never settles", async () => {
    vi.useFakeTimers();
    try {
      mockFlush.mockReturnValue(new Promise(() => {}));
      const { handler } = await import("../lambda");
      const pending = handler(event, {} as Context, () => {}) as Promise<{
        statusCode: number;
      }>;
      await vi.advanceTimersByTimeAsync(500);
      const res = await pending;
      expect(res.statusCode).toBe(200);
      expect(mockFlush).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
