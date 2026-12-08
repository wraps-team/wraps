import type { DbOrTx } from "@wraps/db";
import type {
  CompileResult,
  ModuleSet,
  VariableSchemaEntry,
} from "@wraps/template-engine";

/**
 * What a compiler resolves with: the engine's result, with `variableSchema`
 * widened. Undefined is an older renderer that doesn't emit it; null is one
 * the trusted side refused to store (the renderer adapter's name check).
 */
export type CompilerResult = Omit<CompileResult, "variableSchema"> & {
  variableSchema?: VariableSchemaEntry[] | null;
};

/**
 * Compiles a module set. Injected so the render can run outside the request
 * process (an isolated renderer); the store never imports the engine's
 * `compile`. A rejection or a timeout is "not compiled": the write still
 * succeeds with the writer's fallback.
 */
export type TemplateCompiler = (
  moduleSet: ModuleSet,
  opts: { timeoutMs: number }
) => Promise<CompilerResult>;

/** Default budget for one compile. */
export const DEFAULT_COMPILE_TIMEOUT_MS = 5000;

/** Where a write came from. API keys and MCP clients (even over a session) are `api`; a dashboard session is `dashboard`. */
export type TemplateOrigin = "dashboard" | "api" | "cli";

/**
 * The app's logger, adapted to one shape: apps/api's `log` already is this;
 * apps/web adapts its pino logger (`log.warn(obj, msg)`).
 */
export type StoreLogger = {
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, error?: unknown, data?: Record<string, unknown>): void;
};

/**
 * Every store function takes one. `organizationId` scopes every query
 * (invariant 4), including lookups by id. Pass a transaction as `db` to make
 * the store's writes part of the caller's (an audit-log row, say). A store
 * function runs in the caller's transaction when given one, else opens its
 * own; it takes no savepoint, so a throw rolls back the caller's whole
 * transaction.
 */
export type StoreContext = {
  db: DbOrTx;
  organizationId: string;
  /** The acting user (`lastEditedBy`, `createdBy`), or null for a key whose creator is gone, or a worker. */
  userId: string | null;
  /** Set when an API key made the request. Not stored yet (the op log, plan 089, will record it). */
  apiKeyId: string | null;
  origin: TemplateOrigin;
  compile: TemplateCompiler;
  /** Per compile; defaults to DEFAULT_COMPILE_TIMEOUT_MS. */
  compileTimeoutMs?: number;
  /** Compiles a CLI batch runs at once; defaults to DEFAULT_COMPILE_CONCURRENCY. */
  compileConcurrency?: number;
  log?: StoreLogger;
};
