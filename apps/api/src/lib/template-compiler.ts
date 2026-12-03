/**
 * The template store's compiler and context for apps/api.
 *
 * `compileTemplate` is the only place in apps/api that imports the engine's
 * `compile`: it renders in process until the isolated renderer lands, and is
 * the seam that renderer replaces. Routes take a store context from
 * `templateStoreContext` and never call `compile` themselves.
 */
import { db } from "@wraps/db";
import { compile } from "@wraps/template-engine";
import type {
  StoreContext,
  TemplateCompiler,
  TemplateOrigin,
} from "@wraps/template-store";
import type { AuthContext } from "../middleware/auth";
import { log } from "./logger";

export const compileTemplate: TemplateCompiler = (moduleSet) =>
  compile(moduleSet);

export function templateStoreContext(
  auth: Pick<AuthContext, "organizationId" | "userId" | "apiKeyId">,
  origin: TemplateOrigin,
  database: StoreContext["db"] = db
): StoreContext {
  return {
    db: database,
    organizationId: auth.organizationId,
    userId: auth.userId ?? null,
    apiKeyId: auth.apiKeyId ?? null,
    origin,
    compile: compileTemplate,
    log,
  };
}
