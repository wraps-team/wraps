import { forwardToTemplateOps } from "../../../forward";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ orgSlug: string; id: string; turnId: string }>;
};

/** POST /api/[orgSlug]/emails/templates/[id]/editor/drafts/[turnId]/keep -> `POST /v1/templates/:id/drafts/:turnId/keep` */
export async function POST(request: Request, context: RouteContext) {
  const { orgSlug, id, turnId } = await context.params;
  return forwardToTemplateOps({
    request,
    orgSlug,
    id,
    turnId,
    permission: "write",
    method: "POST",
    upstreamPath: `/drafts/${encodeURIComponent(turnId)}/keep`,
    route: "/api/[orgSlug]/emails/templates/[id]/editor/drafts/[turnId]/keep",
  });
}
