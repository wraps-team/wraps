/**
 * @vitest-environment jsdom
 */

import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const nav = vi.hoisted(() => ({ search: "", replace: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: nav.replace }),
  useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock("nuqs", () => ({
  parseAsStringLiteral: () => ({ withDefault: () => ({}) }),
  useQueryState: () => ["signin", vi.fn()],
}));
vi.mock("@/components/sign-in-form", () => ({ default: () => null }));
vi.mock("@/components/sign-up-form", () => ({ default: () => null }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

import { toast } from "sonner";
import AuthForms from "../auth-forms";

function toastedMessage(): string {
  return String(vi.mocked(toast.error).mock.calls[0]?.[0] ?? "");
}

describe("/auth when a login can't be linked to an existing account", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("tells the user to sign in with their password and link the provider, or ask their admin to verify the SSO domain", async () => {
    nav.search = "mode=signin&error=account_not_linked";
    render(<AuthForms />);
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toastedMessage()).toBe(
      "This sign-in couldn't be linked to your existing Wraps account. Sign in with your password (or reset it), then link this provider from Settings → Account. If you sign in through your company's SSO, ask your organization admin to verify the SSO domain in Settings → SSO & SCIM."
    );
  });

  it("keeps the SSO advice for an SSO login", async () => {
    nav.search = "mode=signin&error=account%20not%20linked";
    render(<AuthForms />);
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toastedMessage()).toMatch(/verify the SSO domain/);
  });
});
