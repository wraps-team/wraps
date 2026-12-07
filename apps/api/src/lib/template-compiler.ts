/**
 * The template store's compiler and context for apps/api (plan 097).
 *
 * Compile runs in the `TemplateRenderer` Lambda: no secrets, no DB, no
 * network, and on SaaS one execution environment per organization (Lambda
 * tenant isolation, `TenantId = organizationId`). This adapter is the trusted
 * side of that hop:
 * - it trims the module set to the entry's import closure and caps it;
 * - it validates whatever comes back as untrusted output;
 * - it re-runs `verifyHtml` here, because a verifier that runs only inside
 *   the renderer can be skipped by an escape.
 *
 * Every failure rejects, which the store treats as "not compiled".
 *
 * The engine's `compile` and `render` are imported only by the in-process
 * branches, for local development and tests, and only when neither Lambda nor
 * production is detected. `POST /v1/templates/compile` (the web app's path to
 * the renderer) calls `compileWithRenderer` directly; `POST
 * /v1/templates/:id/render` calls `renderWithRenderer` (plan 089b).
 */
import {
  InvokeCommand,
  type InvokeCommandOutput,
  LambdaClient,
} from "@aws-sdk/client-lambda";
import { db } from "@wraps/db";
import {
  type CompileResult,
  type ModuleSet,
  parse,
  verifyHtml,
} from "@wraps/template-engine";
import { toSesVariableName } from "@wraps/template-render/mustache-case";
import type {
  CompilerResult,
  StoreContext,
  TemplateCompiler,
  TemplateOrigin,
} from "@wraps/template-store";
import type { AuthContext } from "../middleware/auth";
import { awsDefaults } from "./aws-defaults";
import { log } from "./logger";
import {
  moduleSetSize,
  RENDERER_MAX_BYTES,
  RENDERER_MAX_FILES,
  RENDERER_MAX_TIMEOUT_MS,
  type RendererInput,
  type RendererRenderInput,
  type RendererRenderResult,
  rendererOutputSchema,
  rendererRenderOutputSchema,
} from "./renderer-protocol";

export type RendererFailure =
  | "not_configured"
  | "over_cap"
  | "throttled"
  | "function_missing"
  | "grant_missing"
  | "invoke_failed"
  | "timeout"
  | "crashed"
  | "malformed"
  | "refused"
  | "verification"
  | "parse_disagrees";

/** A compile or render that did not produce trusted output. The message is the log line. */
export class RendererError extends Error {
  readonly kind: RendererFailure;
  constructor(kind: RendererFailure, message: string) {
    super(message);
    this.name = "RendererError";
    this.kind = kind;
  }
}

const RE_THROTTLED = /TooManyRequestsException|Throttl/i;
const RE_NOT_FOUND = /ResourceNotFoundException/;
const RE_ACCESS_DENIED = /AccessDenied|not authorized/i;

/**
 * The entry plus the library files it imports at runtime: an org's whole
 * library goes in every store module set, and the renderer takes at most
 * RENDERER_MAX_FILES. `parsed` is false when the trusted parse threw; the
 * entry then goes alone, so the renderer reports the syntax issue.
 * `nodeIds` is the entry's node ids from the same parse, the only ones a
 * `nodeIds` render may emit: empty when the parse threw.
 */
export function trimModuleSet(moduleSet: ModuleSet): {
  moduleSet: ModuleSet;
  parsed: boolean;
  nodeIds: ReadonlySet<string>;
} {
  const entrySource = moduleSet.files[moduleSet.entry] ?? "";
  try {
    const doc = parse(moduleSet);
    const imports = doc.libraryImports;
    const files: Record<string, string> = {
      [moduleSet.entry]: entrySource,
    };
    for (const path of imports) {
      const source = moduleSet.files[path];
      if (source !== undefined) {
        files[path] = source;
      }
    }
    return {
      moduleSet: { entry: moduleSet.entry, files },
      parsed: true,
      nodeIds: new Set(doc.nodes.keys()),
    };
  } catch {
    return {
      moduleSet: {
        entry: moduleSet.entry,
        files: { [moduleSet.entry]: entrySource },
      },
      parsed: false,
      nodeIds: new Set(),
    };
  }
}

/** Local development and tests only: never on Lambda, never in production. */
function inProcessAllowed(): boolean {
  return (
    !process.env.AWS_LAMBDA_FUNCTION_NAME &&
    process.env.NODE_ENV !== "production"
  );
}

async function compileInProcess(moduleSet: ModuleSet): Promise<CompileResult> {
  const { compile } = await import("@wraps/template-engine");
  return compile(moduleSet);
}

/**
 * Projected like the renderer's answer, so local output has no `variables`
 * either. With `nodeIds`, the ids get the renderer path's check too.
 */
async function renderInProcess(
  moduleSet: ModuleSet,
  props: Record<string, unknown>,
  nodeIds: boolean
): Promise<RendererRenderResult> {
  const { render } = await import("@wraps/template-engine");
  const r = await render(moduleSet, { props, nodeIds });
  if (nodeIds) {
    const ids = trimModuleSet(moduleSet).nodeIds;
    if (verifyHtml(r.html, { stage: "source", nodeIds: ids }).length > 0) {
      fail("verification", "renderer output failed verification", {
        entry: moduleSet.entry,
        mode: "render",
      });
    }
  }
  return { html: r.html, text: r.text, issues: r.issues };
}

let client: LambdaClient | undefined;
let reportedNotConfigured = false;

function lambda(): LambdaClient {
  client ??= new LambdaClient({ ...awsDefaults, maxAttempts: 2 });
  return client;
}

/** On SaaS the renderer is tenant-isolated; self-host runs one tenant and sets "none". */
function tenantIsolated(): boolean {
  return process.env.TEMPLATE_RENDERER_ISOLATION !== "none";
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    return `${err.name}: ${err.message}`;
  }
  return String(err);
}

function invokeFailure(
  err: unknown,
  signal: AbortSignal,
  timeoutMs: number
): RendererError {
  if (signal.aborted) {
    return new RendererError(
      "timeout",
      `template renderer timed out after ${timeoutMs} ms`
    );
  }
  const text = errorText(err);
  if (RE_THROTTLED.test(text)) {
    return new RendererError("throttled", "template renderer throttled");
  }
  if (RE_NOT_FOUND.test(text)) {
    return new RendererError(
      "function_missing",
      "template renderer function not found"
    );
  }
  if (RE_ACCESS_DENIED.test(text)) {
    return new RendererError(
      "grant_missing",
      "template renderer invoke denied (missing lambda:InvokeFunction grant)"
    );
  }
  return new RendererError(
    "invoke_failed",
    `template renderer invoke failed (${err instanceof Error ? err.name : "unknown error"})`
  );
}

/** Warn for load and timing; error for what needs an operator. */
function logFailure(
  err: RendererError,
  data: Record<string, unknown>,
  cause?: unknown
): void {
  if (
    err.kind === "throttled" ||
    err.kind === "timeout" ||
    err.kind === "refused" ||
    err.kind === "over_cap"
  ) {
    log.warn(err.message, { kind: err.kind, ...data });
  } else {
    log.error(err.message, cause ?? err, { kind: err.kind, ...data });
  }
}

function fail(
  kind: RendererFailure,
  message: string,
  data: Record<string, unknown>,
  cause?: unknown
): never {
  const failure = new RendererError(kind, message);
  logFailure(failure, data, cause);
  throw failure;
}

/** The runtime's error type from a FunctionError payload, or FunctionError itself. */
function functionErrorType(out: InvokeCommandOutput): string {
  try {
    const body = JSON.parse(new TextDecoder().decode(out.Payload)) as {
      errorType?: unknown;
    };
    if (typeof body.errorType === "string") {
      return body.errorType.slice(0, 100);
    }
  } catch {
    // Not JSON: keep FunctionError ("Unhandled").
  }
  return out.FunctionError ?? "Unhandled";
}

/**
 * The renderer exits on purpose in two cases: an RSS recycle (checked before
 * it does any work) and intrinsics drift. Either way the environment is gone,
 * so one retry lands in a fresh one. Two attempts in total.
 */
const MAX_ATTEMPTS = 2;

async function invokeRenderer(
  functionName: string,
  input: RendererInput | RendererRenderInput,
  timeoutMs: number
): Promise<unknown> {
  const signal = AbortSignal.timeout(timeoutMs);
  const data = { functionName, entry: input.moduleSet.entry };
  const payload = Buffer.from(JSON.stringify(input));
  for (let attempt = 1; ; attempt++) {
    let out: InvokeCommandOutput;
    try {
      out = await lambda().send(
        new InvokeCommand({
          FunctionName: functionName,
          InvocationType: "RequestResponse",
          // Not spread in, so typecheck proves the SDK has the field.
          TenantId: tenantIsolated() ? input.organizationId : undefined,
          Payload: payload,
        }),
        { abortSignal: signal }
      );
    } catch (err) {
      const failure = invokeFailure(err, signal, timeoutMs);
      logFailure(failure, data, err);
      throw failure;
    }
    if (!out.FunctionError) {
      try {
        return JSON.parse(new TextDecoder().decode(out.Payload));
      } catch {
        fail("malformed", "template renderer returned malformed output", data);
      }
    }
    // The payload is the runtime's error object; its type (Runtime.ExitError,
    // Runtime.OutOfMemory, Sandbox.Timedout) says why.
    const errorType = functionErrorType(out);
    if (
      errorType === "Runtime.ExitError" &&
      attempt < MAX_ATTEMPTS &&
      !signal.aborted
    ) {
      log.warn("template renderer exited; retrying once", {
        ...data,
        errorType,
      });
      continue;
    }
    fail("crashed", `template renderer crashed (${errorType})`, data);
  }
}

/**
 * The renderer's function name, or null when it is unset and the in-process
 * branch may run. Unset anywhere else rejects with `not_configured`.
 */
function rendererFunction(): string | null {
  const functionName = process.env.TEMPLATE_RENDERER_FUNCTION;
  if (functionName) {
    return functionName;
  }
  if (inProcessAllowed()) {
    return null;
  }
  const failure = new RendererError(
    "not_configured",
    "template renderer not configured"
  );
  if (!reportedNotConfigured) {
    reportedNotConfigured = true;
    logFailure(failure, {});
  }
  throw failure;
}

/** The set trimmed to the entry's closure, rejected over the renderer's caps. */
function trimForRenderer(
  moduleSet: ModuleSet,
  data: Record<string, unknown>
): ReturnType<typeof trimModuleSet> {
  const trimmed = trimModuleSet(moduleSet);
  const size = moduleSetSize(trimmed.moduleSet.files);
  if (size.files > RENDERER_MAX_FILES || size.bytes > RENDERER_MAX_BYTES) {
    fail(
      "over_cap",
      `module set over renderer cap (${size.files} files, ${size.bytes} bytes)`,
      data
    );
  }
  return trimmed;
}

/** The renderer's answer, or a rejection when it is malformed or a refusal. */
function parsedOutput<T extends object>(
  schema: {
    safeParse(
      input: unknown
    ): { success: true; data: T | { error: string } } | { success: false };
  },
  raw: unknown,
  data: Record<string, unknown>
): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    fail("malformed", "template renderer returned malformed output", data);
  }
  if ("error" in parsed.data) {
    fail(
      "refused",
      `template renderer refused the input: ${parsed.data.error.slice(0, 200)}`,
      data
    );
  }
  return parsed.data;
}

/**
 * Compile `moduleSet` for `organizationId` in the renderer. Resolves only
 * with output that passed the strict schema and `verifyHtml`.
 */
export async function compileWithRenderer(
  organizationId: string,
  moduleSet: ModuleSet,
  opts: { timeoutMs: number }
): Promise<CompilerResult> {
  const functionName = rendererFunction();
  if (functionName === null) {
    return compileInProcess(moduleSet);
  }

  const data = { functionName, entry: moduleSet.entry };
  const trimmed = trimForRenderer(moduleSet, data);
  const timeoutMs = Math.min(opts.timeoutMs, RENDERER_MAX_TIMEOUT_MS);
  const raw = await invokeRenderer(
    functionName,
    { organizationId, moduleSet: trimmed.moduleSet, timeoutMs },
    timeoutMs
  );

  const { variableSchema, ...rest } = parsedOutput(
    rendererOutputSchema,
    raw,
    data
  );
  const result: CompilerResult = {
    ...rest,
    previewText: rest.previewText,
    variableSchema: checkedSchema(variableSchema, rest.variables, {
      ...data,
      organizationId,
    }),
  };

  if (verifyHtml(result.compiledHtml).length > 0) {
    fail("verification", "renderer output failed verification", data);
  }

  // 088 open item 4: an honest renderer can't report "compiled" for a set the
  // trusted parse rejects (it gets the entry alone, so its library imports
  // don't resolve). If it does, its output is not trusted.
  if (!(trimmed.parsed || result.codeOnly || result.issues.length > 0)) {
    fail(
      "parse_disagrees",
      "renderer reported compiled for a template the trusted parse rejects",
      data
    );
  }
  return result;
}

/**
 * Render `moduleSet` with `props` (test data) for `organizationId` in the
 * renderer (plan 089b). Resolves only with output that passed the strict
 * schema and `verifyHtml` at the "source" stage: `render`'s html has its
 * values substituted, so it carries no Handlebars to check.
 *
 * With `nodeIds`, the html carries the canvas's `data-node-id`s, and each
 * must be one of the entry's ids from the trusted parse, or the output fails
 * verification. A renderer could still put a valid id on the wrong element;
 * an edit made through it stays inside the same template.
 */
export async function renderWithRenderer(
  organizationId: string,
  moduleSet: ModuleSet,
  props: Record<string, unknown>,
  opts: { timeoutMs: number; nodeIds?: boolean }
): Promise<RendererRenderResult> {
  const nodeIds = opts.nodeIds === true;
  const functionName = rendererFunction();
  if (functionName === null) {
    return renderInProcess(moduleSet, props, nodeIds);
  }

  const data = { functionName, entry: moduleSet.entry, mode: "render" };
  const trimmed = trimForRenderer(moduleSet, data);
  const timeoutMs = Math.min(opts.timeoutMs, RENDERER_MAX_TIMEOUT_MS);
  const raw = await invokeRenderer(
    functionName,
    {
      mode: "render",
      organizationId,
      moduleSet: trimmed.moduleSet,
      timeoutMs,
      props,
      // Only when asked: a renderer from before node ids refuses the key,
      // and plain renders must keep working against it.
      ...(nodeIds ? { nodeIds: true } : {}),
    },
    timeoutMs
  );

  const result = parsedOutput(rendererRenderOutputSchema, raw, data);
  const check = nodeIds
    ? { stage: "source" as const, nodeIds: trimmed.nodeIds }
    : { stage: "source" as const };
  if (verifyHtml(result.html, check).length > 0) {
    fail("verification", "renderer output failed verification", data);
  }
  // As for compile: the renderer got the entry alone, so clean output for a
  // set the trusted parse rejects is not trusted.
  if (!(trimmed.parsed || result.issues.length > 0)) {
    fail(
      "parse_disagrees",
      "renderer rendered cleanly a template the trusted parse rejects",
      data
    );
  }
  return result;
}

type SchemaEntry = NonNullable<CompilerResult["variableSchema"]>[number];

/**
 * Untrusted output: keep the schema only when it describes exactly these
 * variables, in order, with the SES name and fallback they imply; otherwise
 * store null ("not derived") and warn, naming the reason but no values. The
 * compile itself still succeeds.
 */
function checkedSchema(
  entries: SchemaEntry[] | undefined,
  variables: readonly { name: string; fallback?: string }[],
  data: Record<string, unknown>
): SchemaEntry[] | null {
  if (entries === undefined) {
    return null;
  }
  const reason = schemaMismatch(entries, variables);
  if (reason === null) {
    return entries;
  }
  log.warn("template renderer variableSchema rejected; storing null", {
    ...data,
    reason,
  });
  return null;
}

function schemaMismatch(
  entries: readonly SchemaEntry[],
  variables: readonly { name: string; fallback?: string }[]
): string | null {
  if (entries.length !== variables.length) {
    return "length";
  }
  for (const [i, e] of entries.entries()) {
    const v = variables[i];
    if (e.name !== v?.name) {
      return `name at ${i}`;
    }
    if (e.sesName !== toSesVariableName(e.name)) {
      return `sesName at ${i}`;
    }
    if (e.fallback !== v.fallback) {
      return `fallback at ${i}`;
    }
  }
  return null;
}

/** The store's compiler for one org. */
export function compilerFor(organizationId: string): TemplateCompiler {
  return (moduleSet, opts) =>
    compileWithRenderer(organizationId, moduleSet, opts);
}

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
    compile: compilerFor(auth.organizationId),
    compileConcurrency: compileConcurrency(),
    log,
  };
}

/** TEMPLATE_RENDER_CONCURRENCY (infra sets 4, self-host 2), else the store's default. */
function compileConcurrency(): number | undefined {
  const value = Number(process.env.TEMPLATE_RENDER_CONCURRENCY);
  return Number.isInteger(value) && value > 0 ? value : undefined;
}
