import { auth } from "@wraps/auth";
import { orgInRollout } from "@wraps/auth/rollout";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { requireRoutePermission } from "@/app/api/shared/route-permission";
import { createRequestLogger } from "@/lib/logger";
import { getOrganizationWithMembership } from "@/lib/organization";

// The visual canvas's proxy to the API's template ops routes. These are route
// handlers, not server actions (which the dashboard otherwise uses for
// mutations), because the canvas keeps its draft on `pagehide` with a
// `keepalive` fetch, and only a same-origin URL can take one. Save-source is
// the precedent. The session token stays server-side: the handler attaches it
// as the Bearer.

// A template id never starts with a dot: `..` would resolve the upstream URL
// out of /v1/templates once it is in the path.
const TEMPLATE_ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/;
// The API's own turnId pattern.
const TURN_ID = /^[A-Za-z0-9_-]{1,64}$/;

const NO_STORE = { "Cache-Control": "no-store" };

const notFound = () =>
  NextResponse.json(
    { error: "not_found", message: "Not found" },
    { status: 404, headers: NO_STORE }
  );

type Forward = {
  request: Request;
  orgSlug: string;
  id: string;
  /** The drafts routes' param, or the tree's `?turnId=`; checked against the API's pattern. */
  turnId?: string;
  permission: "read" | "write";
  method: "GET" | "POST" | "DELETE";
  /** The path under `/v1/templates/:id`, e.g. `/ops`. */
  upstreamPath: string;
  /** Query parameters to forward, already validated. */
  query?: Record<string, string>;
  /**
   * Why the caller's own input check failed, if it did: answered as a 422
   * after the session, rollout and permission checks, with no API call, so
   * the route stays hidden from callers outside the rollout as the API's does.
   */
  invalid?: string;
  /** Route pattern for logs, never the raw path. */
  route: string;
};

/**
 * Session, membership, then the rollout and id/turnId checks (404, so the
 * route stays hidden like the API's), then the permission. Forwards the body
 * unchanged with the session Bearer and the URL's org as `X-Organization-Id`,
 * and returns the API's status and body as they are.
 */
export async function forwardToTemplateOps(f: Forward): Promise<Response> {
  const log = createRequestLogger({
    path: f.route,
    method: f.method,
    orgSlug: f.orgSlug,
  });

  const session = await auth.api.getSession({ headers: await headers() });
  if (!session?.user) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401, headers: NO_STORE }
    );
  }

  const org = await getOrganizationWithMembership(f.orgSlug, session.user.id);
  if (!org) {
    return NextResponse.json(
      { error: "Forbidden" },
      { status: 403, headers: NO_STORE }
    );
  }

  if (
    !(
      orgInRollout(org.id, "template-editor") &&
      TEMPLATE_ID.test(f.id) &&
      (f.turnId === undefined || TURN_ID.test(f.turnId))
    )
  ) {
    return notFound();
  }

  const denied = requireRoutePermission(org.userRole, "templates", [
    f.permission,
  ]);
  if (denied) {
    return denied;
  }

  if (f.invalid !== undefined) {
    return NextResponse.json(
      { error: "invalid_request", message: f.invalid },
      { status: 422, headers: NO_STORE }
    );
  }

  const apiUrl = process.env.NEXT_PUBLIC_API_URL;
  if (!apiUrl) {
    log.error("NEXT_PUBLIC_API_URL is not set");
    return NextResponse.json(
      { error: "API URL not configured" },
      { status: 500, headers: NO_STORE }
    );
  }

  // A keep may come with no body (the pagehide keep): forward none, and no
  // Content-Type, so the API reads it as absent.
  const body = f.method === "GET" ? "" : await f.request.text();
  const upstreamHeaders: Record<string, string> = {
    Authorization: `Bearer ${session.session.token}`,
    "X-Organization-Id": org.id,
  };
  if (body !== "") {
    upstreamHeaders["Content-Type"] = "application/json";
  }
  const search = f.query ? `?${new URLSearchParams(f.query)}` : "";

  try {
    const upstream = await fetch(
      `${apiUrl}/v1/templates/${encodeURIComponent(f.id)}${f.upstreamPath}${search}`,
      {
        method: f.method,
        cache: "no-store",
        headers: upstreamHeaders,
        ...(body === "" ? {} : { body }),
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
    log.error({ err: error }, "Template ops proxy failed");
    return NextResponse.json(
      { error: "Failed to reach the API" },
      { status: 502, headers: NO_STORE }
    );
  }
}
