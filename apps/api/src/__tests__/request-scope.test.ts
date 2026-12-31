import { Elysia } from "elysia";
import { describe, expect, it } from "vitest";
import { requestScope } from "../lib/request-scope";
import { tenantParam } from "../middleware/tenant-param";

const auth = {
  apiKeyId: null,
  organizationId: "org-1",
  userId: null,
  planId: null,
};

describe("requestScope", () => {
  it("throws in a route group without the plugin, rather than fall back to the own list", async () => {
    await expect(requestScope({ auth, set: {} })).rejects.toThrow(
      "doesn't use tenantParam"
    );
  });

  it("answers in a group that uses it", async () => {
    const app = new Elysia()
      .derive(() => ({ auth }))
      .use(tenantParam)
      .get("/", async (ctx) => {
        const requested = await requestScope(ctx);
        return requested.ok ? requested.scope : requested.body;
      });
    const res = await app.handle(new Request("http://localhost/"));
    expect(await res.json()).toEqual({
      organizationId: "org-1",
      tenantId: null,
    });
  });
});
