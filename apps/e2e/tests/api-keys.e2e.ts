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
    await agent.assert("the new API key's secret value is shown once to copy");
    await expect(screen.getByText("CI deploys").first()).toBeVisible();
  }
);
