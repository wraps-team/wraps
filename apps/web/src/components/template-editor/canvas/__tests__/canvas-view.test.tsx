/**
 * @vitest-environment jsdom
 */

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanvasTree } from "../canvas-api";
import { CanvasView } from "../canvas-view";
import type { CanvasNotice } from "../use-canvas-editor";

const select = vi.fn();
let hookState: { shifted: boolean; stale: boolean };
let codeOnly = false;
let notice: CanvasNotice | null = null;

const tree: CanvasTree = {
  bundleHash: "h",
  entry: "templates/t.tsx",
  codeOnly: false,
  codeOnlyReasons: [],
  codeNodes: [],
  issues: [],
  rootId: "0#r",
  nodes: [
    { id: "0#r", kind: "element", tag: "Html", childIds: ["0.0#h"] },
    { id: "0.0#h", kind: "element", tag: "Heading", childIds: [] },
  ],
} as CanvasTree;

vi.mock("../use-canvas-editor", () => ({
  useCanvasEditor: () => ({
    tree: { ...tree, codeOnly },
    treeError: null,
    selectedId: null,
    structuralPending: false,
    opError: null,
    notice,
    saving: false,
    canUndo: false,
    frame: {
      html: "<html><body><h1 data-node-id='0.0#h'>Hi</h1></body></html>",
      issues: [],
      error: null,
      rendering: false,
      retryable: false,
      ...hookState,
    },
    select,
    edit: vi.fn(),
    undo: vi.fn(),
    flush: async () => "saved" as const,
    retryRender: vi.fn(),
  }),
}));

afterEach(() => {
  cleanup();
  select.mockClear();
  codeOnly = false;
  notice = null;
});

async function clickFrame(id: string) {
  const frame = (await screen.findByTitle(
    "Template canvas"
  )) as HTMLIFrameElement;
  const nonce = /var NONCE = "([^"]+)"/.exec(
    frame.getAttribute("srcdoc") ?? ""
  )?.[1];
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { type: "wraps-canvas:select", id, nonce },
        source: frame.contentWindow,
      })
    );
  });
}

const view = () =>
  render(
    <CanvasView
      flushRef={{ current: null }}
      onKept={() => true}
      onOpenCode={() => undefined}
      onRefusedTextEnded={() => undefined}
      orgSlug="acme"
      templateId="t1"
    />
  );

describe("CanvasView", () => {
  it("a frame click on an id the tree has selects it, unless the frame is shifted", async () => {
    hookState = { shifted: false, stale: false };
    view();
    await clickFrame("0.0#h");
    expect(select).toHaveBeenCalledWith("0.0#h");

    cleanup();
    select.mockClear();
    hookState = { shifted: true, stale: false };
    view();
    await clickFrame("0.0#h");
    expect(select).not.toHaveBeenCalled();
  });

  it("the code-only screen shows no status line without a notice, and a notice in its tone", () => {
    hookState = { shifted: false, stale: false };
    codeOnly = true;
    view();
    expect(
      screen.getByText("This template can only be edited as code")
    ).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();

    cleanup();
    notice = { tone: "error", message: "Your last text edit wasn't saved" };
    view();
    const line = screen.getByRole("status");
    expect(line.textContent).toBe("Your last text edit wasn't saved");
    expect(line.className).toContain("text-destructive");

    cleanup();
    notice = { tone: "info", message: "Finish the text edit first" };
    view();
    expect(screen.getByRole("status").className).not.toContain(
      "text-destructive"
    );
  });
});
