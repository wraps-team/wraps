/**
 * The template store's compiler and context for apps/web (server only).
 *
 * `compileTemplateOnServer` is the only place in apps/web that imports the
 * engine's `compile`: it renders in process until the isolated renderer
 * lands, and is the seam that renderer replaces. Routes and actions take a
 * store context from `templateStoreContext` and never call `compile`
 * themselves. (The browser-side editor preview is lib/compile-template.ts,
 * which this does not touch.)
 */
import { db } from "@wraps/db";
import { compile } from "@wraps/template-engine";
import type {
  StoreContext,
  StoreLogger,
  TemplateCompiler,
  TemplateOrigin,
} from "@wraps/template-store";
import { type Logger, logger } from "@/lib/logger";

export const compileTemplateOnServer: TemplateCompiler = (moduleSet) =>
  compile(moduleSet);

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
    compile: compileTemplateOnServer,
    log: storeLogger(input.log),
  };
}
