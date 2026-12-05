/**
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/actions/sso", () => ({
  deleteSsoProvider: vi.fn(),
  generateScimToken: vi.fn(),
  requestDomainVerification: vi.fn(),
  saveSsoProvider: vi.fn(),
  verifyDomain: vi.fn(),
  verifyDomainViaSES: vi.fn(),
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
import { generateScimToken, saveSsoProvider } from "@/actions/sso";
import { OrganizationSettingsSso } from "../organization-settings-sso";

const reauth = { success: false, error: "REAUTH_REQUIRED" } as const;
const organization = { id: "org_1", name: "Acme", slug: "acme" };

function renderSso(existing: boolean) {
  return renderWithStepUp(
    <OrganizationSettingsSso
      existingProvider={
        existing
          ? {
              id: "p1",
              providerId: "acme-sso",
              domain: "acme.com",
              issuer: "https://idp.acme.com",
              domainVerified: true,
            }
          : null
      }
      existingScimProvider={null}
      initialVerificationExpiresAt={null}
      initialVerificationToken={null}
      organization={organization}
      userRole="owner"
    />
  );
}

async function fillAndSave() {
  renderSso(false);
  const user = userEvent.setup();
  await user.type(
    await screen.findByPlaceholderText("company.com"),
    "acme.com"
  );
  await user.type(
    screen.getByPlaceholderText("https://your-org.okta.com/oauth2/default"),
    "https://idp.acme.com"
  );
  await user.type(screen.getByPlaceholderText("0oa..."), "client-id");
  await user.type(screen.getByPlaceholderText("••••••••"), "client-secret");
  await user.click(screen.getByRole("button", { name: "Save and continue" }));
}

describe("SSO settings with a stale session", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  describe("saving the provider", () => {
    it("verifies, then saves", async () => {
      vi.mocked(saveSsoProvider)
        .mockResolvedValueOnce(reauth)
        .mockResolvedValueOnce({ success: true });
      await fillAndSave();
      await verifyWithPassword();
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith("SSO provider saved")
      );
      expect(saveSsoProvider).toHaveBeenCalledTimes(2);
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("says nothing when the user closes the verify dialog", async () => {
      vi.mocked(saveSsoProvider).mockResolvedValue(reauth);
      await fillAndSave();
      await cancelVerify();
      expect(saveSsoProvider).toHaveBeenCalledTimes(1);
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("still toasts an ordinary failure", async () => {
      vi.mocked(saveSsoProvider).mockResolvedValue({
        success: false,
        error: "Domain already in use",
      });
      await fillAndSave();
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith("Domain already in use")
      );
    });
  });

  describe("generating the SCIM token", () => {
    async function generate() {
      renderSso(true);
      await userEvent
        .setup()
        .click(
          await screen.findByRole("button", { name: "Generate SCIM Token" })
        );
    }

    it("verifies, then shows the token", async () => {
      vi.mocked(generateScimToken)
        .mockResolvedValueOnce(reauth)
        .mockResolvedValueOnce({ success: true, token: "scim_abc" } as never);
      await generate();
      await verifyWithPassword();
      expect(await screen.findByText("scim_abc")).toBeInTheDocument();
      expect(generateScimToken).toHaveBeenCalledTimes(2);
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("says nothing when the user closes the verify dialog", async () => {
      vi.mocked(generateScimToken).mockResolvedValue(reauth);
      await generate();
      await cancelVerify();
      expect(generateScimToken).toHaveBeenCalledTimes(1);
      expect(toast.error).not.toHaveBeenCalled();
    });
  });
});
