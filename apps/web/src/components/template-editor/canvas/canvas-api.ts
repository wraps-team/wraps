import { z } from "zod";

/**
 * The visual canvas's view of the API's template ops routes, reached through
 * the dashboard proxy at `/api/[orgSlug]/emails/templates/[id]/editor/*`.
 */

const propSchema = z.looseObject({
  name: z.string(),
  kind: z.string(),
  value: z.unknown().optional(),
  entries: z
    .array(
      z.looseObject({
        key: z.string(),
        kind: z.string(),
        value: z.unknown().optional(),
      })
    )
    .optional(),
});

const nodeSchema = z.looseObject({
  id: z.string(),
  kind: z.string(),
  childIds: z.array(z.string()),
  tag: z.string().optional(),
  origin: z.string().optional(),
  props: z.array(propSchema).optional(),
  value: z.string().optional(),
  reason: z.string().optional(),
});

const issueSchema = z.looseObject({ message: z.string() });

export const treeSchema = z.looseObject({
  bundleHash: z.string().nullable(),
  entry: z.string(),
  codeOnly: z.boolean(),
  codeOnlyReasons: z.array(z.string()),
  codeNodes: z.array(z.looseObject({ id: z.string(), reason: z.string() })),
  issues: z.array(issueSchema),
  rootId: z.string().nullable(),
  nodes: z.array(nodeSchema),
});

export type CanvasTree = z.infer<typeof treeSchema>;
export type CanvasNode = z.infer<typeof nodeSchema>;
export type CanvasProp = z.infer<typeof propSchema>;
export type CanvasIssue = z.infer<typeof issueSchema>;

export const opsResponseSchema = z.looseObject({
  seq: z.number(),
  bundleHash: z.string(),
});
export const undoResponseSchema = z.looseObject({
  bundleHash: z.string(),
  lastSeq: z.number().nullable(),
});
export const keepResponseSchema = z.looseObject({
  turnId: z.string(),
  bundleHash: z.string(),
});
export type KeepResult = z.infer<typeof keepResponseSchema>;

export const renderResponseSchema = z.looseObject({
  html: z.string(),
  issues: z.array(issueSchema),
});

export const canvasKeys = {
  /** Its own prefix: invalidating a template's detail doesn't refetch the tree. */
  tree: (orgSlug: string, templateId: string, turnId: string | null) =>
    ["template-canvas", orgSlug, templateId, "tree", turnId] as const,
};

/** The path part of a node id (`0.2.1` of `0.2.1#a1b2c3`). */
export function pathOf(id: string): string {
  const i = id.indexOf("#");
  return i === -1 ? id : id.slice(0, i);
}

/** A prop written as a literal, as text; `""` when it isn't. */
export function literalProp(node: CanvasNode, name: string): string {
  const p = node.props?.find((x) => x.name === name);
  return p?.kind === "literal" && p.value !== undefined && p.value !== null
    ? String(p.value)
    : "";
}

/** The tags that take no props. */
const NO_PROPS_TAGS = new Set(["Tailwind", "Preview", "Head"]);

/**
 * Whether a style can be written on this node. A library component's style
 * lives in its own file, a fragment has no tag, and on `Tailwind`, `Preview`
 * and `Head` the engine writes a style that the render then refuses.
 */
export function takesStyle(node: CanvasNode): boolean {
  return (
    node.kind === "element" &&
    node.origin !== "fragment" &&
    !NO_PROPS_TAGS.has(node.tag ?? "")
  );
}

export function editorUrl(orgSlug: string, templateId: string, path: string) {
  return `/api/${encodeURIComponent(orgSlug)}/emails/templates/${encodeURIComponent(templateId)}/editor${path}`;
}

export type ApiResult = {
  status: number;
  body: unknown;
  /** Milliseconds from a `Retry-After` header, when it has one. */
  retryAfterMs: number | null;
};

/** `callEditor`'s default timeout; render and keep pass a longer one. */
export const EDITOR_TIMEOUT_MS = 10_000;

const FAILED: ApiResult = { status: 0, body: null, retryAfterMs: null };

/**
 * One call through the proxy. Never throws for an HTTP status; a network
 * failure, or no answer within `timeoutMs` (the request is aborted), is
 * status 0. A hung request would otherwise hold the session's queue.
 */
export async function callEditor(
  url: string,
  init: {
    method: "GET" | "POST" | "DELETE";
    body?: unknown;
    keepalive?: boolean;
    timeoutMs?: number;
  }
): Promise<ApiResult> {
  const controller = new AbortController();
  // Raced as well as passed as the signal, so the call settles on time even
  // if the request ignores the abort.
  const timedOut = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => reject(controller.signal.reason),
      {
        once: true,
      }
    );
  });
  timedOut.catch(() => null);
  const timer = setTimeout(
    () => controller.abort(),
    init.timeoutMs ?? EDITOR_TIMEOUT_MS
  );
  let res: Response;
  let body: unknown = null;
  try {
    res = await Promise.race([
      fetch(url, {
        method: init.method,
        cache: "no-store",
        // A keepalive request (the page is going away) is left to finish.
        ...(init.keepalive
          ? { keepalive: true }
          : { signal: controller.signal }),
        ...(init.body === undefined
          ? {}
          : {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(init.body),
            }),
      }),
      timedOut,
    ]);
    body = await Promise.race([res.json().catch(() => null), timedOut]);
  } catch {
    return FAILED;
  } finally {
    clearTimeout(timer);
  }
  const retryAfter = Number(res.headers.get("retry-after"));
  return {
    status: res.status,
    body,
    retryAfterMs:
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null,
  };
}

/** The API's `message` (or `error`) from an error body, when it has one. */
export function messageOf(body: unknown): string | null {
  if (typeof body !== "object" || body === null) {
    return null;
  }
  const b = body as { message?: unknown; error?: unknown };
  if (typeof b.message === "string") {
    return b.message;
  }
  return typeof b.error === "string" ? b.error : null;
}

export function errorCodeOf(body: unknown): string | null {
  if (typeof body !== "object" || body === null) {
    return null;
  }
  const e = (body as { error?: unknown }).error;
  return typeof e === "string" ? e : null;
}

export class TreeError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The tree, read with `?turnId=` only for an open draft. Throws `TreeError`. */
export async function fetchTree(
  orgSlug: string,
  templateId: string,
  turnId: string | null
): Promise<CanvasTree> {
  const query = turnId === null ? "" : `?turnId=${encodeURIComponent(turnId)}`;
  const r = await callEditor(editorUrl(orgSlug, templateId, `/tree${query}`), {
    method: "GET",
  });
  if (r.status !== 200) {
    throw new TreeError(
      r.status,
      messageOf(r.body) ?? "Couldn't load the template"
    );
  }
  const parsed = treeSchema.safeParse(r.body);
  if (!parsed.success) {
    throw new TreeError(r.status, "The template's tree didn't parse");
  }
  return parsed.data;
}

/**
 * The current tree's id for a node id the canvas frame sent, or null to drop
 * the click. While the frame is stale after a path-keeping edit, an id the
 * tree no longer has re-maps by path. Once blocks have moved (`shifted`), the
 * frame's ids and paths name other blocks (an identical block that moved
 * into a place takes its id), so every click waits for the new render.
 */
export function resolveFrameId(
  id: string,
  tree: CanvasTree | null,
  frame: { stale: boolean; shifted: boolean }
): string | null {
  if (!tree || frame.shifted) {
    return null;
  }
  if (tree.nodes.some((n) => n.id === id)) {
    return id;
  }
  if (!frame.stale) {
    return null;
  }
  const path = pathOf(id);
  return tree.nodes.find((n) => pathOf(n.id) === path)?.id ?? null;
}

/** Whether the Visual view can edit this tree (and so is the default view). */
export function isVisualEditable(tree: CanvasTree | undefined | null): boolean {
  return !!tree && tree.codeOnly === false && tree.rootId !== null;
}
