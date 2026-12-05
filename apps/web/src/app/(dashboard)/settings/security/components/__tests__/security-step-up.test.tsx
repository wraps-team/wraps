/**
 * Every gated call on the security settings page opens the verify dialog on
 * REAUTH_REQUIRED instead of toasting it, and carries on after the password.
 *
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ twoFactorEnabled: false }));

const client = vi.hoisted(() => ({
  passkey: {
    addPasskey: vi.fn(),
    updatePasskey: vi.fn(),
    deletePasskey: vi.fn(),
  },
  useListPasskeys: vi.fn(),
  twoFactor: {
    enable: vi.fn(),
    getTotpUri: vi.fn(),
    disable: vi.fn(),
    verifyTotp: vi.fn(),
  },
  listSessions: vi.fn(),
  revokeSession: vi.fn(),
}));

vi.mock("@/lib/auth-client", async () => {
  const { stepUpAuthClient } = await import(
    "@/__tests__/helpers/step-up-auth-client"
  );
  return {
    authClient: { ...stepUpAuthClient(), ...client },
    useSession: () => ({
      data: {
        user: { twoFactorEnabled: session.twoFactorEnabled },
        session: { id: "s_current" },
      },
    }),
  };
});
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("qrcode.react", () => ({ QRCodeSVG: () => null }));

import { toast } from "sonner";
import {
  cancelVerify,
  clientReauth,
  renderWithStepUp,
  verifyWithPassword,
} from "@/__tests__/helpers/step-up";
import { ActiveSessions } from "../active-sessions";
import { PasskeyManagement } from "../passkey-management";
import { TwoFactorAuth } from "../two-factor-auth";

describe("security settings with a stale session", () => {
  beforeEach(() => {
    session.twoFactorEnabled = false;
    client.useListPasskeys.mockReturnValue({ data: [], isPending: false });
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  describe("adding a passkey", () => {
    async function submit() {
      renderWithStepUp(<PasskeyManagement />);
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: /Add Passkey/ }));
      await user.type(
        await screen.findByPlaceholderText("e.g., MacBook Pro, iPhone"),
        "laptop"
      );
      const dialog = screen.getByRole("dialog", { name: "Add Passkey" });
      await user.click(
        within(dialog).getByRole("button", { name: "Add Passkey" })
      );
    }

    it("verifies, then asks the user to click again instead of retrying on its own", async () => {
      client.passkey.addPasskey
        .mockResolvedValueOnce(clientReauth)
        .mockResolvedValueOnce({ data: { id: "p1" }, error: null });
      await submit();
      await verifyWithPassword();
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith(
          "Verified. Select Add Passkey again."
        )
      );
      // Safari can drop the user gesture before the WebAuthn prompt.
      expect(client.passkey.addPasskey).toHaveBeenCalledTimes(1);
      expect(toast.error).not.toHaveBeenCalled();
      // The Add Passkey dialog stays open with the name, and the next click works.
      const dialog = screen.getByRole("dialog", { name: "Add Passkey" });
      expect(
        within(dialog).getByPlaceholderText("e.g., MacBook Pro, iPhone")
      ).toHaveValue("laptop");
      await userEvent
        .setup()
        .click(within(dialog).getByRole("button", { name: "Add Passkey" }));
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith(
          "Passkey added successfully. You can now use it to sign in."
        )
      );
      expect(client.passkey.addPasskey).toHaveBeenCalledTimes(2);
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("says nothing when the user closes the verify dialog", async () => {
      client.passkey.addPasskey.mockResolvedValue(clientReauth);
      await submit();
      await cancelVerify();
      expect(toast.error).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
    });
  });

  describe("two-factor auth", () => {
    async function enable() {
      renderWithStepUp(<TwoFactorAuth />);
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "Enable 2FA" }));
      await user.type(
        await screen.findByPlaceholderText("Enter your password"),
        "account-password"
      );
      await user.click(screen.getByRole("button", { name: "Confirm" }));
    }

    it("verifies, then enables, and keeps the account password for the retry", async () => {
      client.twoFactor.enable
        .mockResolvedValueOnce(clientReauth)
        .mockResolvedValueOnce({
          data: { method: "totp", backupCodes: ["a", "b"] },
          error: null,
        });
      client.twoFactor.getTotpUri.mockResolvedValue({
        data: { totpURI: "otpauth://totp/x?secret=ABC" },
        error: null,
      });
      await enable();
      await verifyWithPassword("login-password");
      expect(await screen.findByText("Verification Code")).toBeInTheDocument();
      expect(client.twoFactor.enable).toHaveBeenCalledTimes(2);
      expect(client.twoFactor.enable).toHaveBeenLastCalledWith({
        password: "account-password",
      });
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("says nothing when the user closes the verify dialog", async () => {
      client.twoFactor.enable.mockResolvedValue(clientReauth);
      await enable();
      await cancelVerify();
      expect(client.twoFactor.enable).toHaveBeenCalledTimes(1);
      expect(client.twoFactor.getTotpUri).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    });

    describe("turning 2FA off", () => {
      async function disable() {
        session.twoFactorEnabled = true;
        renderWithStepUp(<TwoFactorAuth />);
        const user = userEvent.setup();
        await user.click(screen.getByRole("button", { name: "Disable" }));
        await user.type(
          await screen.findByPlaceholderText("Enter your password"),
          "account-password"
        );
        await user.click(screen.getByRole("button", { name: "Confirm" }));
      }

      it("verifies, then disables, and sends the same account password on the retry", async () => {
        client.twoFactor.disable
          .mockResolvedValueOnce(clientReauth)
          .mockResolvedValueOnce({ data: { status: true }, error: null });
        await disable();
        await verifyWithPassword("login-password");
        await waitFor(() =>
          expect(toast.success).toHaveBeenCalledWith(
            "Two-factor authentication disabled"
          )
        );
        expect(client.twoFactor.disable).toHaveBeenCalledTimes(2);
        expect(client.twoFactor.disable).toHaveBeenNthCalledWith(1, {
          password: "account-password",
        });
        expect(client.twoFactor.disable).toHaveBeenNthCalledWith(2, {
          password: "account-password",
        });
        expect(toast.error).not.toHaveBeenCalled();
      });

      it("says nothing when the user closes the verify dialog", async () => {
        client.twoFactor.disable.mockResolvedValue(clientReauth);
        await disable();
        await cancelVerify();
        expect(client.twoFactor.disable).toHaveBeenCalledTimes(1);
        expect(toast.error).not.toHaveBeenCalled();
        expect(toast.success).not.toHaveBeenCalled();
      });
    });

    it("also covers getTotpUri, the second gated call after enable", async () => {
      client.twoFactor.enable.mockResolvedValue({
        data: { method: "totp", backupCodes: [] },
        error: null,
      });
      client.twoFactor.getTotpUri
        .mockResolvedValueOnce(clientReauth)
        .mockResolvedValueOnce({
          data: { totpURI: "otpauth://totp/x?secret=ABC" },
          error: null,
        });
      await enable();
      await verifyWithPassword();
      expect(await screen.findByText("Verification Code")).toBeInTheDocument();
      expect(client.twoFactor.getTotpUri).toHaveBeenCalledTimes(2);
    });
  });

  describe("active sessions", () => {
    const sessionsOk = {
      data: [
        {
          id: "s_other",
          token: "t",
          userAgent: "Mozilla/5.0 (X11; Linux x86_64) Firefox/120.0",
          ipAddress: "203.0.113.9",
        },
      ],
      error: null,
    };

    it("does not open the dialog on load: it offers a Verify button instead", async () => {
      client.listSessions.mockResolvedValue(clientReauth);
      renderWithStepUp(<ActiveSessions />);
      expect(
        await screen.findByText("Verify it's you to see your sessions")
      ).toBeInTheDocument();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(screen.queryByText("No active sessions")).not.toBeInTheDocument();
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("loads the list after the user clicks Verify and enters the password", async () => {
      client.listSessions
        .mockResolvedValueOnce(clientReauth)
        .mockResolvedValueOnce(clientReauth)
        .mockResolvedValueOnce(sessionsOk);
      renderWithStepUp(<ActiveSessions />);
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Verify" }));
      await verifyWithPassword();
      expect(await screen.findByText("IP: 203.0.113.9")).toBeInTheDocument();
      expect(client.listSessions).toHaveBeenCalledTimes(3);
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("keeps the placeholder when the user closes the dialog", async () => {
      client.listSessions.mockResolvedValue(clientReauth);
      renderWithStepUp(<ActiveSessions />);
      const user = userEvent.setup();
      await user.click(await screen.findByRole("button", { name: "Verify" }));
      await cancelVerify();
      expect(
        screen.getByText("Verify it's you to see your sessions")
      ).toBeInTheDocument();
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("loads straight away when the session is fresh", async () => {
      client.listSessions.mockResolvedValue(sessionsOk);
      renderWithStepUp(<ActiveSessions />);
      expect(await screen.findByText("IP: 203.0.113.9")).toBeInTheDocument();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(client.listSessions).toHaveBeenCalledTimes(1);
    });
  });
});
