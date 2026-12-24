/** Codes a user causes (cancelled consent, stale tab) — worth a warning, not a page. */
const USER_CAUSED_CODES = new Set([
  "access_denied",
  "invalid_state",
  "state_mismatch",
  "please_restart_the_process",
]);

export type AuthResponseIssue =
  | { kind: "server_error"; status: number; path: string }
  | {
      kind: "error_redirect";
      code: string;
      level: "error" | "warning";
      path: string;
    };

/** better-auth's OAuth and SSO (OIDC) callbacks: `/callback/:id`, `/sso/callback[/:providerId]`. */
const CALLBACK_PATH =
  /^\/api\/auth\/(callback\/[^/]+|sso\/callback(\/[^/]+)?)$/;

type RequestFacts = Pick<Request, "method" | "headers">;

// True when no sign-in could have made this request. Judged by the request, not
// the code alone: the same codes also follow real failures, which stay reported.
function isProbe(code: string, url: URL, request?: RequestFacts): boolean {
  if (code === "state_not_found") {
    // An IdP adds a parameter (an IdP-started login may send only `iss`), and a
    // browser mid-sign-in has better-auth's state cookie even if the query is lost.
    return (
      request?.method === "GET" &&
      CALLBACK_PATH.test(url.pathname) &&
      url.search === "" &&
      !request.headers.has("cookie")
    );
  }
  // The error page opened directly; a code it can't map also becomes UNKNOWN.
  return (
    code === "UNKNOWN" &&
    url.pathname === "/api/auth/error" &&
    !url.searchParams.has("error")
  );
}

export function classifyAuthResponse(
  requestUrl: string,
  response: Response,
  request?: RequestFacts
): AuthResponseIssue | undefined {
  const url = new URL(requestUrl);
  const path = url.pathname;
  if (response.status >= 500) {
    return { kind: "server_error", status: response.status, path };
  }
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location");
    if (!location) return;
    const code = new URL(location, requestUrl).searchParams.get("error");
    if (!code || isProbe(code, url, request)) return;
    return {
      kind: "error_redirect",
      code,
      level: USER_CAUSED_CODES.has(code) ? "warning" : "error",
      path,
    };
  }
  return;
}
