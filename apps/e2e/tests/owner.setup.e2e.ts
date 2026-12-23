import { test } from "@e2e-dev/web";
import { expect, secrets } from "e2e";

// Every run signs up a throwaway owner and org on the shared dev database.
// Nothing deletes them; the e2e.wraps.test email domain is how to find them.
test.setup(
  "sign up an owner and finish onboarding",
  { sessions: ["owner"] },
  async ({ app, browser, screen, session }) => {
    const runId = Date.now().toString(36);
    const workspace = `e2e-${runId}`;

    await app.open("/auth");
    await screen.getByRole("button", "Sign up").click();
    await screen.getByLabel("Name").fill("E2E Owner");
    await screen.getByLabel("Email").fill(`owner+${runId}@e2e.wraps.test`);
    await screen.getByLabel("Password").fill(secrets.get("signup-password"));
    await screen.getByRole("button", "Create Account").click();

    // next dev compiles this route and the dashboard's on their first visit.
    await expect(browser).toHaveURL(/\/onboarding(\?|$)/, { timeout: 90_000 });
    await screen.getByLabel("Organization Name").fill("E2E Workspace");
    await screen.getByLabel("URL Slug").fill(workspace);
    await screen.getByRole("button", "Create Organization").click();
    await expect(screen.getByText("Choose Your Plan")).toBeVisible();

    // Free plan, no invites, no AWS account. Each click waits for its step.
    await screen.getByRole("button", "Continue with Free").click();
    await screen.getByRole("button", "Skip — I'll do this later").click();
    await screen.getByRole("button", "Explore Wraps!").click();
    await expect(browser).toHaveURL(new RegExp(`/${workspace}$`), {
      timeout: 90_000,
    });
    await expect(
      screen.getByRole("heading", "Welcome to E2E Workspace")
    ).toBeVisible();

    await session.save("owner");
  }
);
