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

import { Elysia } from "elysia";
import { captureApiError } from "../lib/api-error-sinks";
import { handleApiError } from "../lib/error-handler";

const QUERY_MARKER = "QMARKER-victim@example.com";
const MESSAGE_MARKER = "MMARKER-bound-param";
const PATH_MARKER = "alice-marker@example.com";

function context(organizationId?: string) {
  return {
    requestId: "req-1",
    url: `https://api.wraps.dev/v1/suppressions/${PATH_MARKER}?search=${QUERY_MARKER}`,
    method: "DELETE",
    path: `/v1/suppressions/${PATH_MARKER}`,
    route: "/v1/suppressions/:email",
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
        route: "/v1/suppressions/:email",
        method: "DELETE",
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
    expect(sent).not.toContain("alice-marker");
    expect(mockCapture.mock.calls[0][0].properties).not.toHaveProperty("path");
    expect(mockCapture.mock.calls[0][0].properties).not.toHaveProperty("url");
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

describe("handleApiError route context", () => {
  function captureFor(route: string | undefined) {
    const captureException = vi.fn();
    handleApiError(
      {
        error: new Error("boom"),
        request: new Request("https://api.wraps.dev/v1/suppressions/x"),
        code: "UNKNOWN",
        setStatus: 500,
        requestId: "req-1",
        auth: null,
        route,
      },
      { log: { error: vi.fn(), warn: vi.fn() }, captureException }
    );
    return captureException.mock.calls[0][1];
  }

  it("passes the registered route to the sink", () => {
    expect(captureFor("/v1/suppressions/:email").route).toBe(
      "/v1/suppressions/:email"
    );
  });

  it("falls back to unmatched when Elysia gives no route", () => {
    expect(captureFor(undefined).route).toBe("unmatched");
    expect(captureFor("").route).toBe("unmatched");
  });

  it("Elysia's error context carries the pattern, not the raw path", async () => {
    let seen: string | undefined;
    const app = new Elysia()
      .onError(({ route }) => {
        seen = route;
        return "err";
      })
      .delete("/v1/suppressions/:email", () => {
        throw new Error("boom");
      });
    await app.handle(
      new Request(`http://localhost/v1/suppressions/${PATH_MARKER}`, {
        method: "DELETE",
      })
    );
    expect(seen).toBe("/v1/suppressions/:email");
  });

  it("reaches the error report as the prefixed pattern, never the email", async () => {
    const child = new Elysia({ prefix: "/v1/x" }).delete("/:email", () => {
      throw new Error("boom");
    });
    const app = new Elysia()
      .derive(() => ({ requestId: "req-1" }))
      .onError(({ error, request, code, set, requestId, route, ...ctx }) =>
        handleApiError(
          {
            error,
            request,
            code,
            setStatus: set.status,
            requestId,
            route,
            auth: null,
          },
          {
            log: { error: vi.fn(), warn: vi.fn() },
            captureException: captureApiError,
          }
        )
      )
      .use(child);
    const res = await app.handle(
      new Request(`http://localhost/v1/x/${PATH_MARKER}`, { method: "DELETE" })
    );
    expect(res.status).toBe(500);
    expect(mockCapture).toHaveBeenCalledTimes(1);
    expect(mockCapture.mock.calls[0][0].properties.route).toBe("/v1/x/:email");
    expect(JSON.stringify(mockCapture.mock.calls)).not.toContain(
      "alice-marker"
    );
  });
});
