/**
 * @vitest-environment jsdom
 */

import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanvasTree } from "../canvas-api";
import { CanvasView } from "../canvas-view";

const select = vi.fn();
let hookState: { shifted: boolean; stale: boolean };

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
    tree,
    treeError: null,
    selectedId: null,
    structuralPending: false,
    opError: null,
    notice: null,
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
});
