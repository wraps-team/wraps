/**
 * `TemplateRenderer` Lambda handler (plan 097, design §5.13.1).
 *
 * Compiles one template's module set with the engine and returns the
 * `CompileResult`, or `{ error }` when it refuses the input. With
 * `mode: "render"` (plan 089b) it renders the set with test data instead and
 * returns `{ html, text, issues }`. It runs where an
 * escape from the interpreter finds nothing to steal: no secrets in its
 * environment, a role that can only write its own log group and manage its
 * own ENIs, no network (a VPC with no route out), no DB.
 *
 * Containment between orgs:
 * - SaaS: the function is tenant-isolated (Lambda `PER_TENANT`) and the API
 *   invokes it with `TenantId = organizationId`, so an execution environment
 *   only ever serves one org. The handler refuses a payload whose
 *   `organizationId` differs from `context.tenantId`.
 * - Self-host (`TEMPLATE_RENDERER_ISOLATION=none`): one tenant per
 *   deployment, so there is no other org to reach.
 *
 * Within one environment it runs warm on the main thread, with two
 * backstops: a snapshot of the built-in prototypes, compared after each
 * call (drift exits the process, discarding its output), and an RSS cap
 * checked at the start of each call (the engine's process-wide caches grow).
 *
 * It never logs a module set or an output. It imports the engine, zod and
 * the protocol file only.
 */
import {
  type CompileResult,
  compile,
  LIMITS,
  render,
} from "@wraps/template-engine";
import type { z } from "zod";
import {
  type RendererInput,
  type RendererRenderResult,
  rendererInputSchema,
  rendererRenderInputSchema,
} from "./lib/renderer-protocol";

// The role's temporary credentials. Nothing here calls AWS, and the Node
// runtime client reads only its own AWS_LAMBDA_* variables after init. This
// covers an interpreter-level escape that reads process.env; a process-level
// one can still read /proc/self/environ, which is why the role is narrow.
for (const name of [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
]) {
  delete process.env[name];
}

const ISOLATED = process.env.TEMPLATE_RENDERER_ISOLATION !== "none";
const MIB = 1024 * 1024;
const RSS_LIMIT_BYTES =
  (Number(process.env.RENDERER_RSS_LIMIT_MB) || 768) * MIB;
/** Exit code for a planned recycle, distinct from drift's 1. */
const EXIT_RECYCLE = 75;
const DEFAULT_TIME_MS = LIMITS.timeMs;

const WATCHED: ReadonlyArray<readonly [string, object]> = [
  ["Object", Object],
  ["Object.prototype", Object.prototype],
  ["Function.prototype", Function.prototype],
  ["Array.prototype", Array.prototype],
  ["String.prototype", String.prototype],
  ["Number.prototype", Number.prototype],
  ["Map.prototype", Map.prototype],
  ["Set.prototype", Set.prototype],
];

type Snapshot = {
  proto: object | null;
  keys: Array<string | symbol>;
  descriptors: PropertyDescriptor[];
};

function snapshot(target: object): Snapshot {
  const keys = Reflect.ownKeys(target);
  return {
    proto: Object.getPrototypeOf(target),
    keys,
    descriptors: keys.map(
      (k) => Object.getOwnPropertyDescriptor(target, k) as PropertyDescriptor
    ),
  };
}

const BASELINE = WATCHED.map(([, target]) => snapshot(target));

function sameDescriptor(
  a: PropertyDescriptor,
  b: PropertyDescriptor | undefined
): boolean {
  return (
    b !== undefined &&
    a.value === b.value &&
    a.get === b.get &&
    a.set === b.set &&
    a.writable === b.writable &&
    a.enumerable === b.enumerable &&
    a.configurable === b.configurable
  );
}

/** The name of the first built-in that changed since init, or null. */
export function intrinsicsDrift(): string | null {
  for (let i = 0; i < WATCHED.length; i++) {
    const [name, target] = WATCHED[i] as readonly [string, object];
    const base = BASELINE[i] as Snapshot;
    const keys = Reflect.ownKeys(target);
    if (
      Object.getPrototypeOf(target) !== base.proto ||
      keys.length !== base.keys.length
    ) {
      return name;
    }
    for (let j = 0; j < base.keys.length; j++) {
      const key = base.keys[j] as string | symbol;
      if (
        !sameDescriptor(
          base.descriptors[j] as PropertyDescriptor,
          Object.getOwnPropertyDescriptor(target, key)
        )
      ) {
        return name;
      }
    }
  }
  return null;
}

/** Only the parts of Lambda's context this handler reads. */
type RendererContext = { tenantId?: string };

export type RendererResponse =
  | CompileResult
  | RendererRenderResult
  | { error: string };

function refusal(error: z.ZodError): { error: string } {
  // Paths and codes only: zod messages can echo input.
  const detail = error.issues
    .slice(0, 5)
    .map((i) => `${i.path.join(".") || "(root)"} ${i.code}`)
    .join("; ");
  return { error: `invalid input: ${detail}` };
}

/** A missing `mode` means compile: that is the shape an old API sends. */
function isRenderEvent(event: unknown): boolean {
  return (
    typeof event === "object" &&
    event !== null &&
    (event as { mode?: unknown }).mode === "render"
  );
}

export async function handler(
  event: unknown,
  context: RendererContext
): Promise<RendererResponse> {
  const rss = process.memoryUsage.rss();
  if (rss > RSS_LIMIT_BYTES) {
    // Checked before any work: Lambda freezes the environment once a call
    // returns, so it can't exit after answering. The API retries this call
    // once, in a new environment.
    console.error(
      `renderer: recycling the environment at ${Math.round(rss / MIB)} MiB RSS`
    );
    process.exit(EXIT_RECYCLE);
  }

  // Chosen by `mode`, not parsed as a union: a union's error would replace
  // today's compile refusal detail with `(root) invalid_union`.
  let input: RendererInput;
  let props: Record<string, unknown> | null = null;
  let nodeIds = false;
  if (isRenderEvent(event)) {
    const parsed = rendererRenderInputSchema.safeParse(event);
    if (!parsed.success) {
      return refusal(parsed.error);
    }
    const { mode: _mode, props: data, nodeIds: ids, ...rest } = parsed.data;
    input = rest;
    props = data;
    nodeIds = ids === true;
  } else {
    const parsed = rendererInputSchema.safeParse(event);
    if (!parsed.success) {
      return refusal(parsed.error);
    }
    input = parsed.data;
  }
  const { organizationId, moduleSet, timeoutMs } = input;
  if (ISOLATED && context.tenantId !== organizationId) {
    return { error: "organizationId does not match the invocation's tenant" };
  }

  // The interpreter's wall-clock budget, so it stops before the caller gives
  // up. LIMITS is process-wide, so it goes back after the call.
  LIMITS.timeMs = Math.min(DEFAULT_TIME_MS, timeoutMs);
  const mode = props === null ? "compile" : "render";
  let result: CompileResult | RendererRenderResult;
  try {
    if (props !== null) {
      const r = await render(moduleSet, { props, nodeIds });
      // Projected: the protocol carries no `variables`.
      result = { html: r.html, text: r.text, issues: r.issues };
    } else {
      result = await compile(moduleSet);
    }
  } finally {
    LIMITS.timeMs = DEFAULT_TIME_MS;
  }

  const drift = intrinsicsDrift();
  if (drift !== null) {
    // An escape changed a built-in. Nothing computed in this realm is
    // trusted, and the next call must not run in it.
    console.error(`renderer: ${drift} changed during a ${mode}; exiting`);
    process.exit(1);
  }
  return result;
}
