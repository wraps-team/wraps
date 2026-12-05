/**
 * OrganizationSettingsApiKeys Tests
 *
 * Regression coverage for Sentry WEB-H: "TypeError: Load failed" surfaced as an
 * unhandled promise rejection (onunhandledrejection) on /settings/api-keys.
 * The page-load data fetch (listApiKeys) was awaited inside a fire-and-forget
 * effect with no error handling, so a Safari network failure escaped as an
 * unhandled rejection instead of being surfaced to the user.
 *
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/actions/api-keys", () => ({
  listApiKeys: vi.fn(),
  createApiKey: vi.fn(),
  deleteApiKey: vi.fn(),
  updateApiKey: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ orgSlug: "test-org" }),
}));

vi.mock(
  "@/app/(dashboard)/[orgSlug]/emails/analytics/hooks/use-analytics",
  () => ({
    useVolumeData: () => ({ data: [] }),
  })
);

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("@/lib/auth-client", async () => {
  const { stepUpAuthClient } = await import(
    "@/__tests__/helpers/step-up-auth-client"
  );
  return { authClient: stepUpAuthClient() };
});

import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import {
  cancelVerify,
  renderWithStepUp,
  verifyWithPassword,
} from "@/__tests__/helpers/step-up";
import { createApiKey, listApiKeys } from "@/actions/api-keys";
import { OrganizationSettingsApiKeys } from "../organization-settings-api-keys";

const organization = { id: "org_123", name: "Test Org" };

describe("OrganizationSettingsApiKeys", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("surfaces an error toast when the initial load fails instead of leaving the rejection unhandled", async () => {
    // Safari reports a failed fetch as "TypeError: Load failed".
    vi.mocked(listApiKeys).mockRejectedValue(new TypeError("Load failed"));

    renderWithStepUp(
      <OrganizationSettingsApiKeys
        organization={organization}
        userRole="owner"
      />
    );

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalled();
    });
  });

  it("renders the keys panel when the initial load succeeds", async () => {
    vi.mocked(listApiKeys).mockResolvedValue({ success: true, apiKeys: [] });

    renderWithStepUp(
      <OrganizationSettingsApiKeys
        organization={organization}
        userRole="owner"
      />
    );

    expect(await screen.findByText("API Keys")).toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
  });
  describe("creating a key with a stale session", () => {
    const reauth = { success: false, error: "REAUTH_REQUIRED" } as const;

    async function openCreateAndSubmit() {
      vi.mocked(listApiKeys).mockResolvedValue({ success: true, apiKeys: [] });
      renderWithStepUp(
        <OrganizationSettingsApiKeys
          organization={organization}
          userRole="owner"
        />
      );
      const user = userEvent.setup();
      // The panel header and the empty state each have one.
      await user.click(
        (await screen.findAllByRole("button", { name: /Create API Key/ }))[0]
      );
      await user.type(
        await screen.findByPlaceholderText("Production API Key"),
        "ci"
      );
      const dialog = screen.getByRole("dialog", { name: "Create API Key" });
      await user.click(
        within(dialog).getByRole("button", { name: "Create API Key" })
      );
    }

    it("opens the verify dialog instead of a toast, then creates the key after the password works", async () => {
      vi.mocked(createApiKey)
        .mockResolvedValueOnce(reauth)
        .mockResolvedValueOnce({
          success: true,
          secretKey: "wraps_live_secret",
          apiKey: {} as never,
        } as never);
      await openCreateAndSubmit();
      await verifyWithPassword();
      expect(await screen.findByText("API Key Created")).toBeInTheDocument();
      expect(createApiKey).toHaveBeenCalledTimes(2);
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("shows nothing when the user closes the verify dialog, and keeps the form", async () => {
      vi.mocked(createApiKey).mockResolvedValue(reauth);
      await openCreateAndSubmit();
      await cancelVerify();
      expect(createApiKey).toHaveBeenCalledTimes(1);
      expect(toast.error).not.toHaveBeenCalled();
      expect(screen.getByPlaceholderText("Production API Key")).toHaveValue(
        "ci"
      );
    });
  });
});
