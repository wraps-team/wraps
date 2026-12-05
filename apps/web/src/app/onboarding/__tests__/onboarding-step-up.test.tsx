/**
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

const client = vi.hoisted(() => ({
  useSession: vi.fn(() => ({ data: { user: { id: "u1" } }, isPending: false })),
  deleteUser: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/components/forms/create-organization-form", () => ({
  CreateOrganizationForm: () => null,
}));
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
import OnboardingPage from "../page";

async function confirmDelete() {
  renderWithStepUp(<OnboardingPage />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Delete account" }));
  const confirm = await screen.findByRole("alertdialog");
  await user.click(
    Array.from(confirm.querySelectorAll("button")).find(
      (b) => b.textContent === "Delete Account"
    ) as HTMLElement
  );
}

describe("deleting the account during onboarding with a stale session", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("verifies, then deletes", async () => {
    client.deleteUser
      .mockResolvedValueOnce(clientReauth)
      .mockResolvedValueOnce({ data: { success: true }, error: null });
    await confirmDelete();
    await verifyWithPassword();
    await waitFor(() => expect(client.deleteUser).toHaveBeenCalledTimes(2));
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("deletes nothing and shows no error when the user closes the verify dialog", async () => {
    client.deleteUser.mockResolvedValue(clientReauth);
    await confirmDelete();
    await cancelVerify();
    expect(client.deleteUser).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });
});
