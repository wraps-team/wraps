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

describe("/auth after a step-up round trip signed in someone else", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("says why the user was signed out", async () => {
    nav.search = "mode=signin&error=step_up_different_account";
    render(<AuthForms />);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "You verified as a different account, so we signed you out. Sign in again.",
        expect.anything()
      )
    );
    // The error param is stripped so a refresh doesn't repeat it.
    expect(nav.replace).toHaveBeenCalledWith("/auth?mode=signin");
  });
});
