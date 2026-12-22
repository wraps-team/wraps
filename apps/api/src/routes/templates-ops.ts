/**
 * The template editor's ops API (plan 089a, design §2.1-2.2, §3.1, §5.7):
 * the tree, one text block's runs for the canvas's rich-text editor,
 * applying ops against a bundleHash (staged in a per-turn draft unless
 * `commit: true`), keep / undo / discard of a draft, the op-log poll, and a
 * render with test data (plan 089b).
 *
 * Unreleased: every handler calls `requireRollout` first, then
 * `requirePermission`, then validates with zod. No Elysia body, query or
 * params schema, because Elysia would answer invalid input with a 422 before
 * the rollout gate runs and reveal the route. Hidden from OpenAPI until GA.
 *
 * Runs only `parse` and `inlineBlockFor` (and, through the store, `apply`
 * and `bundleHash`)
 * in-process; commit and keep compile through the injected renderer, and
 * render goes through `renderWithRenderer`.
 */
import {
  type DocNode,
  inlineBlockFor,
  LIMITS,
  opSchema,
  parse,
  TemplateParseError,
} from "@wraps/template-engine";
import {
  DEFAULT_COMPILE_TIMEOUT_MS,
  discardDraft,
  listOpenDrafts,
  listTemplateOps,
  loadTemplateModuleSet,
  MAX_OPS_PAGE,
  type OpsConflict,
  type OpsInvalid,
  templateOpsHead,
  undoDraftChange,
} from "@wraps/template-store";
import { z } from "zod";
import { auditIp } from "../lib/audit-ip";
import { COMPILE_PER_MINUTE, overCompileBudget } from "../lib/compile-budget";
import { overHeadPollLimit } from "../lib/head-poll-limit";
import { testDataSchema } from "../lib/renderer-protocol";
import { requirePermission } from "../lib/require-permission";
import { requireRollout } from "../lib/require-rollout";
import {
  RendererError,
  type RendererFailure,
  renderWithRenderer,
  templateStoreContext,
} from "../lib/template-compiler";
import { createAuthenticatedRoutes, getAuth } from "../middleware/auth";
import { rateLimitMiddleware } from "../middleware/rate-limit";
import {
  applyOpsWithAudit,
  keepDraftWithAudit,
  type OpsActor,
  opsOrigin,
  opsSource,
} from "../services/template-ops";
import { RENDERER_FAILURE_STATUS } from "./templates-compile";

const HIDDEN = { detail: { hide: true } } as const;

const turnIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const idSchema = z.string().min(1).max(64);

const opsBody = z
  .object({
    bundleHash: z.string().min(1).max(128),
    ops: z.array(z.unknown()).min(1).max(LIMITS.opsPerApply),
    turnId: turnIdSchema.optional(),
    commit: z.boolean().optional(),
    client: z.string().max(64).optional(),
  })
  .strict();

const keepBody = z
  .object({ through: z.number().int().positive().optional() })
  .strict()
  .optional();

const undoBody = z.object({ seq: z.number().int().positive() }).strict();

const opsQuery = z.object({
  after: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_OPS_PAGE).optional(),
});

const treeQuery = z.object({ turnId: turnIdSchema.optional() });

/** A node id as `parse` builds it: the index path, `#`, and six hex digits of the node's hash. */
const nodeIdSchema = z
  .string()
  .max(1024)
  .regex(/^\d+(?:\.\d+)*#[0-9a-f]{6}$/);

const inlineQuery = z.object({
  nodeId: nodeIdSchema,
  turnId: turnIdSchema.optional(),
});

const renderBody = z
  .object({
    testData: testDataSchema.optional(),
    turnId: turnIdSchema.optional(),
    /** Put each node's tree id on its element as `data-node-id`, for the canvas. */
    nodeIds: z.boolean().optional(),
  })
  .strict()
  .optional();

/**
 * What a render caller is told per renderer failure. Fixed text: the
 * adapter's messages can carry renderer-controlled strings (a refusal's
 * reason, a crash's error type) and infrastructure names.
 */
const RENDER_FAILURE_MESSAGE: Record<RendererFailure, string> = {
  not_configured: "template rendering is not configured on this server",
  over_cap:
    "the template and the library files it imports are over the renderer's size cap",
  throttled: "the renderer is busy; retry shortly",
  function_missing: "the renderer is unavailable",
  grant_missing: "the renderer is unavailable",
  invoke_failed: "the renderer could not be reached",
  timeout: "the render timed out",
  crashed: "the renderer failed while rendering",
  malformed: "the renderer returned output that failed validation",
  refused: "the renderer refused the input",
  verification: "the rendered HTML failed verification",
  parse_disagrees: "the renderer's output disagrees with the template's parse",
};

/** A renderer from before plan 089b: its strict compile schema refuses the render input. */
const OLD_RENDERER_REFUSAL = "invalid input: (root) unrecognized_keys";

type Ctx = { set: { status?: number | string } };

function fail(ctx: Ctx, status: number, body: Record<string, unknown>) {
  ctx.set.status = status;
  return body;
}

function notFound(ctx: Ctx, what: "Template" | "Draft" | "Change") {
  return fail(ctx, 404, { error: "not_found", message: `${what} not found` });
}

function unsupported(ctx: Ctx) {
  return fail(ctx, 422, {
    error: "unsupported_template",
    message:
      "SMS, tiptap and source-less templates can't be edited with ops; use PATCH /v1/templates/:id",
  });
}

function conflict(ctx: Ctx, r: OpsConflict) {
  return fail(ctx, 409, {
    error: "conflict",
    reason: r.reason,
    message:
      r.reason === "bundleHash"
        ? "bundleHash is stale: re-read the tree and retry"
        : `op ${r.opIndex} names a node id that is no longer there: re-read the tree and retry`,
    ...(r.opIndex === null ? {} : { opIndex: r.opIndex }),
    currentBundleHash: r.currentBundleHash,
  });
}

function invalid(ctx: Ctx, r: Pick<OpsInvalid, "message" | "opIndex">) {
  return fail(ctx, 422, {
    error: "invalid_op",
    message: r.message,
    opIndex: r.opIndex,
  });
}

function invalidRequest(ctx: Ctx, error: z.ZodError) {
  return fail(ctx, 422, {
    error: "invalid_request",
    message: error.issues
      .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
      .join("; "),
  });
}

function overBudget(ctx: Ctx) {
  return fail(ctx, 429, {
    error: `Compile rate limit exceeded: ${COMPILE_PER_MINUTE} per minute`,
  });
}

function actorOf(ctx: { request: Request }): OpsActor {
  return {
    auth: getAuth(ctx),
    ipAddress: auditIp(ctx.request),
    userAgent: ctx.request.headers.get("user-agent"),
  };
}

/** A failed render; the adapter already logged it with the renderer's own reason. */
function renderFailure(ctx: Ctx, err: RendererError) {
  if (err.kind === "refused" && err.message.includes(OLD_RENDERER_REFUSAL)) {
    return fail(ctx, 503, {
      error: "render_unavailable",
      message: "template rendering is not available yet; retry later",
    });
  }
  return fail(ctx, RENDERER_FAILURE_STATUS[err.kind], {
    error: "render_failed",
    kind: err.kind,
    message: RENDER_FAILURE_MESSAGE[err.kind],
  });
}

type FlatNode = Omit<DocNode, "children"> & { childIds: string[] };

/**
 * The tree in document order, each node without `children` and with
 * `childIds`. `Doc.nodes` holds the same objects as the tree, so `root` and
 * nested `children` are never serialised.
 */
function flatten(root: DocNode | null): FlatNode[] {
  const out: FlatNode[] = [];
  const walk = (node: DocNode) => {
    const children = "children" in node ? node.children : [];
    const { children: _children, ...rest } = node as DocNode & {
      children?: DocNode[];
    };
    out.push({ ...rest, childIds: children.map((c) => c.id) } as FlatNode);
    for (const child of children) {
      walk(child);
    }
  };
  if (root) {
    walk(root);
  }
  return out;
}

function unparsedTree(entry: string, message: string) {
  return {
    bundleHash: null,
    entry,
    codeOnly: false,
    codeOnlyReasons: [],
    codeNodes: [],
    rootId: null,
    nodes: [],
    issues: [{ at: "module", message }],
  };
}

/** Params and the gates every route shares, in order: rollout, permission, params. */
async function gate(
  ctx: Parameters<typeof requireRollout>[0] & Ctx & { params: unknown },
  action: "read" | "write"
): Promise<
  { ok: true; id: string; turnId: string | null } | { ok: false; body: unknown }
> {
  const rollout = requireRollout(ctx, "template-editor");
  if (!rollout.ok) {
    return { ok: false, body: rollout.body };
  }
  const permission = await requirePermission(ctx, "templates", [action]);
  if (!permission.ok) {
    return { ok: false, body: permission.body };
  }
  const params = ctx.params as { id?: unknown; turnId?: unknown };
  const id = idSchema.safeParse(params.id);
  if (!id.success) {
    return { ok: false, body: notFound(ctx, "Template") };
  }
  if (params.turnId === undefined) {
    return { ok: true, id: id.data, turnId: null };
  }
  const turnId = turnIdSchema.safeParse(params.turnId);
  if (!turnId.success) {
    return { ok: false, body: notFound(ctx, "Draft") };
  }
  return { ok: true, id: id.data, turnId: turnId.data };
}

export const templatesOpsRoutes = createAuthenticatedRoutes("/v1/templates")
  .use(rateLimitMiddleware)
  .get(
    "/:id/tree",
    async (ctx) => {
      const g = await gate(ctx, "read");
      if (!g.ok) {
        return g.body;
      }
      const query = treeQuery.safeParse(ctx.query);
      if (!query.success) {
        return invalidRequest(ctx, query.error);
      }
      const loaded = await loadTemplateModuleSet(
        templateStoreContext(getAuth(ctx), opsOrigin(getAuth(ctx))),
        g.id,
        { turnId: query.data.turnId }
      );
      if (loaded.kind === "not_found") {
        return notFound(ctx, query.data.turnId ? "Draft" : "Template");
      }
      if (loaded.kind === "unsupported") {
        return unsupported(ctx);
      }
      if (loaded.kind === "unparseable") {
        return unparsedTree(loaded.entryPath, loaded.message);
      }
      try {
        const doc = parse(loaded.moduleSet);
        return {
          bundleHash: loaded.bundleHash,
          entry: loaded.entryPath,
          codeOnly: doc.codeOnly,
          codeOnlyReasons: doc.codeOnlyReasons,
          codeNodes: doc.codeNodes,
          issues: doc.issues,
          rootId: doc.root?.id ?? null,
          nodes: flatten(doc.root),
        };
      } catch (err) {
        if (err instanceof TemplateParseError) {
          return unparsedTree(loaded.entryPath, err.message);
        }
        throw err;
      }
    },
    HIDDEN
  )
  .get(
    "/:id/inline",
    async (ctx) => {
      const g = await gate(ctx, "read");
      if (!g.ok) {
        return g.body;
      }
      const query = inlineQuery.safeParse(ctx.query);
      if (!query.success) {
        return invalidRequest(ctx, query.error);
      }
      const loaded = await loadTemplateModuleSet(
        templateStoreContext(getAuth(ctx), opsOrigin(getAuth(ctx))),
        g.id,
        { turnId: query.data.turnId }
      );
      if (loaded.kind === "not_found") {
        return notFound(ctx, query.data.turnId ? "Draft" : "Template");
      }
      if (loaded.kind === "unsupported") {
        return unsupported(ctx);
      }
      if (loaded.kind === "unparseable") {
        return { bundleHash: null, ok: false, reason: loaded.message };
      }
      let block: ReturnType<typeof inlineBlockFor>;
      try {
        block = inlineBlockFor(loaded.moduleSet, query.data.nodeId);
      } catch (err) {
        if (err instanceof TemplateParseError) {
          return { bundleHash: null, ok: false, reason: err.message };
        }
        throw err;
      }
      if (!block.ok) {
        return { bundleHash: loaded.bundleHash, ...block };
      }
      return {
        bundleHash: loaded.bundleHash,
        ok: true,
        blockId: block.blockId,
        runs: block.runs,
        stringOnly: block.stringOnly,
        plainOnly: block.plain,
        stringOnlyKeys: block.stringOnlyKeys,
        newStringOnlyMarks: block.newStringOnlyMarks,
        keyNodeIds: block.keyNodeIds,
        // The saved row's (org-scoped by the load), not a draft's: free
        // typing of `{{name}}` covers a variable the draft added.
        variables: loaded.row.variableSchema?.map((v) => v.name) ?? [],
      };
    },
    HIDDEN
  )
  .post(
    "/:id/ops",
    async (ctx) => {
      const g = await gate(ctx, "write");
      if (!g.ok) {
        return g.body;
      }
      const body = opsBody.safeParse(ctx.body);
      if (!body.success) {
        return invalidRequest(ctx, body.error);
      }
      const ops: unknown[] = [];
      for (const [i, raw] of body.data.ops.entries()) {
        // The public schema only: internal ops are for undo, server-side.
        const op = opSchema.safeParse(raw);
        if (!op.success) {
          return invalid(ctx, {
            message: `op ${i} is invalid: ${op.error.issues.map((x) => x.message).join("; ")}`,
            opIndex: i,
          });
        }
        ops.push(op.data);
      }
      const actor = actorOf(ctx);
      const commit = body.data.commit === true;
      if (commit && (await overCompileBudget(actor.auth.organizationId))) {
        return overBudget(ctx);
      }
      const r = await applyOpsWithAudit(actor, {
        id: g.id,
        ops,
        bundleHash: body.data.bundleHash,
        turnId: body.data.turnId,
        commit,
        source: opsSource(actor.auth, body.data.client),
        client: body.data.client ?? null,
      });
      switch (r.kind) {
        case "ok":
          return {
            seq: r.seq,
            turnId: r.turnId,
            committed: r.committed,
            bundleHash: r.bundleHash,
            diffs: r.diffs,
            stale: r.stale,
          };
        case "not_found":
          return notFound(ctx, "Template");
        case "unsupported":
          return unsupported(ctx);
        case "conflict":
          return conflict(ctx, r);
        case "invalid":
          return invalid(ctx, r);
        case "library_edit_unsupported":
          return fail(ctx, 422, {
            error: "library_edit_unsupported",
            message: `ops may edit only the template's own file for now, not ${r.paths.join(", ")}`,
          });
        case "draft_limit":
          return fail(ctx, 422, { error: "draft_limit", message: r.message });
        case "draft_open":
          return invalid(ctx, {
            message: `turn ${r.turnId} has an open draft: use POST /v1/templates/${g.id}/drafts/${r.turnId}/keep`,
            opIndex: null,
          });
        default:
          return r satisfies never;
      }
    },
    HIDDEN
  )
  .get(
    "/:id/ops",
    async (ctx) => {
      const g = await gate(ctx, "read");
      if (!g.ok) {
        return g.body;
      }
      const query = opsQuery.safeParse(ctx.query);
      if (!query.success) {
        return invalidRequest(ctx, query.error);
      }
      const r = await listTemplateOps(
        templateStoreContext(getAuth(ctx), opsOrigin(getAuth(ctx))),
        { id: g.id, ...query.data }
      );
      if (r.kind === "not_found") {
        return notFound(ctx, "Template");
      }
      if (r.kind === "unsupported") {
        return unsupported(ctx);
      }
      return {
        ops: r.ops,
        lastSeq: r.lastSeq,
        currentBundleHash: r.currentBundleHash,
        drafts: r.drafts,
      };
    },
    HIDDEN
  )
  .get(
    "/:id/drafts",
    async (ctx) => {
      const g = await gate(ctx, "read");
      if (!g.ok) {
        return g.body;
      }
      const r = await listOpenDrafts(
        templateStoreContext(getAuth(ctx), opsOrigin(getAuth(ctx))),
        { id: g.id }
      );
      if (r.kind === "not_found") {
        return notFound(ctx, "Template");
      }
      if (r.kind === "unsupported") {
        return unsupported(ctx);
      }
      return { drafts: r.drafts };
    },
    HIDDEN
  )
  .post(
    "/:id/drafts/:turnId/keep",
    async (ctx) => {
      const g = await gate(ctx, "write");
      if (!g.ok) {
        return g.body;
      }
      const body = keepBody.safeParse(ctx.body ?? undefined);
      if (!body.success) {
        return invalidRequest(ctx, body.error);
      }
      const actor = actorOf(ctx);
      if (await overCompileBudget(actor.auth.organizationId)) {
        return overBudget(ctx);
      }
      const r = await keepDraftWithAudit(actor, {
        id: g.id,
        turnId: g.turnId as string,
        through: body.data?.through,
      });
      switch (r.kind) {
        case "ok":
          return {
            turnId: r.turnId,
            bundleHash: r.bundleHash,
            keptSeqs: r.keptSeqs,
          };
        case "not_found":
          return notFound(ctx, "Draft");
        case "unsupported":
          return unsupported(ctx);
        case "conflict":
          return conflict(ctx, r);
        case "invalid":
          return invalid(ctx, r);
        // A library file no longer lets the draft parse: the same 422 the
        // canvas already shows without discarding. The draft stays open.
        case "unparseable":
          return invalid(ctx, { message: r.message, opIndex: null });
        case "not_idle":
          throw new Error("unreachable: the keep route passes no idleBefore");
        default:
          return r satisfies never;
      }
    },
    HIDDEN
  )
  .post(
    "/:id/drafts/:turnId/undo",
    async (ctx) => {
      const g = await gate(ctx, "write");
      if (!g.ok) {
        return g.body;
      }
      const body = undoBody.safeParse(ctx.body);
      if (!body.success) {
        return invalidRequest(ctx, body.error);
      }
      const r = await undoDraftChange(
        templateStoreContext(getAuth(ctx), opsOrigin(getAuth(ctx))),
        { id: g.id, turnId: g.turnId as string, seq: body.data.seq }
      );
      switch (r.kind) {
        case "ok":
          return { seq: r.seq, bundleHash: r.bundleHash, lastSeq: r.lastSeq };
        case "not_found":
          return notFound(ctx, "Change");
        case "unsupported":
          return unsupported(ctx);
        case "conflict":
          return conflict(ctx, r);
        case "invalid":
          return invalid(ctx, r);
        case "not_last":
          return fail(ctx, 409, {
            error: "conflict",
            reason: "not_last",
            message:
              "only the draft's newest change can be undone; undo that first, or discard the draft",
            lastSeq: r.lastSeq,
          });
        default:
          return r satisfies never;
      }
    },
    HIDDEN
  )
  .post(
    "/:id/render",
    async (ctx) => {
      const g = await gate(ctx, "read");
      if (!g.ok) {
        return g.body;
      }
      const body = renderBody.safeParse(ctx.body ?? undefined);
      if (!body.success) {
        return invalidRequest(ctx, body.error);
      }
      const auth = getAuth(ctx);
      if (await overCompileBudget(auth.organizationId)) {
        return overBudget(ctx);
      }
      const turnId = body.data?.turnId;
      const loaded = await loadTemplateModuleSet(
        templateStoreContext(auth, opsOrigin(auth)),
        g.id,
        { turnId }
      );
      if (loaded.kind === "not_found") {
        return notFound(ctx, turnId ? "Draft" : "Template");
      }
      if (loaded.kind === "unsupported") {
        return unsupported(ctx);
      }
      // Body testData was checked by renderBody; a stored row's never was,
      // and some writers don't cap it. Over the cap, the renderer would
      // refuse it on every call.
      const props = testDataSchema.safeParse(
        body.data?.testData ?? loaded.row.testData ?? {}
      );
      if (!props.success) {
        return fail(ctx, 422, {
          error: "invalid_request",
          message:
            "the template's stored testData can't be rendered (over the size cap, or not an object); pass testData in the body",
        });
      }
      try {
        // An unparseable entry still renders: the engine reports the syntax
        // issue, with empty html, and there is no bundleHash to return.
        const r = await renderWithRenderer(
          auth.organizationId,
          loaded.moduleSet,
          props.data,
          {
            timeoutMs: DEFAULT_COMPILE_TIMEOUT_MS,
            nodeIds: body.data?.nodeIds === true,
          }
        );
        return {
          html: r.html,
          text: r.text,
          issues: r.issues,
          bundleHash: loaded.kind === "ok" ? loaded.bundleHash : null,
        };
      } catch (err) {
        if (err instanceof RendererError) {
          return renderFailure(ctx, err);
        }
        throw err;
      }
    },
    HIDDEN
  )
  .delete(
    "/:id/drafts/:turnId",
    async (ctx) => {
      const g = await gate(ctx, "write");
      if (!g.ok) {
        return g.body;
      }
      const r = await discardDraft(
        templateStoreContext(getAuth(ctx), opsOrigin(getAuth(ctx))),
        {
          id: g.id,
          turnId: g.turnId as string,
        }
      );
      if (r.kind === "not_found") {
        return notFound(ctx, "Draft");
      }
      if (r.kind === "unsupported") {
        return unsupported(ctx);
      }
      if (r.kind === "not_idle") {
        throw new Error("unreachable: the discard route passes no idleBefore");
      }
      return { turnId: r.turnId, discarded: true };
    },
    HIDDEN
  );

/**
 * The change poll's head read. Its own group, without `rateLimitMiddleware`:
 * an editor polls it every 2 s, so it is counted in the handler after the
 * rollout gate (an org outside the rollout never reaches a counter), by
 * `overHeadPollLimit`.
 */
export const templatesOpsHeadRoutes = createAuthenticatedRoutes(
  "/v1/templates"
).get(
  "/:id/ops/head",
  async (ctx) => {
    const g = await gate(ctx, "read");
    if (!g.ok) {
      return g.body;
    }
    const auth = getAuth(ctx);
    if (await overHeadPollLimit(auth, ctx.set)) {
      return fail(ctx, 429, {
        error: "rate_limited",
        message: "Too many change polls; slow down and retry shortly",
      });
    }
    const r = await templateOpsHead(
      templateStoreContext(auth, opsOrigin(auth)),
      g.id
    );
    if (r.kind === "not_found") {
      return notFound(ctx, "Template");
    }
    if (r.kind === "unsupported") {
      return unsupported(ctx);
    }
    return {
      lastSeq: r.lastSeq,
      currentBundleHash: r.currentBundleHash,
      updatedAt: r.updatedAt,
      draftsUpdatedAt: r.draftsUpdatedAt,
      drafts: r.drafts,
    };
  },
  HIDDEN
);
