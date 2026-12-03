/**
 * Test-only stand-in for the API's `POST /v1/templates/compile` (plan 097).
 *
 * apps/web's store compiles by forwarding the session to that route, which
 * invokes the isolated renderer. Route tests that assert the engine's
 * compiled output answer it here, in process, so they need neither a running
 * API nor a renderer. Every other fetch goes through untouched.
 *
 * Production apps/web never imports the engine's `compile`
 * (`apps/api/src/__tests__/renderer-architecture.test.ts`); this file is the
 * test-only exception.
 */
import { compile, type ModuleSet } from "@wraps/template-engine";
import { afterAll, beforeAll, vi } from "vitest";

const API = "http://compile-api.test";

/** Calls to the stubbed route, for assertions. */
export const compileApiCalls: Array<{
  headers: Record<string, string>;
  moduleSet: ModuleSet;
}> = [];

export function stubCompileApi(): void {
  beforeAll(() => {
    const realFetch = globalThis.fetch;
    vi.stubEnv("NEXT_PUBLIC_API_URL", API);
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url !== `${API}/v1/templates/compile`) {
          return realFetch(input, init);
        }
        const body = JSON.parse(String(init?.body)) as {
          moduleSet: ModuleSet;
        };
        compileApiCalls.push({
          headers: init?.headers as Record<string, string>,
          moduleSet: body.moduleSet,
        });
        return Response.json(await compile(body.moduleSet));
      }
    );
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
}
