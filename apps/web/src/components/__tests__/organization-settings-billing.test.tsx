/**
 * Org billing settings: billing requests run on the org's customer, and a
 * refused request shows the server's reason beside the button that sent it.
 *
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { billingPortal, cancel, upgrade, getUpgradeTarget } = vi.hoisted(() => ({
  billingPortal: vi.fn(),
  cancel: vi.fn(),
  upgrade: vi.fn(),
  getUpgradeTarget: vi.fn(),
}));

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    subscription: { billingPortal, cancel, upgrade, restore: vi.fn() },
  },
}));

vi.mock("@/actions/subscriptions", () => ({
  getOrganizationSubscription: vi.fn(async () => ({
    success: true,
    subscription: {
      id: "sub-row",
      plan: "starter",
      status: "active",
      annual: false,
      periodStart: null,
      periodEnd: null,
      cancelAtPeriodEnd: false,
      trialStart: null,
      trialEnd: null,
    },
  })),
  getUpgradeTarget,
}));

vi.mock("@/components/event-usage-card", () => ({
  EventUsageCard: () => null,
}));

import { OrganizationSettingsBilling } from "../organization-settings-billing";

const REFUSAL = "The paying member must manage billing for this organization";
const refused = {
  data: null,
  error: { status: 403, code: "PAYER_MUST_MANAGE_BILLING", message: REFUSAL },
};

function renderBilling() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <OrganizationSettingsBilling
        organization={{ id: "org-1", name: "Acme", slug: "acme" }}
        userRole="admin"
      />
    </QueryClientProvider>
  );
}

describe("organization billing settings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getUpgradeTarget.mockResolvedValue({
      success: true,
      subscriptionId: "sub_existing",
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("shows a refused billing portal's reason beside Manage Billing", async () => {
    billingPortal.mockResolvedValue(refused);
    renderBilling();

    fireEvent.click(await screen.findByText("Manage Billing"));

    expect(await screen.findByRole("alert")).toHaveTextContent(REFUSAL);
    expect(billingPortal).toHaveBeenCalledWith(
      expect.objectContaining({
        referenceId: "org-1",
        customerType: "organization",
      })
    );
  });

  it("shows a refused cancel's reason beside Cancel Subscription and closes the dialog", async () => {
    cancel.mockResolvedValue(refused);
    renderBilling();

    fireEvent.click(await screen.findByText("Cancel Subscription"));
    fireEvent.click(await screen.findByText("Yes, Cancel"));

    expect(await screen.findByRole("alert")).toHaveTextContent(REFUSAL);
    await waitFor(() => {
      expect(screen.queryByText("Yes, Cancel")).not.toBeInTheDocument();
    });
    expect(screen.queryByText("Subscription cancelled successfully")).toBe(
      null
    );
  });

  it("changes the plan on the org's existing subscription", async () => {
    upgrade.mockResolvedValue({ data: { url: "/x" }, error: null });
    renderBilling();

    const [firstUpgrade] = await screen.findAllByText(/^Upgrade to /);
    if (!firstUpgrade) {
      throw new Error("no upgrade button");
    }
    fireEvent.click(firstUpgrade);

    await waitFor(() => {
      expect(upgrade).toHaveBeenCalledTimes(1);
    });
    const [request] = upgrade.mock.calls[0] ?? [];
    expect(request).toMatchObject({
      referenceId: "org-1",
      subscriptionId: "sub_existing",
    });
    expect(request).not.toHaveProperty("customerType");
  });
});
