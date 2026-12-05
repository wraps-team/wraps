/**
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const client = vi.hoisted(() => ({
  useSession: vi.fn(),
  listAccounts: vi.fn(),
  linkSocial: vi.fn(),
  unlinkAccount: vi.fn(),
  deleteUser: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock("@/actions/account", () => ({ updateAccountAction: vi.fn() }));
vi.mock("@/lib/auth-client", async () => {
  const { stepUpAuthClient } = await import(
    "@/__tests__/helpers/step-up-auth-client"
  );
  return { authClient: { ...stepUpAuthClient(), ...client } };
});
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { toast } from "sonner";
import {
  cancelVerify,
  clientReauth,
  renderWithStepUp,
  verifyWithPassword,
} from "@/__tests__/helpers/step-up";
import { updateAccountAction } from "@/actions/account";
import { DeleteAccount } from "../delete-account";
import { LinkedAccounts } from "../linked-accounts";
import { PersonalInformation } from "../personal-information";

const reauth = { success: false, error: "REAUTH_REQUIRED" } as const;

describe("account settings with a stale session", () => {
  beforeEach(() => {
    client.useSession.mockReturnValue({
      data: {
        user: { id: "u1", name: "Ada Lovelace", email: "ada@example.com" },
      },
      refetch: vi.fn(),
    });
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  describe("changing the email", () => {
    async function changeEmail() {
      renderWithStepUp(<PersonalInformation />);
      const user = userEvent.setup();
      const email = await screen.findByPlaceholderText("Enter your email");
      await waitFor(() => expect(email).toHaveValue("ada@example.com"));
      await user.clear(email);
      await user.type(email, "ada@new.example");
      await user.click(screen.getByRole("button", { name: "Save Changes" }));
    }

    it("verifies, then saves with the same form data", async () => {
      vi.mocked(updateAccountAction)
        .mockResolvedValueOnce(reauth as never)
        .mockResolvedValueOnce({
          success: true,
          message: "Profile updated. Check your inbox.",
        });
      await changeEmail();
      await verifyWithPassword();
      expect(
        await screen.findByText("Profile updated. Check your inbox.")
      ).toBeInTheDocument();
      const [first, second] = vi.mocked(updateAccountAction).mock.calls;
      expect(second[1]).toBe(first[1]);
      expect((first[1] as FormData).get("email")).toBe("ada@new.example");
      expect(screen.queryByText("REAUTH_REQUIRED")).not.toBeInTheDocument();
    });

    it("leaves the form alone and shows no error when the user closes the verify dialog", async () => {
      vi.mocked(updateAccountAction).mockResolvedValue(reauth as never);
      await changeEmail();
      await cancelVerify();
      expect(updateAccountAction).toHaveBeenCalledTimes(1);
      expect(screen.queryByText("REAUTH_REQUIRED")).not.toBeInTheDocument();
      expect(screen.getByPlaceholderText("Enter your email")).toHaveValue(
        "ada@new.example"
      );
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: "Save Changes" })
        ).toBeEnabled()
      );
    });
  });

  describe("linked accounts", () => {
    beforeEach(() => {
      client.listAccounts.mockResolvedValue({
        data: [
          { id: "a1", providerId: "credential" },
          { id: "a2", providerId: "google" },
        ],
      });
    });

    it("verifies before linking GitHub, then starts the link", async () => {
      client.linkSocial
        .mockResolvedValueOnce(clientReauth)
        .mockResolvedValueOnce({ data: { url: "x" }, error: null });
      renderWithStepUp(<LinkedAccounts />);
      const user = userEvent.setup();
      // Google is connected, so the only "Connect" button is GitHub's.
      await user.click(await screen.findByRole("button", { name: "Connect" }));
      await verifyWithPassword();
      await waitFor(() => expect(client.linkSocial).toHaveBeenCalledTimes(2));
      expect(client.linkSocial).toHaveBeenLastCalledWith({
        provider: "github",
        callbackURL: "/settings/account",
      });
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("re-enables the button, with no toast, when the user closes the verify dialog", async () => {
      client.linkSocial.mockResolvedValue(clientReauth);
      renderWithStepUp(<LinkedAccounts />);
      await userEvent
        .setup()
        .click(await screen.findByRole("button", { name: "Connect" }));
      await cancelVerify();
      expect(toast.error).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "Connect" })).toBeEnabled()
      );
    });

    it("verifies before unlinking Google, then unlinks", async () => {
      client.unlinkAccount
        .mockResolvedValueOnce(clientReauth)
        .mockResolvedValueOnce({ data: { status: true }, error: null });
      renderWithStepUp(<LinkedAccounts />);
      const user = userEvent.setup();
      await user.click(
        await screen.findByRole("button", { name: /Disconnect|Unlink/ })
      );
      await verifyWithPassword();
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith(
          "Google account unlinked successfully"
        )
      );
      expect(client.unlinkAccount).toHaveBeenCalledTimes(2);
      expect(toast.error).not.toHaveBeenCalled();
    });
  });

  describe("deleting the account", () => {
    async function deleteIt() {
      renderWithStepUp(<DeleteAccount />);
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "Delete Account" }));
      const confirm = await screen.findByRole("alertdialog");
      await user.click(
        Array.from(confirm.querySelectorAll("button")).find(
          (b) => b.textContent === "Delete Account"
        ) as HTMLElement
      );
    }

    it("verifies, then deletes", async () => {
      client.deleteUser
        .mockResolvedValueOnce(clientReauth)
        .mockResolvedValueOnce({ data: { success: true }, error: null });
      await deleteIt();
      await verifyWithPassword();
      await waitFor(() => expect(client.deleteUser).toHaveBeenCalledTimes(2));
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("deletes nothing and shows no error when the user closes the verify dialog", async () => {
      client.deleteUser.mockResolvedValue(clientReauth);
      await deleteIt();
      await cancelVerify();
      expect(client.deleteUser).toHaveBeenCalledTimes(1);
      expect(toast.error).not.toHaveBeenCalled();
    });
  });
});
