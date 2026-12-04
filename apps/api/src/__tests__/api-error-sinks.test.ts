/**
 * The 5xx incident sinks: Sentry keeps the full context, PostHog gets codes
 * and routing only (no URL, message or stack: they carry customer data).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockCapture, mockPostHogCaptureException, mockSentry } = vi.hoisted(
  () => ({
    mockCapture: vi.fn(),
    mockPostHogCaptureException: vi.fn(),
    mockSentry: vi.fn(),
  })
);

vi.mock("@sentry/aws-serverless", () => ({ captureException: mockSentry }));
vi.mock("../lib/posthog", () => ({
  getPostHogClient: vi.fn(() => ({
    capture: mockCapture,
    captureException: mockPostHogCaptureException,
  })),
}));
vi.mock("../lib/logger", () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { captureApiError } from "../lib/api-error-sinks";

const QUERY_MARKER = "QMARKER-victim@example.com";
const MESSAGE_MARKER = "MMARKER-bound-param";

function context(organizationId?: string) {
  return {
    requestId: "req-1",
    url: `https://api.wraps.dev/v1/contacts?search=${QUERY_MARKER}`,
    method: "GET",
    path: "/v1/contacts",
    status: 500,
    organizationId,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("captureApiError", () => {
  it("sends PostHog api_error with codes only, never the URL, message or stack", () => {
    const error = new TypeError(`Failed query: params ${MESSAGE_MARKER}`);
    captureApiError(error, context("org-1"));

    expect(mockCapture).toHaveBeenCalledTimes(1);
    expect(mockCapture).toHaveBeenCalledWith({
      distinctId: "org-1",
      event: "api_error",
      properties: {
        path: "/v1/contacts",
        method: "GET",
        status: 500,
        error_type: "TypeError",
        organization_id: "org-1",
      },
      groups: { organization: "org-1" },
    });
    expect(mockPostHogCaptureException).not.toHaveBeenCalled();
    const sent = JSON.stringify(mockCapture.mock.calls);
    expect(sent).not.toContain(QUERY_MARKER);
    expect(sent).not.toContain(MESSAGE_MARKER);
    expect(sent).not.toContain("search=");
  });

  it("uses distinctId api and no group when there is no org", () => {
    captureApiError(new Error("x"), context());
    const event = mockCapture.mock.calls[0][0];
    expect(event.distinctId).toBe("api");
    expect(event.groups).toBeUndefined();
    expect(event.properties.organization_id).toBeUndefined();
  });

  it("still sends the full context to Sentry", () => {
    const error = new Error("x");
    captureApiError(error, context("org-1"));
    expect(mockSentry).toHaveBeenCalledWith(error, {
      extra: expect.objectContaining({
        url: expect.stringContaining("search="),
      }),
    });
  });
});
