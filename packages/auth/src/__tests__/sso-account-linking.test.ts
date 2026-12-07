/**
 * First OAuth or SSO login for a user that already exists locally goes
 * through better-auth's implicit-linking gate (`handleOAuthUserInfo`).
 *
 * - `requireLocalEmailVerified` stays at better-auth's default (true): a
 *   Google, GitHub or SSO login links only onto a verified local email. SSO
 *   logins on the provider's verified domain link onto unverified users
 *   (SCIM creates them unverified) through `sso({ resolveUser })`, which
 *   `social-account-linking-db.test.ts` drives.
 *
 * - Errors from the SSO callback default-redirect to better-auth's
 *   `/api/auth/error`, whose sanitizer rejects codes containing spaces and
 *   rewrites "account not linked" into an unmappable `/?error=UNKNOWN`.
 *   `onAPIError.errorURL` must point at the sign-in page, which maps raw
 *   codes to human messages.
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("@wraps/email", () => ({
  getWrapsClient: vi.fn(),
}));

import { auth } from "../index";

function accountLinking(): {
  enabled?: boolean;
  disableImplicitLinking?: boolean;
  requireLocalEmailVerified?: boolean;
} {
  return auth.options.account?.accountLinking ?? {};
}

describe("SSO account linking", () => {
  it("links only onto a verified local email by default", () => {
    expect(accountLinking().requireLocalEmailVerified).not.toBe(false);
  });

  it("keeps implicit linking available to the gate", () => {
    // The same gate also refuses on `enabled: false` or
    // `disableImplicitLinking: true`; either would stop every implicit link,
    // verified local emails included.
    expect(accountLinking().enabled).not.toBe(false);
    expect(accountLinking().disableImplicitLinking).not.toBe(true);
  });

  it("routes auth-flow errors to the sign-in page for mapping", () => {
    expect(
      auth.options.onAPIError?.errorURL,
      "onAPIError.errorURL must point at the sign-in page: without it the " +
        "SSO callback falls back to /api/auth/error, whose sanitizer turns " +
        "'account not linked' into an unmappable UNKNOWN."
    ).toBe("/auth");
  });
});
