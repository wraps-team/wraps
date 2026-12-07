import { auth } from "@wraps/auth";
import { orgInRollout } from "@wraps/auth/rollout";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { requireRoutePermission } from "@/app/api/shared/route-permission";
import { createRequestLogger } from "@/lib/logger";
import { getOrganizationWithMembership } from "@/lib/organization";

// Read per request: the poll must see the API's answer, never a cached one.
export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{ orgSlug: string; id: string }>;
};

// A template id never starts with a dot: `..` would resolve the upstream URL
// out of /v1/templates once it is in the path.
const TEMPLATE_ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/;

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * GET /api/[orgSlug]/emails/templates/[id]/changes
 *
 * The template editor's change poll. The browser can't call the API (the
 * session token stays server-side), so this forwards to
 * `GET /v1/templates/:id/ops/head` with the session as Bearer and returns the
 * API's status and body as they are. Outside the `template-editor` rollout it
 * is a 404, like an unknown route.
 */
export async function GET(_request: Request, context: RouteContext) {
  const { orgSlug, id } = await context.params;
  const log = createRequestLogger({
    path: `/api/${orgSlug}/emails/templates/${id}/changes`,
    method: "GET",
    orgSlug,
  });

  const session = await auth.api.getSession({ headers: await headers() });
  if (!session?.user) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401, headers: NO_STORE }
    );
  }

  const org = await getOrganizationWithMembership(orgSlug, session.user.id);
  if (!org) {
    return NextResponse.json(
      { error: "Forbidden" },
      { status: 403, headers: NO_STORE }
    );
  }

  if (!(orgInRollout(org.id, "template-editor") && TEMPLATE_ID.test(id))) {
    return NextResponse.json(
      { error: "not_found", message: "Not found" },
      { status: 404, headers: NO_STORE }
    );
  }

  const denied = requireRoutePermission(org.userRole, "templates", ["read"]);
  if (denied) {
    return denied;
  }

  const apiUrl = process.env.NEXT_PUBLIC_API_URL;
  if (!apiUrl) {
    log.error("NEXT_PUBLIC_API_URL is not set");
    return NextResponse.json(
      { error: "API URL not configured" },
      { status: 500, headers: NO_STORE }
    );
  }

  try {
    const upstream = await fetch(
      `${apiUrl}/v1/templates/${encodeURIComponent(id)}/ops/head`,
      {
        cache: "no-store",
        headers: {
          Authorization: `Bearer ${session.session.token}`,
          "X-Organization-Id": org.id,
        },
      }
    );
    const responseHeaders: Record<string, string> = {
      ...NO_STORE,
      "Content-Type":
        upstream.headers.get("content-type") ?? "application/json",
    };
    const retryAfter = upstream.headers.get("retry-after");
    if (retryAfter) {
      responseHeaders["Retry-After"] = retryAfter;
    }
    return new Response(await upstream.text(), {
      status: upstream.status,
      headers: responseHeaders,
    });
  } catch (error) {
    log.error({ err: error }, "Template change poll failed");
    return NextResponse.json(
      { error: "Failed to reach the API" },
      { status: 502, headers: NO_STORE }
    );
  }
}
