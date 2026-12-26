// @vitest-environment jsdom
/**
 * The toolbar is shared by the rollout editor and the legacy editor. The
 * Visual tab is opt-in through `views`: the legacy editor passes none, so it
 * keeps the Design and Code tabs only.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Template } from "@wraps/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CodeTemplateToolbar,
  type CodeTemplateView,
} from "../code-template-toolbar";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const template = {
  id: "t1",
  name: "Welcome",
  status: "DRAFT",
  lastEditedFrom: "dashboard",
} as unknown as Template;

function renderToolbar(views?: CodeTemplateView[], onViewChange = vi.fn()) {
  render(
    <CodeTemplateToolbar
      emailType="marketing"
      isPublishing={false}
      onDelete={vi.fn()}
      onDuplicate={vi.fn()}
      onPublish={vi.fn()}
      onRename={vi.fn()}
      onSendTest={vi.fn()}
      onSubjectChange={vi.fn()}
      onToggleVersionHistory={vi.fn()}
      onUnpublish={vi.fn()}
      onViewChange={onViewChange}
      orgSlug="acme"
      previewText=""
      saveStatus="saved"
      showVersionHistory={false}
      subject=""
      template={template}
      view="design"
      {...(views ? { views } : {})}
    />
  );
}

afterEach(cleanup);

describe("CodeTemplateToolbar view tabs", () => {
  it("shows Design and Code, and no Visual tab, by default (the legacy editor)", () => {
    renderToolbar();
    const tabs = screen
      .getAllByRole("tab")
      .map((t) => t.getAttribute("aria-label"));
    expect(tabs).toEqual(["Design", "Code"]);
    expect(screen.queryByRole("tab", { name: "Visual" })).toBeNull();
  });

  it("shows the Visual tab first when the editor opts in", () => {
    renderToolbar(["visual", "design", "code"]);
    const tabs = screen
      .getAllByRole("tab")
      .map((t) => t.getAttribute("aria-label"));
    expect(tabs).toEqual(["Visual", "Design", "Code"]);
  });

  // The editor shows Design while it is still deciding the first view, so a
  // click on it then is a pick.
  it("reports a click on the Design tab that is already selected", () => {
    const onViewChange = vi.fn();
    renderToolbar(["visual", "design", "code"], onViewChange);
    fireEvent.click(screen.getByRole("tab", { name: "Design" }));
    expect(onViewChange).toHaveBeenCalledWith("design");
  });
});
