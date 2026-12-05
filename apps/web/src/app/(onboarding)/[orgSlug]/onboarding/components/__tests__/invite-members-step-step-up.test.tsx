/**
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/actions/members", () => ({ inviteMember: vi.fn() }));
vi.mock("@/lib/auth-client", async () => {
  const { stepUpAuthClient } = await import(
    "@/__tests__/helpers/step-up-auth-client"
  );
  return { authClient: stepUpAuthClient() };
});
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("posthog-js", () => ({ default: { capture: vi.fn() } }));

import { toast } from "sonner";
import {
  cancelVerify,
  renderWithStepUp,
  verifyWithPassword,
} from "@/__tests__/helpers/step-up";
import { inviteMember } from "@/actions/members";
import { InviteMembersStep } from "../invite-members-step";

const reauth = { success: false, error: "REAUTH_REQUIRED" } as const;

async function submitInvite() {
  renderWithStepUp(
    <InviteMembersStep
      onNext={vi.fn()}
      onSkip={vi.fn()}
      organizationId="org_1"
    />
  );
  const user = userEvent.setup();
  await user.type(
    await screen.findByPlaceholderText("colleague@example.com"),
    "new@example.com"
  );
  await user.click(screen.getByRole("button", { name: "Invite" }));
}

describe("InviteMembersStep with a stale session", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("verifies, then sends the invite, without toasting REAUTH_REQUIRED", async () => {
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
  });
});
