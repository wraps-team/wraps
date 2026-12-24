/**
 * better-auth swallows its own failures: OAuth callbacks log and redirect to
 * `?error=internal_server_error`, endpoints log and answer 500. Without a
 * custom logger none of it reached Sentry, and the 1.7.1 `account.issuer`
 * break stopped every signup for nine days unnoticed.
 */

import { APIError } from "better-auth/api";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const captureException = vi.fn();

vi.mock("@sentry/nextjs", () => ({ captureException }));
vi.mock("@wraps/email", () => ({ getWrapsClient: vi.fn() }));

describe("better-auth error reporting", () => {
  let auth: typeof import("../index").auth;
  let reportAuthSideEffectFailure: typeof import("../index").reportAuthSideEffectFailure;

  beforeAll(async () => {
    ({ auth, reportAuthSideEffectFailure } = await import("../index"));
  }, 60_000);

  beforeEach(() => {
    captureException.mockClear();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  it("reports the error better-auth logs internally", async () => {
    const ctx = await auth.$context;
    const failure = new Error('The field "issuer" does not exist');

    ctx.logger.error("Better auth was unable to query your database.", failure);

    expect(captureException).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({ tags: { feature: "better-auth" } })
    );
  });

  it("reports message-only errors as a synthetic Error", async () => {
    const ctx = await auth.$context;

    ctx.logger.error("OAuth account references a missing user.");

    const [reported] = captureException.mock.calls[0] ?? [];
    expect(reported).toBeInstanceOf(Error);
    expect((reported as Error).message).toContain(
      "OAuth account references a missing user."
    );
  });

  it("writes State not found to the console and leaves the report to the auth route", async () => {
    const ctx = await auth.$context;

    ctx.logger.error("State not found", "access_denied");

    expect(console.error).toHaveBeenCalledWith(
      "[better-auth] State not found",
      "access_denied"
    );
    expect(captureException).not.toHaveBeenCalled();
  });

  it("leaves a state parse failure to the auth route only when no state was sent", async () => {
    const ctx = await auth.$context;
    const missing = Object.assign(new Error("State not found"), {
      code: "state_not_found",
    });
    const mismatch = Object.assign(new Error("State mismatch"), {
      code: "state_mismatch",
    });
    const dbFailure = new Error('relation "verification" does not exist');

    ctx.logger.error("Failed to parse state", missing);
    expect(console.error).toHaveBeenCalledWith(
      "[better-auth] Failed to parse state",
      missing
    );
    expect(captureException).not.toHaveBeenCalled();

    ctx.logger.error("Failed to parse state", mismatch);
    ctx.logger.error("Failed to parse state", dbFailure);
    // Same code under another message: SAML relay state answers without a redirect.
    ctx.logger.error("Failed to parse relay state", missing);
    expect(captureException.mock.calls.map(([error]) => error)).toEqual([
      mismatch,
      dbFailure,
      missing,
    ]);
  });

  it("does not report warnings", async () => {
    const ctx = await auth.$context;

    ctx.logger.warn("rate limit nearly reached");

    expect(captureException).not.toHaveBeenCalled();
  });

  it("reportAuthSideEffectFailure reports the error with tags.operation", () => {
    const failure = new Error("e");

    reportAuthSideEffectFailure("x", failure);

    expect(captureException).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({
        tags: expect.objectContaining({ operation: "x" }),
      })
    );
  });

  it("onAPIError.onError reports a 500 APIError, forwarding the same object", () => {
    const onError = auth.options.onAPIError?.onError;
    expect(onError).toBeTypeOf("function");
    const failure = new Error("column issuer does not exist");

    onError?.(failure, {} as never);

    expect(captureException).toHaveBeenCalledWith(
      failure,
      expect.objectContaining({
        tags: expect.objectContaining({ feature: "better-auth" }),
      })
    );
  });

  it("onAPIError.onError does not report a 4xx APIError", () => {
    const onError = auth.options.onAPIError?.onError;
    const badRequest = new APIError("BAD_REQUEST");

    onError?.(badRequest, {} as never);

    expect(captureException).not.toHaveBeenCalled();
  });
});
