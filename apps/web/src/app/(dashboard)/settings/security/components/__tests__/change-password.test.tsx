/**
 * After a successful password change the dialog closes and tells the user
 * what the change did: their other sessions, the CLI included, are signed out.
 *
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

const { changePasswordAction } = vi.hoisted(() => ({
  changePasswordAction: vi.fn(async (_prev: unknown, _data: FormData) => ({
    success: true,
    message:
      "Password changed. Your other sessions, including the CLI, were signed out.",
  })),
}));

vi.mock("@/actions/account", () => ({ changePasswordAction }));
vi.mock("@/lib/auth-client", () => ({
  authClient: {
    useSession: () => ({
      data: { user: { email: "u@example.com", emailVerified: true } },
    }),
    sendVerificationEmail: vi.fn(),
  },
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { toast } from "sonner";
import { ChangePassword } from "../change-password";

describe("ChangePassword", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("tells the user their other sessions were signed out", async () => {
    render(<ChangePassword />);
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Change Password" }));
    await user.type(
      await screen.findByPlaceholderText("Enter current password"),
      "the-current-passphrase"
    );
    await user.type(
      screen.getByPlaceholderText("Enter new password"),
      "a-brand-new-passphrase"
    );
    await user.type(
      screen.getByPlaceholderText("Confirm new password"),
      "a-brand-new-passphrase"
    );
    const dialog = screen.getByRole("dialog", { name: "Change Password" });
    const submit = Array.from(dialog.querySelectorAll("button")).find(
      (b) => b.getAttribute("type") === "submit"
    );
    if (!submit) {
      throw new Error("no submit button in the dialog");
    }
    await user.click(submit);

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Password changed. Your other sessions, including the CLI, were signed out."
      )
    );
    expect(changePasswordAction).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Change Password" })
      ).not.toBeInTheDocument()
    );
  });
});
