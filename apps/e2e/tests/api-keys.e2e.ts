import { test } from "@e2e-dev/web";
import { expect, unique } from "e2e";
import { openInWorkspace } from "./workspace.ts";

test(
  "the owner creates an API key",
  { session: "owner" },
  async ({ agent, app, browser, screen }) => {
    const workspace = await openInWorkspace(app, browser, "/settings/api-keys");

    await agent.act(
      "in the {workspace} workspace, open the Create API Key dialog, then in the Create API Key dialog type the name {name} and submit it, and leave the one-time secret dialog open",
      {
        params: { name: "CI deploys", workspace: unique(workspace) },
      }
    );
    const dialog = screen.getByRole("dialog", "API Key Created");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", "Copy to clipboard")).toBeVisible();
    // The field stays masked and only true or false leaves the page: the report
    // is a public artifact, and it records field values. 32 characters after the
    // prefix is the whole secret, not the truncated one the key list shows.
    await expect
      .poll(() =>
        browser.evaluate<boolean>(
          `[...document.querySelectorAll('[role="dialog"] input[readonly]')]
            .some((input) => /^wraps_live_[\\w-]{32}$/.test(input.value))`
        )
      )
      .toBe(true);
    await expect(screen.getByText("CI deploys").first()).toBeVisible();
  }
);
