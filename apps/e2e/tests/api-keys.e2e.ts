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
    // The field is masked until revealed. 32+ characters after the prefix is
    // the whole secret, not the truncated one the key list shows.
    await dialog.getByRole("button", "Toggle visibility").click();
    await expect(dialog.getByRole("textbox")).toHaveValue(
      /^wraps_live_[\w-]{32,}$/
    );
    await expect(screen.getByText("CI deploys").first()).toBeVisible();
  }
);
