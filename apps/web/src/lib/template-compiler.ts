/**
 * The template store's compiler and context for apps/web (server only).
 *
 * apps/web never compiles a template itself (plan 097, design §5.13.1). The
 * store's compile goes to the API's hidden `POST /v1/templates/compile` with
 * the caller's own session as Bearer, and the API invokes the isolated
 * renderer, so one renderer and one invoke grant serve both apps. With no
 * session there is nothing to forward: the compile rejects ("not compiled")
 * and never falls back to compiling here.
 *
 * Routes and actions take a store context from `templateStoreContext`. (The
 * browser-side editor preview is lib/compile-template.ts, which this does not
 * touch.)
 */
import { auth } from "@wraps/auth";
import { db } from "@wraps/db";
import {
  type CompileResult,
  type ModuleSet,
  parse,
} from "@wraps/template-engine";
import type {
  StoreContext,
  StoreLogger,
  TemplateCompiler,
  TemplateOrigin,
} from "@wraps/template-store";
import { headers } from "next/headers";
import { type Logger, logger } from "@/lib/logger";

/**
 * The entry plus the library files it imports (the store sends the org's
 * whole library; the renderer takes at most 50 files). The entry goes alone
 * when the parse fails, so the renderer reports the syntax issue. The API
 * adapter (apps/api/src/lib/template-compiler.ts) trims the same way.
 */
export function trimModuleSet(moduleSet: ModuleSet): ModuleSet {
  const files: Record<string, string> = {
    [moduleSet.entry]: moduleSet.files[moduleSet.entry] ?? "",
  };
  try {
    for (const path of parse(moduleSet).libraryImports) {
      const source = moduleSet.files[path];
      if (source !== undefined) {
        files[path] = source;
      }
    }
  } catch {
    // The entry alone.
  }
  return { entry: moduleSet.entry, files };
}

/**
 * Of the store's budget, what the web side keeps for its own hops (API
 * Gateway, a possibly cold API handler), so the API answers, success or
 * timeout, before this side gives up.
 */
export const WEB_HOP_RESERVE_MS = 750;
const MIN_RENDERER_BUDGET_MS = 1000;

/** The renderer budget the API gets for a store budget of `timeoutMs`. */
export function apiBudgetFor(timeoutMs: number): number {
  // 9,000 is RENDERER_MAX_TIMEOUT_MS in the API, whose route refuses more.
  return Math.min(
    9000,
    Math.max(MIN_RENDERER_BUDGET_MS, timeoutMs - WEB_HOP_RESERVE_MS)
  );
}

/** The store's compiler for one org: each call forwards the current request's session. */
export function compilerFor(organizationId: string): TemplateCompiler {
  return async (moduleSet, { timeoutMs }) => {
    const session = await auth.api.getSession({ headers: await headers() });
    if (!session) {
      throw new Error("template compile: no session to forward to the API");
    }
    const apiUrl = process.env.NEXT_PUBLIC_API_URL;
    if (!apiUrl) {
      throw new Error("template compile: NEXT_PUBLIC_API_URL is not set");
    }
    const response = await fetch(`${apiUrl}/v1/templates/compile`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${session.session.token}`,
        "X-Organization-Id": organizationId,
      },
      body: JSON.stringify({
        moduleSet: trimModuleSet(moduleSet),
        timeoutMs: apiBudgetFor(timeoutMs),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      let reason = "";
      try {
        const body = (await response.json()) as { error?: unknown };
        if (typeof body.error === "string") {
          reason = `: ${body.error.slice(0, 200)}`;
        }
      } catch {
        // No JSON body.
      }
      throw new Error(
        `template compile: API answered ${response.status}${reason}`
      );
    }
    // The API validated the renderer's output and re-ran verifyHtml on it.
    return (await response.json()) as CompileResult;
  };
}

/** Adapts pino's `(obj, msg)` to the store's `(message, data)`. */
export function storeLogger(log: Logger = logger): StoreLogger {
  return {
    warn: (message, data) => log.warn(data ?? {}, message),
    error: (message, err, data) => log.error({ err, ...data }, message),
  };
}

export function templateStoreContext(input: {
  organizationId: string;
  userId: string | null;
  origin?: TemplateOrigin;
  db?: StoreContext["db"];
  log?: Logger;
}): StoreContext {
  return {
    db: input.db ?? db,
    organizationId: input.organizationId,
    userId: input.userId,
    apiKeyId: null,
    origin: input.origin ?? "dashboard",
    compile: compilerFor(input.organizationId),
    log: storeLogger(input.log),
  };
}
