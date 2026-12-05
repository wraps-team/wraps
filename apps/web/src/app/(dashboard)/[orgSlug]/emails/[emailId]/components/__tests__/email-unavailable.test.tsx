/**
 * Email detail — the unavailable states for a message with no send.
 *
 * A skipped row (plan 099b) was left out of its send for a missing required
 * template variable and will never be sent, so it must not read as "not sent
 * yet" or offer a retry.
 *
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EmailUnavailable } from "../email-unavailable";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

afterEach(() => {
  cleanup();
});

describe("EmailUnavailable", () => {
  it("names a skipped message's missing variables and offers no retry", () => {
    render(
      <EmailUnavailable
        emailId="row-1"
        failure={{
          reason: "skipped",
          recipient: "ada@example.com",
          error: "Missing required template variables: firstName",
        }}
        orgSlug="acme"
      />
    );

    expect(
      screen.getByText("Skipped: a required template variable was missing")
    ).toBeInTheDocument();
    expect(screen.getByText(/ada@example\.com/)).toHaveTextContent(
      "Missing required template variables: firstName"
    );
    expect(screen.queryByRole("button", { name: /try again/i })).toBeNull();
    expect(screen.queryByText(/hasn't been sent yet/)).toBeNull();
  });

  it("still offers a retry for a message that hasn't been sent yet", () => {
    render(
      <EmailUnavailable
        emailId="row-2"
        failure={{
          reason: "not-sent",
          subject: "Hello",
          recipient: "ada@example.com",
          status: "failed",
        }}
        orgSlug="acme"
      />
    );

    expect(
      screen.getByText("This message hasn't been sent yet")
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /try again/i })
    ).toBeInTheDocument();
  });
});
