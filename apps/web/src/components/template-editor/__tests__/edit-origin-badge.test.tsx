// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: null }) }));

import { TooltipProvider } from "@wraps/ui/components/ui/tooltip";
import { EditOriginBadge } from "../code-template-toolbar";

afterEach(cleanup);

function show(lastEditedFrom: string | null) {
  render(
    <TooltipProvider>
      <EditOriginBadge lastEditedFrom={lastEditedFrom} />
    </TooltipProvider>
  );
}

describe("EditOriginBadge", () => {
  it("names a dashboard edit", () => {
    show("dashboard");
    expect(screen.getByText("Last edited on dashboard")).toBeTruthy();
  });

  it("names an API or MCP edit instead of calling it a CLI push", () => {
    show("api");
    expect(screen.getByText("Last edited via API")).toBeTruthy();
    expect(screen.queryByText("Last pushed from CLI")).toBeNull();
  });

  it.each(["cli", null])("keeps the CLI text for %s", (origin) => {
    show(origin);
    expect(screen.getByText("Last pushed from CLI")).toBeTruthy();
  });
});
