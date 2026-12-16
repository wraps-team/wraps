/**
 * The broadcasts table row opens its broadcast on Enter or Space. Keys pressed
 * inside the row's own "..." menu must stay with the menu.
 *
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BatchSendWithMeta } from "@/lib/batch";

const { push, replace } = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace, refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/actions/batch", () => ({
  cancelBatchSend: vi.fn(),
  deleteDraftBatchSend: vi.fn(),
  duplicateBatchSend: vi.fn(),
}));

vi.mock("@/actions/export", () => ({
  exportAllBroadcasts: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

// jsdom has no ResizeObserver, which the menu measures its trigger with.
globalThis.ResizeObserver ??= class {
  observe() {
    // no layout in jsdom
  }
  unobserve() {
    // no-op
  }
  disconnect() {
    // no-op
  }
} as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => undefined;

import { BatchTable } from "../batch-table";

function makeDraft(): BatchSendWithMeta {
  return {
    id: "batch-1",
    name: "Spring sale",
    channel: "email",
    status: "draft",
    subject: "Spring sale",
    previewText: null,
    from: null,
    fromName: null,
    replyTo: null,
    templateId: null,
    totalRecipients: 0,
    processedRecipients: 0,
    sent: 0,
    delivered: 0,
    failed: 0,
    opened: 0,
    clicked: 0,
    bounced: 0,
    complained: 0,
    errorMessage: null,
    pausedReason: null,
    lastChunkAt: null,
    scheduledFor: null,
    startedAt: null,
    completedAt: null,
    createdAt: new Date(),
    createdBy: null,
    awsAccount: null,
  };
}

beforeEach(() => {
  push.mockClear();
  replace.mockClear();
});

afterEach(cleanup);

describe("BatchTable row keyboard", () => {
  it("opens the broadcast on Enter on the row itself", async () => {
    const user = userEvent.setup();
    render(
      <BatchTable
        batches={[makeDraft()]}
        organizationId="org-1"
        orgSlug="acme"
        page={1}
        pageSize={20}
        total={1}
        userRole="owner"
      />
    );

    screen.getByRole("link", { name: "Open Spring sale" }).focus();
    await user.keyboard("{Enter}");

    expect(push).toHaveBeenCalledWith("/acme/emails/broadcasts/batch-1/edit");
  });

  it("does not open the broadcast on Enter in the row's menu", async () => {
    const user = userEvent.setup();
    render(
      <BatchTable
        batches={[makeDraft()]}
        organizationId="org-1"
        orgSlug="acme"
        page={1}
        pageSize={20}
        total={1}
        userRole="owner"
      />
    );

    screen.getByRole("button", { name: "Open menu" }).focus();
    await user.keyboard("{Enter}");
    const deleteItem = await screen.findByRole("menuitem", {
      name: /delete draft/i,
    });
    deleteItem.focus();
    await user.keyboard("{Enter}");

    expect(
      await screen.findByRole("alertdialog", { name: /delete/i })
    ).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });
});
