/**
 * The import dialog's warning about the default "Skip duplicates".
 *
 * With the column mapped, the preview shows "Email Status: unsubscribed" and
 * the import reports success, but a contact that already exists keeps its
 * status under "Skip duplicates" (the default). Without the sentence under the
 * choice, the next broadcast goes to everybody in the file who already existed.
 *
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("posthog-js", () => ({ default: { capture: vi.fn() } }));
vi.mock("@/actions/import-contacts", () => ({ importContacts: vi.fn() }));

import { ImportContactsDialog } from "../import-contacts-dialog";

const SENTENCE =
  'Contacts you already have keep their status, even if this file says they unsubscribed. Choose "Update existing contacts" to stop emailing them.';

async function reachPreview(csv: string) {
  render(
    <ImportContactsDialog
      onImportComplete={vi.fn()}
      onOpenChange={vi.fn()}
      open
      organizationId="org-1"
      topics={[]}
    />
  );
  await userEvent.upload(
    screen.getByLabelText(/choose a csv file/i),
    new File([csv], "contacts.csv", { type: "text/csv" })
  );
  await userEvent.click(
    await screen.findByRole("button", { name: /continue/i })
  );
  await screen.findByLabelText("Skip duplicates");
}

afterEach(cleanup);

describe("import dialog, email status and duplicate handling", () => {
  it("warns under Skip duplicates when a column is mapped to Email Status", async () => {
    await reachPreview("email,Email Status\nada@example.com,unsubscribed\n");

    expect(screen.getByText(SENTENCE)).toBeInTheDocument();
  });

  it("drops the warning once Update existing contacts is chosen", async () => {
    await reachPreview("email,Email Status\nada@example.com,unsubscribed\n");

    await userEvent.click(screen.getByLabelText("Update existing contacts"));

    expect(screen.queryByText(SENTENCE)).not.toBeInTheDocument();
  });

  it("says nothing without the column", async () => {
    await reachPreview("email,Company\nada@example.com,Acme\n");

    expect(screen.queryByText(SENTENCE)).not.toBeInTheDocument();
  });
});
