/**
 * @vitest-environment jsdom
 */

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth-client", async () => {
  const { stepUpAuthClient } = await import(
    "@/__tests__/helpers/step-up-auth-client"
  );
  return { authClient: stepUpAuthClient() };
});
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { toast } from "sonner";
import {
  cancelVerify,
  clientReauth,
  findVerifyDialog,
  renderWithStepUp,
  verifyWithPassword,
} from "@/__tests__/helpers/step-up";
import type { RunOptions } from "@/contexts/step-up-context";
import { useStepUp } from "@/hooks/use-step-up";
import { authClient } from "@/lib/auth-client";

const REAUTH = { success: false, error: "REAUTH_REQUIRED" } as const;

/** A button that runs `fn` through `run` and prints what `run` returned. */
function Harness({
  fn,
  options,
}: {
  fn: () => Promise<unknown>;
  options?: RunOptions;
}) {
  const { run } = useStepUp();
  return (
    <>
      <button
        onClick={async () => {
          const result = await run(fn, options);
          document.body.dataset.result = JSON.stringify(result);
        }}
        type="button"
      >
        go
      </button>
    </>
  );
}

const result = () => document.body.dataset.result;

describe("useStepUp().run", () => {
  beforeEach(() => {
    delete document.body.dataset.result;
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("returns the result and never opens the dialog when the action succeeds", async () => {
    const fn = vi.fn().mockResolvedValue({ success: true });
    renderWithStepUp(<Harness fn={fn} />);
    await userEvent.setup().click(screen.getByText("go"));
    await waitFor(() => expect(result()).toBe('{"success":true}'));
    expect(fn).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("does not open the dialog for other failures", async () => {
    const fn = vi.fn().mockResolvedValue({ success: false, error: "Nope" });
    renderWithStepUp(<Harness fn={fn} />);
    await userEvent.setup().click(screen.getByText("go"));
    await waitFor(() => expect(result()).toBeDefined());
    expect(fn).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("verifies on REAUTH_REQUIRED, then calls the action once more and returns that result", async () => {
    const fn = vi
      .fn()
      .mockResolvedValueOnce(REAUTH)
      .mockResolvedValueOnce({ success: true, id: "k1" });
    renderWithStepUp(<Harness fn={fn} />);
    await userEvent.setup().click(screen.getByText("go"));
    await verifyWithPassword("hunter2hunter2");
    await waitFor(() => expect(result()).toBe('{"success":true,"id":"k1"}'));
    expect(fn).toHaveBeenCalledTimes(2);
    expect(authClient.stepUp.password).toHaveBeenCalledWith({
      password: "hunter2hunter2",
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("with verifiedMessage: verifies, toasts it, and does not call the action again", async () => {
    const fn = vi.fn().mockResolvedValue(REAUTH);
    renderWithStepUp(
      <Harness
        fn={fn}
        options={{ verifiedMessage: "Verified. Click again." }}
      />
    );
    await userEvent.setup().click(screen.getByText("go"));
    await verifyWithPassword();
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Verified. Click again.")
    );
    await waitFor(() => expect(result()).toBe(JSON.stringify(REAUTH)));
    expect(fn).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("with verifiedMessage: a cancelled dialog toasts nothing", async () => {
    const fn = vi.fn().mockResolvedValue(REAUTH);
    renderWithStepUp(
      <Harness
        fn={fn}
        options={{ verifiedMessage: "Verified. Click again." }}
      />
    );
    await userEvent.setup().click(screen.getByText("go"));
    await cancelVerify();
    await waitFor(() => expect(result()).toBeDefined());
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("treats a better-auth client error with code REAUTH_REQUIRED the same way", async () => {
    const fn = vi
      .fn()
      .mockResolvedValueOnce(clientReauth)
      .mockResolvedValueOnce({ data: { ok: true }, error: null });
    renderWithStepUp(<Harness fn={fn} />);
    await userEvent.setup().click(screen.getByText("go"));
    await verifyWithPassword();
    await waitFor(() =>
      expect(result()).toBe('{"data":{"ok":true},"error":null}')
    );
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("returns the original failure, without a retry or a toast, when the user cancels", async () => {
    const fn = vi.fn().mockResolvedValue(REAUTH);
    renderWithStepUp(<Harness fn={fn} />);
    await userEvent.setup().click(screen.getByText("go"));
    await cancelVerify();
    await waitFor(() => expect(result()).toBe(JSON.stringify(REAUTH)));
    expect(fn).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("does not loop when the server still says stale after a verify", async () => {
    const fn = vi.fn().mockResolvedValue(REAUTH);
    renderWithStepUp(<Harness fn={fn} />);
    await userEvent.setup().click(screen.getByText("go"));
    await verifyWithPassword();
    await waitFor(() => expect(result()).toBe(JSON.stringify(REAUTH)));
    expect(fn).toHaveBeenCalledTimes(2);
    expect(toast.error).toHaveBeenCalledWith(
      "We couldn't confirm your sign-in. Try again."
    );
  });

  it("shows one dialog for two gated calls and retries both after one verify", async () => {
    const a = vi
      .fn()
      .mockResolvedValueOnce(REAUTH)
      .mockResolvedValueOnce({ success: true, who: "a" });
    const b = vi
      .fn()
      .mockResolvedValueOnce(REAUTH)
      .mockResolvedValueOnce({ success: true, who: "b" });
    const results: unknown[] = [];
    function Two() {
      const { run } = useStepUp();
      return (
        <button
          onClick={async () => {
            results.push(...(await Promise.all([run(a), run(b)])));
          }}
          type="button"
        >
          both
        </button>
      );
    }
    renderWithStepUp(<Two />);
    await userEvent.setup().click(screen.getByText("both"));
    await findVerifyDialog();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    await verifyWithPassword();
    await waitFor(() => expect(results).toHaveLength(2));
    expect(authClient.stepUp.password).toHaveBeenCalledTimes(1);
    expect(a).toHaveBeenCalledTimes(2);
    expect(b).toHaveBeenCalledTimes(2);
  });

  it("throws outside a provider", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => render(<Harness fn={vi.fn()} />)).toThrow(
      "useStepUp must be used within a StepUpProvider"
    );
    spy.mockRestore();
  });
});
