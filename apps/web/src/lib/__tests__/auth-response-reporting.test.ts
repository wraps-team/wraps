import { classifyAuthResponse } from "@/lib/auth-response-reporting";

const URL_ = "http://localhost:3000/api/auth/callback/google";

describe("classifyAuthResponse", () => {
  it("classifies a 500 as a server_error with the request path", () => {
    const response = new Response(null, { status: 500 });

    expect(classifyAuthResponse(URL_, response)).toEqual({
      kind: "server_error",
      status: 500,
      path: "/api/auth/callback/google",
    });
  });

  it("classifies a redirect to ?error=internal_server_error as error level", () => {
    const response = new Response(null, {
      status: 302,
      headers: { location: "/auth?error=internal_server_error" },
    });

    expect(classifyAuthResponse(URL_, response)).toEqual({
      kind: "error_redirect",
      code: "internal_server_error",
      level: "error",
      path: "/api/auth/callback/google",
    });
  });

  it("classifies a redirect to ?error=access_denied as warning level", () => {
    const response = new Response(null, {
      status: 302,
      headers: { location: "/auth?error=access_denied" },
    });

    const issue = classifyAuthResponse(URL_, response);
    expect(issue?.kind).toBe("error_redirect");
    expect(issue?.kind === "error_redirect" && issue.level).toBe("warning");
  });

  it("returns undefined for a redirect with no error param", () => {
    const response = new Response(null, {
      status: 302,
      headers: { location: "/onboarding" },
    });

    expect(classifyAuthResponse(URL_, response)).toBeUndefined();
  });

  it("returns undefined for 200 and 401", () => {
    expect(
      classifyAuthResponse(URL_, new Response(null, { status: 200 }))
    ).toBeUndefined();
    expect(
      classifyAuthResponse(URL_, new Response(null, { status: 401 }))
    ).toBeUndefined();
  });

  it("returns undefined for a redirect with no location header", () => {
    const response = new Response(null, { status: 302 });

    expect(classifyAuthResponse(URL_, response)).toBeUndefined();
  });

  describe("requests no sign-in could produce", () => {
    const AUTH = "http://localhost:3000/api/auth";
    const redirectTo = (code: string) =>
      new Response(null, {
        status: 302,
        headers: { location: `/auth?error=${code}` },
      });
    const GET = new Request(AUTH);
    const POST = new Request(AUTH, { method: "POST" });
    const GET_WITH_COOKIE = new Request(AUTH, {
      headers: { cookie: "better-auth.state=abc" },
    });

    it.each(["/callback/google", "/sso/callback/acme", "/sso/callback"])(
      "returns undefined for state_not_found on a cookieless GET %s",
      (path) => {
        expect(
          classifyAuthResponse(
            `${AUTH}${path}`,
            redirectTo("state_not_found"),
            GET
          )
        ).toBeUndefined();
      }
    );

    it.each([
      ["code", GET, "/callback/google?code=abc"],
      ["error", GET, "/callback/google?error=access_denied"],
      ["state", GET, "/callback/google?state=abc"],
      ["an empty state", GET, "/callback/google?state="],
      [
        "a sign-in started at the IdP",
        GET,
        "/sso/callback/acme?iss=https://idp.example",
      ],
      ["any other parameter", GET, "/callback/google?x=1"],
      ["a browser that lost its query", GET_WITH_COOKIE, "/callback/google"],
      [
        "an SSO browser that lost its query",
        GET_WITH_COOKIE,
        "/sso/callback/acme",
      ],
      ["a POST", POST, "/callback/google"],
      ["an unknown request", undefined, "/callback/google"],
      ["another path", GET, "/sign-in/social"],
      ["another callback-like path", GET, "/sso/saml2/callback/acme"],
    ])("keeps state_not_found an error for %s", (_name, request, path) => {
      expect(
        classifyAuthResponse(
          `${AUTH}${path}`,
          redirectTo("state_not_found"),
          request
        )
      ).toMatchObject({ code: "state_not_found", level: "error" });
    });

    it("returns undefined for UNKNOWN only when /api/auth/error got no error", () => {
      const response = redirectTo("UNKNOWN");

      expect(
        classifyAuthResponse(`${AUTH}/error`, response, GET)
      ).toBeUndefined();
      for (const path of [
        "/error?error=account%20not%20linked",
        "/error?error=",
        "/callback/google",
      ]) {
        expect(
          classifyAuthResponse(`${AUTH}${path}`, response, GET)
        ).toMatchObject({ code: "UNKNOWN", level: "error" });
      }
    });

    it("still reports a real failure on a bare callback or error page", () => {
      for (const path of ["/callback/google", "/error"]) {
        expect(
          classifyAuthResponse(
            `${AUTH}${path}`,
            redirectTo("internal_server_error"),
            GET
          )
        ).toMatchObject({ code: "internal_server_error", level: "error" });
        expect(
          classifyAuthResponse(
            `${AUTH}${path}`,
            new Response(null, { status: 500 }),
            GET
          )
        ).toMatchObject({ kind: "server_error", status: 500 });
      }
    });
  });
});
