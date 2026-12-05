/**
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const device = vi.hoisted(() => ({
  approve: vi.fn(),
  deny: vi.fn(),
  check: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams("user_code=ABCD-EFGH"),
}));
vi.mock("@/actions/organizations", () => ({
  createOrganizationAction: vi.fn(),
}));
vi.mock("@/lib/auth-client", async () => {
  const { stepUpAuthClient } = await import(
    "@/__tests__/helpers/step-up-auth-client"
  );
  return {
    useSession: () => ({
      data: { user: { id: "u1" } },
      isPending: false,
    }),
    authClient: {
      ...stepUpAuthClient(),
      device: Object.assign(device.check, device),
      organization: {
        list: vi.fn().mockResolvedValue({ data: [{ id: "org_1" }] }),
      },
    },
  };
});

import {
  cancelVerify,
  clientReauth,
  renderWithStepUp,
  verifyWithPassword,
} from "@/__tests__/helpers/step-up";
import DevicePage from "../page";

async function clickApprove() {
  renderWithStepUp(<DevicePage />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Approve" }));
}

describe("device approval with a stale session", () => {
  beforeEach(() => {
    device.check.mockResolvedValue({
      data: { status: "pending" },
      error: null,
    });
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("opens the verify dialog instead of the generic error, then approves after the password works", async () => {
    device.approve
      .mockResolvedValueOnce(clientReauth)
      .mockResolvedValueOnce({ data: { success: true }, error: null });
    await clickApprove();
    await verifyWithPassword();
    expect(
      await screen.findByText(/Your CLI session has been authorized/)
    ).toBeInTheDocument();
    expect(device.approve).toHaveBeenCalledTimes(2);
    expect(device.approve).toHaveBeenCalledWith({ userCode: "ABCDEFGH" });
    expect(screen.queryByText(/Failed to approve/)).not.toBeInTheDocument();
  });

  it("stays on the approve step with no error when the user closes the verify dialog", async () => {
    device.approve.mockResolvedValue(clientReauth);
    await clickApprove();
    await cancelVerify();
    expect(device.approve).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Failed to approve/)).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled()
    );
  });

  it("still shows the generic error for other failures", async () => {
    device.approve.mockResolvedValue({
      data: null,
      error: { error: "access_denied", code: "FORBIDDEN" },
    });
    await clickApprove();
    expect(await screen.findByText(/Failed to approve/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
