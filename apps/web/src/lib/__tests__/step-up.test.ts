import { REAUTH_REQUIRED as SERVER_REAUTH_REQUIRED } from "@wraps/auth/step-up/session";
import { describe, expect, it } from "vitest";
import { isReauthRequired, REAUTH_REQUIRED } from "../step-up";

describe("REAUTH_REQUIRED", () => {
  it("is the string the server returns", () => {
    expect(REAUTH_REQUIRED).toBe(SERVER_REAUTH_REQUIRED);
  });
});

describe("isReauthRequired", () => {
  it("recognises a server action's failure", () => {
    expect(isReauthRequired({ success: false, error: "REAUTH_REQUIRED" })).toBe(
      true
    );
  });

  it("recognises a better-auth client error", () => {
    expect(
      isReauthRequired({
        data: null,
        error: { code: "REAUTH_REQUIRED", status: 403 },
      })
    ).toBe(true);
  });

  it("ignores other failures and successes", () => {
    expect(isReauthRequired({ success: false, error: "Not allowed" })).toBe(
      false
    );
    expect(isReauthRequired({ success: true })).toBe(false);
    expect(
      isReauthRequired({ data: null, error: { code: "BEARER_NOT_ACCEPTED" } })
    ).toBe(false);
    expect(isReauthRequired({ data: { ok: true }, error: null })).toBe(false);
    expect(isReauthRequired(null)).toBe(false);
    expect(isReauthRequired(undefined)).toBe(false);
    expect(isReauthRequired("REAUTH_REQUIRED")).toBe(false);
  });
});
