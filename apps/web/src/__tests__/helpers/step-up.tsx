import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { StepUpProvider } from "@/contexts/step-up-context";

export function renderWithStepUp(ui: ReactElement) {
  return render(<StepUpProvider>{ui}</StepUpProvider>);
}

/** The better-auth client's shape for a gated endpoint that refused. */
export const clientReauth = {
  data: null,
  error: { code: "REAUTH_REQUIRED", message: "stale", status: 403 },
};

export async function findVerifyDialog() {
  return await screen.findByRole("dialog", { name: "Verify it's you" });
}

/** Types the password into the open dialog and submits it. */
export async function verifyWithPassword(password = "hunter2hunter2") {
  const user = userEvent.setup();
  await findVerifyDialog();
  await user.type(await screen.findByLabelText("Password"), password);
  await user.click(screen.getByRole("button", { name: "Verify" }));
}

export async function cancelVerify() {
  const user = userEvent.setup();
  const dialog = await findVerifyDialog();
  await user.click(
    Array.from(dialog.querySelectorAll("button")).find(
      (b) => b.textContent === "Cancel"
    ) as HTMLElement
  );
  await waitFor(() =>
    expect(
      screen.queryByRole("dialog", { name: "Verify it's you" })
    ).not.toBeInTheDocument()
  );
}
