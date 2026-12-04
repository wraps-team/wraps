/**
 * The published OpenAPI document, from the real app (src/index.ts), leaves
 * out the routes that must have no SDK counterpart in wraps-js or wraps-py.
 * Plan 097: POST /v1/templates/compile is the dashboard's private path to
 * the template renderer.
 */
import { describe, expect, it, vi } from "vitest";

// index.ts starts a local server unless it thinks it runs on Lambda.
vi.stubEnv("AWS_LAMBDA_FUNCTION_NAME", "openapi-hidden-routes-test");
const { app } = await import("../index");

describe("the real OpenAPI document", () => {
  it("publishes real routes but not POST /v1/templates/compile", async () => {
    const res = await app.handle(new Request("http://localhost/swagger/json"));
    expect(res.status).toBe(200);
    const spec = (await res.json()) as { paths: Record<string, unknown> };
    // Control: a public templates route is there.
    expect(
      Object.keys(spec.paths).some((p) => p.startsWith("/v1/templates/push"))
    ).toBe(true);
    expect(spec.paths["/v1/templates/compile"]).toBeUndefined();
    expect(JSON.stringify(spec)).not.toContain("/v1/templates/compile");
  });
});
