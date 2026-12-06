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

  it("tells a Google or GitHub user to sign in with their password and verify their email", async () => {
    nav.search = "mode=signin&error=account_not_linked";
    render(<AuthForms />);
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toastedMessage()).toMatch(/password/i);
    expect(toastedMessage()).toMatch(/verify your email/i);
    expect(toastedMessage()).not.toMatch(/SSO/);
  });

  it("keeps the SSO advice for an SSO login", async () => {
    nav.search = "mode=signin&error=account%20not%20linked";
    render(<AuthForms />);
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(toastedMessage()).toMatch(/verify the SSO domain/);
  });
});
