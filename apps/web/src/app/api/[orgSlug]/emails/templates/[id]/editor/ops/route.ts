import { forwardToTemplateOps } from "../forward";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ orgSlug: string; id: string }> };

/** POST /api/[orgSlug]/emails/templates/[id]/editor/ops -> `POST /v1/templates/:id/ops` */
export async function POST(request: Request, context: RouteContext) {
  const { orgSlug, id } = await context.params;
  return forwardToTemplateOps({
    request,
    orgSlug,
    id,
    permission: "write",
    method: "POST",
    upstreamPath: "/ops",
    route: "/api/[orgSlug]/emails/templates/[id]/editor/ops",
  });
}
