/**
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/actions/members", () => ({
  inviteMember: vi.fn(),
  listMembers: vi.fn(),
  cancelInvitation: vi.fn(),
  removeMember: vi.fn(),
  updateMemberRole: vi.fn(),
}));
vi.mock("@/lib/auth-client", async () => {
  const { stepUpAuthClient } = await import(
    "@/__tests__/helpers/step-up-auth-client"
  );
  return { authClient: stepUpAuthClient() };
});
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

import { toast } from "sonner";
import {
  cancelVerify,
  renderWithStepUp,
  verifyWithPassword,
} from "@/__tests__/helpers/step-up";
import { inviteMember } from "@/actions/members";
import { OrganizationSettingsMembers } from "../organization-settings-members";

const reauth = { success: false, error: "REAUTH_REQUIRED" } as const;

async function submitInvite() {
  renderWithStepUp(
    <OrganizationSettingsMembers
      initialInvitations={[]}
      initialMembers={[]}
      organization={{ id: "org_1", name: "Acme" }}
      userRole="owner"
    />
  );
  const user = userEvent.setup();
  await user.click(
    await screen.findByRole("button", { name: /Invite Member/ })
  );
  await user.type(
    await screen.findByPlaceholderText("colleague@company.com"),
    "new@example.com"
  );
  const dialog = screen.getByRole("dialog", { name: "Invite Member" });
  await user.click(
    within(dialog).getByRole("button", { name: "Send Invitation" })
  );
}

describe("OrganizationSettingsMembers invite with a stale session", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("verifies, then sends the invite, without ever toasting REAUTH_REQUIRED", async () => {
    vi.mocked(inviteMember)
      .mockResolvedValueOnce(reauth)
      .mockResolvedValueOnce({ success: true } as never);
    await submitInvite();
    await verifyWithPassword();
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith(
        "Invitation sent to new@example.com"
      )
    );
    expect(inviteMember).toHaveBeenCalledTimes(2);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("says nothing when the user closes the verify dialog", async () => {
    vi.mocked(inviteMember).mockResolvedValue(reauth);
    await submitInvite();
    await cancelVerify();
    expect(inviteMember).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("still toasts an ordinary failure", async () => {
    vi.mocked(inviteMember).mockResolvedValue({
      success: false,
      error: "Already a member",
    });
    await submitInvite();
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Already a member")
    );
  });
});
