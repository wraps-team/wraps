/**
 * Lambda Handler Header Encoding Tests
 *
 * API Gateway decodes header bytes to a string before the event reaches us, so
 * a value can hold characters above U+00FF (U+FFFD for bytes that aren't valid
 * UTF-8). `new Headers()` throws on those, which turned the request into a 500
 * before the app saw it.
 */

import type { APIGatewayProxyEventV2, Context } from "aws-lambda";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/sentry", () => ({}));
vi.mock("@sentry/aws-serverless", () => ({
  wrapHandler: (fn: (...args: unknown[]) => unknown) => fn,
  captureException: vi.fn(),
}));

let capturedRequest: Request | null = null;

vi.mock("../index", () => ({
  app: {
    handle: vi.fn(async (req: Request) => {
      capturedRequest = req;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }),
  },
}));

function makeEvent(headers: Record<string, string>): APIGatewayProxyEventV2 {
  return {
    version: "2.0",
    routeKey: "ANY /{proxy+}",
    rawPath: "/mcp",
    rawQueryString: "",
    headers: { host: "api.wraps.dev", ...headers },
    requestContext: {
      accountId: "123456789012",
      apiId: "test",
      domainName: "api.wraps.dev",
      domainPrefix: "api",
      http: {
        method: "GET",
        path: "/mcp",
        protocol: "HTTP/1.1",
        sourceIp: "203.0.113.42",
        userAgent: "test",
      },
      requestId: "test-id",
      routeKey: "ANY /{proxy+}",
      stage: "$default",
      time: "01/Jan/2024:00:00:00 +0000",
      timeEpoch: 1_704_067_200_000,
    },
    isBase64Encoded: false,
  } as APIGatewayProxyEventV2;
}

const mockContext = {} as Context;

async function userAgentSeenByApp(userAgent: string): Promise<string | null> {
  const { handler } = await import("../lambda");
  await handler(makeEvent({ "user-agent": userAgent }), mockContext, () => {});
  return capturedRequest?.headers.get("user-agent") ?? null;
}

describe("Lambda handler header encoding", () => {
  beforeEach(() => {
    capturedRequest = null;
  });

  it("serves a request whose header held bytes that aren't valid UTF-8", async () => {
    const seen = await userAgentSeenByApp(
      "ExampleBot/2.0 (+https://example.com; AI\ufffdCYBER)"
    );
    expect(seen).toContain("ExampleBot/2.0 (+https://example.com; AI");
  });

  it("keeps different non-Latin-1 values different", async () => {
    const first = await userAgentSeenByApp("注文");
    const second = await userAgentSeenByApp("请求");
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(first).not.toBe(second);
  });

  it("passes ASCII and Latin-1 values through unchanged", async () => {
    expect(await userAgentSeenByApp("curl/8.0")).toBe("curl/8.0");
    expect(await userAgentSeenByApp("café/1.0")).toBe("café/1.0");
  });
});
