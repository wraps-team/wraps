/**
 * The published OpenAPI document, from the real app (src/index.ts), leaves
 * out the routes that must have no SDK counterpart in wraps-js or wraps-py.
 * Plan 097: POST /v1/templates/compile is the dashboard's private path to
 * the template renderer. Plan 089a: the template ops routes (and plan 089b's
 * render) are hidden until the editor reaches GA, and so are the template
 * library routes, the template variable codemod's and the realtime
 * connect-ticket route. The tenant routes are hidden while their rollout is.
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

  it("leaves out every template ops route (plans 089a, 089b)", async () => {
    // Prove the ops routes are mounted, so their absence below means hidden.
    const mounted = await app.handle(
      new Request("http://localhost/v1/templates/x/tree")
    );
    expect(mounted.status).toBe(401);
    const render = await app.handle(
      new Request("http://localhost/v1/templates/x/render", { method: "POST" })
    );
    expect(render.status).toBe(401);

    const res = await app.handle(new Request("http://localhost/swagger/json"));
    const spec = (await res.json()) as { paths: Record<string, unknown> };
    for (const path of [
      "/v1/templates/{id}/tree",
      "/v1/templates/{id}/inline",
      "/v1/templates/{id}/ops",
      "/v1/templates/{id}/ops/head",
      "/v1/templates/{id}/drafts",
      "/v1/templates/{id}/drafts/{turnId}",
      "/v1/templates/{id}/drafts/{turnId}/keep",
      "/v1/templates/{id}/drafts/{turnId}/undo",
      "/v1/templates/{id}/render",
    ]) {
      expect(spec.paths[path]).toBeUndefined();
    }
    // Any spelling of the params (`{id}`, `:id`); /v1/batch/drafts is unrelated.
    expect(JSON.stringify(spec)).not.toMatch(
      /\/v1\/templates\/[^"]*\/(tree|inline|ops|drafts|render)/
    );
  });

  it("leaves out the realtime ticket route", async () => {
    // Prove it is mounted, so its absence below means hidden.
    const mounted = await app.handle(
      new Request("http://localhost/v1/realtime/tickets", { method: "POST" })
    );
    expect(mounted.status).toBe(401);

    const res = await app.handle(new Request("http://localhost/swagger/json"));
    const spec = (await res.json()) as { paths: Record<string, unknown> };
    expect(spec.paths["/v1/realtime/tickets"]).toBeUndefined();
    expect(JSON.stringify(spec)).not.toContain("/v1/realtime");
  });

  it("leaves out the template library routes", async () => {
    // Mounted: unauthenticated requests reach auth, not the unknown-route 404.
    for (const [method, path] of [
      ["GET", "/v1/templates/library"],
      ["GET", "/v1/templates/library/file?path=a.ts"],
      ["PUT", "/v1/templates/library/file"],
    ] as const) {
      const res = await app.handle(
        new Request(`http://localhost${path}`, { method })
      );
      expect({ method, path, status: res.status }).toEqual({
        method,
        path,
        status: 401,
      });
    }

    const res = await app.handle(new Request("http://localhost/swagger/json"));
    const spec = (await res.json()) as { paths: Record<string, unknown> };
    expect(spec.paths["/v1/templates/library"]).toBeUndefined();
    expect(spec.paths["/v1/templates/library/file"]).toBeUndefined();
    expect(JSON.stringify(spec)).not.toContain("/v1/templates/library");
  });

  it("leaves out POST /v1/templates/migrate-variables", async () => {
    // Mounted: an unauthenticated request reaches auth, not the unknown-route 404.
    const mounted = await app.handle(
      new Request("http://localhost/v1/templates/migrate-variables", {
        method: "POST",
      })
    );
    expect(mounted.status).toBe(401);

    const res = await app.handle(new Request("http://localhost/swagger/json"));
    const spec = (await res.json()) as { paths: Record<string, unknown> };
    expect(JSON.stringify(spec)).not.toContain("migrate-variables");
  });

  it("leaves out the tenant routes", async () => {
    // Mounted: unauthenticated requests reach auth, not the unknown-route 404.
    for (const [method, path] of [
      ["GET", "/v1/tenants"],
      ["POST", "/v1/tenants"],
      ["GET", "/v1/tenants/acme"],
      ["PATCH", "/v1/tenants/acme"],
      ["DELETE", "/v1/tenants/acme"],
    ] as const) {
      const res = await app.handle(
        new Request(`http://localhost${path}`, { method })
      );
      expect({ method, path, status: res.status }).toEqual({
        method,
        path,
        status: 401,
      });
    }

    const res = await app.handle(new Request("http://localhost/swagger/json"));
    const spec = JSON.stringify(await res.json());
    expect(spec).not.toContain("/v1/tenants");
    // Nor a `tenant` parameter or field on the routes that take one.
    expect(spec).toContain("/v1/topics");
    expect(spec).toContain("/v1/segments");
    expect(spec).not.toMatch(/tenant/i);
  });
});
