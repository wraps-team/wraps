/**
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const startAuthentication = vi.hoisted(() => vi.fn());
vi.mock("@simplewebauthn/browser", () => ({ startAuthentication }));

const client = vi.hoisted(() => ({
  stepUp: {
    methods: vi.fn(),
    password: vi.fn(),
    passkey: vi.fn(),
    redirectStart: vi.fn(),
  },
  $fetch: vi.fn(),
  signIn: { social: vi.fn(), sso: vi.fn() },
  signOut: vi.fn(),
}));
vi.mock("@/lib/auth-client", () => ({ authClient: client }));

import { PASSWORD_ONLY } from "@/__tests__/helpers/step-up-auth-client";
import { VerifyIdentityDialog } from "../auth/verify-identity-dialog";

const ok = { data: { verified: true }, error: null };
const fail = (code: string, status = 400) => ({
  data: null,
  error: { code, status, message: "server text" },
});

function renderDialog() {
  const onVerified = vi.fn();
  const onCancel = vi.fn();
  render(
    <VerifyIdentityDialog onCancel={onCancel} onVerified={onVerified} open />
  );
  return { onVerified, onCancel, user: userEvent.setup() };
}

function withMethods(methods: Partial<typeof PASSWORD_ONLY>) {
  client.stepUp.methods.mockResolvedValue({
    data: { ...PASSWORD_ONLY, ...methods },
    error: null,
  });
}

describe("VerifyIdentityDialog", () => {
  beforeEach(() => {
    withMethods({});
    vi.stubGlobal("PublicKeyCredential", class {});
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("explains itself", async () => {
    renderDialog();
    expect(
      await screen.findByRole("dialog", { name: "Verify it's you" })
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "This action needs a recent sign-in. Confirm it's you to continue."
      )
    ).toBeInTheDocument();
  });

  it("lists passkey first, then password, then the linked providers", async () => {
    withMethods({
      passkey: true,
      social: ["google", "github"],
      ssoProviderId: "acme",
    });
    renderDialog();
    await screen.findByRole("button", { name: "Use passkey" });
    const order = Array.from(document.querySelectorAll("button, input")).map(
      (el) => el.textContent || el.getAttribute("id")
    );
    const at = (label: string) => order.indexOf(label);
    expect(at("Use passkey")).toBeGreaterThan(-1);
    expect(at("Use passkey")).toBeLessThan(at("step-up-password"));
    expect(at("step-up-password")).toBeLessThan(at("Continue with Google"));
    expect(at("Continue with Google")).toBeLessThan(at("Continue with GitHub"));
    expect(at("Continue with GitHub")).toBeLessThan(at("Continue with SSO"));
  });

  it("offers no passkey button when the browser has no WebAuthn", async () => {
    vi.unstubAllGlobals();
    withMethods({ passkey: true });
    renderDialog();
    await screen.findByLabelText("Password");
    expect(
      screen.queryByRole("button", { name: "Use passkey" })
    ).not.toBeInTheDocument();
  });

  it("offers only what the account has", async () => {
    withMethods({ password: false, social: ["github"] });
    renderDialog();
    await screen.findByRole("button", { name: "Continue with GitHub" });
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Continue with Google" })
    ).not.toBeInTheDocument();
  });

  it("verifies with the password alone when 2FA is off", async () => {
    client.stepUp.password.mockResolvedValue(ok);
    const { user, onVerified } = renderDialog();
    await user.type(await screen.findByLabelText("Password"), "s3cret-pass");
    expect(screen.queryByLabelText("Authenticator code")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() => expect(onVerified).toHaveBeenCalledTimes(1));
    expect(client.stepUp.password).toHaveBeenCalledWith({
      password: "s3cret-pass",
    });
  });

  it("sends the 6-digit code with the password when 2FA is on", async () => {
    withMethods({ twoFactor: true });
    client.stepUp.password.mockResolvedValue(ok);
    const { user, onVerified } = renderDialog();
    await user.type(await screen.findByLabelText("Password"), "s3cret-pass");
    await user.type(screen.getByLabelText("Authenticator code"), "12a3456789");
    await user.click(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() => expect(onVerified).toHaveBeenCalledTimes(1));
    expect(client.stepUp.password).toHaveBeenCalledWith({
      password: "s3cret-pass",
      code: "123456",
    });
  });

  it("sends a backup code instead when the user switches", async () => {
    withMethods({ twoFactor: true });
    client.stepUp.password.mockResolvedValue(ok);
    const { user } = renderDialog();
    await user.type(await screen.findByLabelText("Password"), "s3cret-pass");
    await user.click(screen.getByRole("button", { name: "Use a backup code" }));
    await user.type(screen.getByLabelText("Backup code"), "abcd-efgh");
    await user.click(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() =>
      expect(client.stepUp.password).toHaveBeenCalledWith({
        password: "s3cret-pass",
        backupCode: "abcd-efgh",
      })
    );
  });

  it("enables Verify only for a complete code: 6 digits, or a non-empty backup code", async () => {
    withMethods({ twoFactor: true });
    const { user } = renderDialog();
    const verify = () => screen.getByRole("button", { name: "Verify" });
    await user.type(await screen.findByLabelText("Password"), "s3cret-pass");
    expect(verify()).toBeDisabled();
    await user.type(screen.getByLabelText("Authenticator code"), "12345");
    expect(verify()).toBeDisabled();
    await user.type(screen.getByLabelText("Authenticator code"), "6");
    expect(verify()).toBeEnabled();
    await user.click(screen.getByRole("button", { name: "Use a backup code" }));
    expect(verify()).toBeDisabled();
    await user.type(screen.getByLabelText("Backup code"), "   ");
    expect(verify()).toBeDisabled();
    await user.type(screen.getByLabelText("Backup code"), "abcd-efgh");
    expect(verify()).toBeEnabled();
  });

  it("does not cancel on Escape while a check is in flight, and does once it settles", async () => {
    let finish: (value: typeof ok) => void = () => {};
    client.stepUp.password.mockReturnValue(
      new Promise<typeof ok>((resolve) => {
        finish = resolve;
      })
    );
    const { user, onCancel, onVerified } = renderDialog();
    await user.type(await screen.findByLabelText("Password"), "s3cret-pass");
    await user.click(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() => expect(client.stepUp.password).toHaveBeenCalled());
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(onCancel).not.toHaveBeenCalled();
    finish(ok);
    await waitFor(() => expect(onVerified).toHaveBeenCalledTimes(1));
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("cancels on Escape when nothing is in flight", async () => {
    const { user, onCancel } = renderDialog();
    await screen.findByLabelText("Password");
    await user.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("does not claim nothing is set up when the account has a passkey this browser can't use", async () => {
    vi.unstubAllGlobals();
    withMethods({ passkey: true, password: false });
    renderDialog();
    expect(
      await screen.findByText(
        "This browser can't use your passkey. Sign out and sign in again to continue."
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/No way to verify/)).not.toBeInTheDocument();
  });

  it("says so inline when the password is wrong, and lets the user retry", async () => {
    client.stepUp.password.mockResolvedValueOnce(fail("STEP_UP_FAILED"));
    const { user, onVerified } = renderDialog();
    await user.type(await screen.findByLabelText("Password"), "wrong");
    await user.click(screen.getByRole("button", { name: "Verify" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "That didn't match. Try again."
    );
    expect(onVerified).not.toHaveBeenCalled();

    client.stepUp.password.mockResolvedValueOnce(ok);
    await user.click(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() => expect(onVerified).toHaveBeenCalledTimes(1));
  });

  it("locks out with a sign-out button after too many attempts", async () => {
    client.stepUp.password.mockResolvedValue(fail("STEP_UP_LOCKED", 429));
    const { user, onVerified } = renderDialog();
    await user.type(await screen.findByLabelText("Password"), "nope");
    await user.click(screen.getByRole("button", { name: "Verify" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Too many attempts. Sign out and sign in again to continue."
    );
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(onVerified).not.toHaveBeenCalled();

    client.signOut.mockResolvedValue({});
    await user.click(screen.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(client.signOut).toHaveBeenCalled());
  });

  it("tells the user to wait when only the per-minute rate limit tripped", async () => {
    client.stepUp.password.mockResolvedValue({
      data: null,
      error: { status: 429, message: "Too many requests" },
    });
    const { user } = renderDialog();
    await user.type(await screen.findByLabelText("Password"), "nope");
    await user.click(screen.getByRole("button", { name: "Verify" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Too many attempts. Wait a minute and try again."
    );
    // Not the lockout: the password field stays.
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
  });

  it("verifies with a passkey: options, browser prompt, then the step-up endpoint", async () => {
    withMethods({ passkey: true });
    client.$fetch.mockResolvedValue({
      data: { challenge: "abc" },
      error: null,
    });
    startAuthentication.mockResolvedValue({
      id: "cred-1",
      rawId: "cred-1",
      response: {},
      type: "public-key",
      clientExtensionResults: { appid: true },
    });
    client.stepUp.passkey.mockResolvedValue(ok);
    const { user, onVerified } = renderDialog();
    await user.click(
      await screen.findByRole("button", { name: "Use passkey" })
    );
    await waitFor(() => expect(onVerified).toHaveBeenCalledTimes(1));
    expect(client.$fetch).toHaveBeenCalledWith(
      "/passkey/generate-authenticate-options",
      expect.objectContaining({ method: "GET" })
    );
    expect(startAuthentication).toHaveBeenCalledWith({
      optionsJSON: { challenge: "abc" },
    });
    // Same body better-auth's own passkey client sends: no extension results.
    expect(client.stepUp.passkey).toHaveBeenCalledWith({
      id: "cred-1",
      rawId: "cred-1",
      response: {},
      type: "public-key",
    });
  });

  it("falls back to the other methods when the passkey is refused", async () => {
    withMethods({ passkey: true });
    client.$fetch.mockResolvedValue({
      data: { challenge: "abc" },
      error: null,
    });
    startAuthentication.mockResolvedValue({ id: "cred-1" });
    client.stepUp.passkey.mockResolvedValue(fail("STEP_UP_FAILED"));
    const { user, onVerified } = renderDialog();
    await user.click(
      await screen.findByRole("button", { name: "Use passkey" })
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "That didn't match. Try again."
    );
    expect(onVerified).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use passkey" })).toBeEnabled();
  });

  it("stays open and says so when the user dismisses or can't complete the passkey prompt", async () => {
    withMethods({ passkey: true });
    client.$fetch.mockResolvedValue({
      data: { challenge: "abc" },
      error: null,
    });
    startAuthentication.mockRejectedValue(new Error("NotAllowedError"));
    const { user, onVerified, onCancel } = renderDialog();
    await user.click(
      await screen.findByRole("button", { name: "Use passkey" })
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Passkey verification didn't finish. Try again or use another method."
    );
    expect(client.stepUp.passkey).not.toHaveBeenCalled();
    expect(onVerified).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("starts the redirect round trip for a linked provider, returning to this page", async () => {
    withMethods({ password: false, social: ["google"] });
    window.history.pushState({}, "", "/settings/security?tab=keys");
    client.stepUp.redirectStart.mockResolvedValue({
      data: { callbackURL: "/api/auth/step-up/complete" },
      error: null,
    });
    client.signIn.social.mockResolvedValue({ data: {}, error: null });
    const { user, onVerified } = renderDialog();
    await user.click(
      await screen.findByRole("button", { name: "Continue with Google" })
    );
    await waitFor(() => expect(client.signIn.social).toHaveBeenCalled());
    expect(client.stepUp.redirectStart).toHaveBeenCalledWith({
      provider: "google",
      returnTo: "/settings/security?tab=keys",
    });
    expect(client.signIn.social).toHaveBeenCalledWith({
      provider: "google",
      callbackURL: "/api/auth/step-up/complete",
    });
    // The browser is leaving: the dialog neither succeeds nor re-enables.
    expect(onVerified).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: "Continue with Google" })
    ).toBeDisabled();
  });

  describe("when the redirect does not take the page away", () => {
    const startGoogle = async () => {
      withMethods({ password: false, social: ["google"] });
      client.stepUp.redirectStart.mockResolvedValue({
        data: { callbackURL: "/api/auth/step-up/complete" },
        error: null,
      });
      const view = renderDialog();
      await view.user.click(
        await screen.findByRole("button", { name: "Continue with Google" })
      );
      return view;
    };
    const pageshow = (persisted: boolean) =>
      act(() => {
        window.dispatchEvent(
          Object.assign(new Event("pageshow"), { persisted })
        );
      });

    it("lets go of the busy state when the page comes back from the bfcache", async () => {
      client.signIn.social.mockResolvedValue({ data: {}, error: null });
      await startGoogle();
      const cancel = () => screen.getByRole("button", { name: "Cancel" });
      await waitFor(() => expect(cancel()).toBeDisabled());
      pageshow(false);
      expect(cancel()).toBeDisabled();
      pageshow(true);
      await waitFor(() => expect(cancel()).toBeEnabled());
      expect(
        screen.getByRole("button", { name: "Continue with Google" })
      ).toBeEnabled();
    });

    it("stops and says so when the sign-in call throws", async () => {
      client.signIn.social.mockRejectedValue(new Error("offline"));
      await startGoogle();
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Something went wrong. Try again."
      );
      expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    });

    it("stops and says so when better-auth reports no redirect", async () => {
      client.signIn.social.mockResolvedValue({
        data: { url: "x", redirect: false },
        error: null,
      });
      await startGoogle();
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Something went wrong. Try again."
      );
      expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    });
  });

  it("uses the SSO provider id for the SSO button", async () => {
    withMethods({ password: false, ssoProviderId: "acme-sso" });
    client.stepUp.redirectStart.mockResolvedValue({
      data: { callbackURL: "/api/auth/step-up/complete" },
      error: null,
    });
    client.signIn.sso.mockResolvedValue({ data: {}, error: null });
    const { user } = renderDialog();
    await user.click(
      await screen.findByRole("button", { name: "Continue with SSO" })
    );
    await waitFor(() => expect(client.signIn.sso).toHaveBeenCalled());
    expect(client.stepUp.redirectStart).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "sso" })
    );
    expect(client.signIn.sso).toHaveBeenCalledWith({
      providerId: "acme-sso",
      callbackURL: "/api/auth/step-up/complete",
    });
  });

  it("reports a cancel when the user closes it", async () => {
    const { user, onCancel } = renderDialog();
    await screen.findByLabelText("Password");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("offers a retry when the methods can't be loaded", async () => {
    client.stepUp.methods.mockResolvedValueOnce({
      data: null,
      error: { status: 500 },
    });
    const { user } = renderDialog();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "We couldn't load your sign-in options."
    );
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByLabelText("Password")).toBeInTheDocument();
  });
});
