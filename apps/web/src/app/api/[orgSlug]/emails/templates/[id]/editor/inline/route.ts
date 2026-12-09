import { forwardToTemplateOps } from "../forward";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ orgSlug: string; id: string }> };

// A node id as the engine builds it (the API checks the same pattern): the
// index path, `#`, and six hex digits. It goes upstream as a query parameter,
// never in the path.
const NODE_ID = /^\d+(?:\.\d+)*#[0-9a-f]{6}$/;
const MAX_NODE_ID = 1024;

/**
 * GET /api/[orgSlug]/emails/templates/[id]/editor/inline?nodeId=[&turnId=]
 * Forwards to `GET /v1/templates/:id/inline`, with only `nodeId` and `turnId`
 * passed on. A malformed `nodeId` is a 422 with no upstream call (after the
 * session, rollout and permission checks, like the API's).
 */
export async function GET(request: Request, context: RouteContext) {
  const { orgSlug, id } = await context.params;
  const params = new URL(request.url).searchParams;
  const nodeId = params.get("nodeId") ?? "";
  const turnId = params.get("turnId") ?? undefined;
  const valid = nodeId.length <= MAX_NODE_ID && NODE_ID.test(nodeId);
  return forwardToTemplateOps({
    request,
    orgSlug,
    id,
    turnId,
    permission: "read",
    method: "GET",
    upstreamPath: "/inline",
    query: turnId === undefined ? { nodeId } : { nodeId, turnId },
    ...(valid ? {} : { invalid: "nodeId is not a node id" }),
    route: "/api/[orgSlug]/emails/templates/[id]/editor/inline",
  });
}
