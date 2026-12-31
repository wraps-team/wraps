/**
 * Walks every route of every module built with `createAuthenticatedRoutes`,
 * read from the Elysia instances themselves. Shared by the tests that call
 * each route: a caller mocks what it needs, then calls `collectRoutes`.
 */

import { Elysia } from "elysia";
import { createErrorHarness } from "./error-handler-harness";

/**
 * Every module that builds routes with `createAuthenticatedRoutes`, keyed by
 * its path under `apps/api/src`. `api-key-scope-coverage-db.test.ts` fails when
 * a file is added or removed without updating this list.
 */
export const MODULES: Record<string, () => Promise<Record<string, unknown>>> = {
  "(ee)/routes/workflow-schedules.ts": () =>
    import("../(ee)/routes/workflow-schedules"),
  "(ee)/routes/workflows-read.ts": () =>
    import("../(ee)/routes/workflows-read"),
  "(ee)/routes/workflows-sync.ts": () =>
    import("../(ee)/routes/workflows-sync"),
  "(ee)/routes/workflows.ts": () => import("../(ee)/routes/workflows"),
  "routes/account.ts": () => import("../routes/account"),
  "routes/agents.ts": () => import("../routes/agents"),
  "routes/api-keys.ts": () => import("../routes/api-keys"),
  "routes/audit-logs.ts": () => import("../routes/audit-logs"),
  "routes/batch-drafts.ts": () => import("../routes/batch-drafts"),
  "routes/batch-lifecycle.ts": () => import("../routes/batch-lifecycle"),
  "routes/batch.ts": () => import("../routes/batch"),
  "routes/brand-kits.ts": () => import("../routes/brand-kits"),
  "routes/connections.ts": () => import("../routes/connections"),
  "routes/contacts-bulk.ts": () => import("../routes/contacts-bulk"),
  "routes/contacts-topics.ts": () => import("../routes/contacts-topics"),
  "routes/contacts.ts": () => import("../routes/contacts"),
  "routes/domains.ts": () => import("../routes/domains"),
  "routes/email-logs.ts": () => import("../routes/email-logs"),
  "routes/events-read.ts": () => import("../routes/events-read"),
  "routes/events.ts": () => import("../routes/events"),
  "routes/inbound-emails.ts": () => import("../routes/inbound-emails"),
  "routes/metrics.ts": () => import("../routes/metrics"),
  "routes/realtime.ts": () => import("../routes/realtime"),
  "routes/segments.ts": () => import("../routes/segments"),
  "routes/suppressions.ts": () => import("../routes/suppressions"),
  "routes/templates-compile.ts": () => import("../routes/templates-compile"),
  "routes/templates-library.ts": () => import("../routes/templates-library"),
  "routes/templates-migrate.ts": () => import("../routes/templates-migrate"),
  "routes/templates-ops.ts": () => import("../routes/templates-ops"),
  "routes/templates-sync.ts": () => import("../routes/templates-sync"),
  "routes/templates.ts": () => import("../routes/templates"),
  "routes/tenants.ts": () => import("../routes/tenants"),
  "routes/topics.ts": () => import("../routes/topics"),
};

export type Route = {
  key: string;
  method: string;
  path: string;
  app: { handle: (req: Request) => Promise<Response> };
};

export type Fixture = {
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
};

export type Result = { status: number; body: unknown };

export async function collectRoutes(): Promise<Route[]> {
  const routes: Route[] = [];
  for (const load of Object.values(MODULES)) {
    const mod = await load();
    for (const value of Object.values(mod)) {
      if (!(value instanceof Elysia)) continue;
      for (const r of value.routes) {
        const { app } = createErrorHarness();
        routes.push({
          key: `${r.method} ${r.path}`,
          method: r.method,
          path: r.path,
          app: app.use(value),
        });
      }
    }
  }
  return routes;
}

/** Sends `fixture` to `route`. A path parameter it doesn't name is `missing`. */
export async function call(
  route: Route,
  token: string,
  fixture: Fixture,
  missing: string
): Promise<Result> {
  let url = route.path.replace(
    /:(\w+)/g,
    (_, name: string) => fixture.params?.[name] ?? missing
  );
  if (fixture.query) {
    url += `?${new URLSearchParams(fixture.query).toString()}`;
  }
  const hasBody = fixture.body !== undefined;
  const res = await route.app.handle(
    new Request(`http://localhost${url}`, {
      method: route.method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(hasBody ? { "content-type": "application/json" } : {}),
      },
      body: hasBody ? JSON.stringify(fixture.body) : undefined,
    })
  );
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // Not JSON: keep the text.
  }
  return { status: res.status, body };
}

/** The request never reached a handler, or reached the wrong one. */
export function missedTheHandler(result: Result): boolean {
  const body = result.body as { error?: unknown; code?: unknown } | null;
  if (result.status === 401) return true;
  if (result.status === 422) return body?.code === "VALIDATION_FAILED";
  return result.status === 404 && body?.error === "Not found";
}

export function workflowDefinition(prefix: string) {
  return {
    slug: `${prefix}-flow`,
    name: "Coverage workflow",
    sourceTs: "export default {}",
    sourceHash: "0",
    steps: [],
    transitions: [],
    triggerType: "manual",
  };
}

export function templateDefinition(prefix: string) {
  return {
    slug: `${prefix}-template`,
    source: "export default () => null",
    compiledHtml: "<p>hi</p>",
    compiledText: "hi",
    subject: "Hi",
    emailType: "transactional",
    variables: [],
    sourceHash: "0",
    sesTemplateName: `${prefix}-template`,
  };
}
