import { forwardToTemplateOps } from "../forward";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ orgSlug: string; id: string }> };

/**
 * GET /api/[orgSlug]/emails/templates/[id]/editor/tree[?turnId=]
 * Forwards to `GET /v1/templates/:id/tree`, with only `turnId` passed on.
 */
export async function GET(request: Request, context: RouteContext) {
  const { orgSlug, id } = await context.params;
  const turnId = new URL(request.url).searchParams.get("turnId") ?? undefined;
  return forwardToTemplateOps({
    request,
    orgSlug,
    id,
    turnId,
    permission: "read",
    method: "GET",
    upstreamPath: "/tree",
    query: turnId === undefined ? undefined : { turnId },
    route: "/api/[orgSlug]/emails/templates/[id]/editor/tree",
  });
}
