import { forwardToTemplateOps } from "../../forward";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ orgSlug: string; id: string; turnId: string }>;
};

/** DELETE /api/[orgSlug]/emails/templates/[id]/editor/drafts/[turnId] -> `DELETE /v1/templates/:id/drafts/:turnId` */
export async function DELETE(request: Request, context: RouteContext) {
  const { orgSlug, id, turnId } = await context.params;
  return forwardToTemplateOps({
    request,
    orgSlug,
    id,
    turnId,
    permission: "write",
    method: "DELETE",
    upstreamPath: `/drafts/${encodeURIComponent(turnId)}`,
    route: "/api/[orgSlug]/emails/templates/[id]/editor/drafts/[turnId]",
  });
}
