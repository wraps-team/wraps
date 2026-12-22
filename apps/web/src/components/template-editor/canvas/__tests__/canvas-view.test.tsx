/**
 * @vitest-environment jsdom
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanvasTree } from "../canvas-api";
import { CanvasView } from "../canvas-view";
import { type CanvasNotice, NOTICES } from "../use-canvas-editor";

const select = vi.fn();
const edit = vi.fn(async () => true);
let hookState: { shifted: boolean; stale: boolean };
let codeOnly = false;
let notice: CanvasNotice | null = null;
let selectedId: string | null = null;
let structuralPending = false;
let textEdit: { phase: string; id: string | null } | null = null;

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

let nodes = tree.nodes;

/** Two blocks to reorder under the root. */
const TWO_BLOCKS: CanvasTree["nodes"] = [
  { id: "0#r", kind: "element", tag: "Html", childIds: ["0.0#h", "0.1#t"] },
  { id: "0.0#h", kind: "element", tag: "Heading", childIds: [] },
  { id: "0.1#t", kind: "element", tag: "Text", childIds: [] },
];

// The hook is mocked; the module's other exports (the notices) stay real.
vi.mock("../use-canvas-editor", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../use-canvas-editor")>()),
  useCanvasEditor: () => ({
    tree: { ...tree, nodes, codeOnly },
    treeError: null,
    selectedId,
    structuralPending,
    textEdit,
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
    layoutRev: 1,
    treeStale: false,
    select,
    edit,
    undo: vi.fn(),
    flush: async () => "saved" as const,
    retryRender: vi.fn(),
  }),
}));

afterEach(() => {
  cleanup();
  select.mockClear();
  edit.mockClear();
  nodes = tree.nodes;
  codeOnly = false;
  notice = null;
  selectedId = null;
  structuralPending = false;
  textEdit = null;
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

const APPLYING = "Applying the change...";
const IN_TEXT = "Finish the text edit to use these controls.";

describe("CanvasView", () => {
  it.each([
    ["open", false, IN_TEXT],
    ["saving", false, IN_TEXT],
    // A text commit in flight also counts as pending; the text edit is what to say.
    ["saving", true, IN_TEXT],
    ["refused", false, NOTICES.fixText],
    ["pending", true, APPLYING],
    [null, true, APPLYING],
    ["pending", false, null],
    [null, false, null],
  ] as const)(
    "text edit %s, structural pending %s: the inspector says %s",
    (phase, pending, copy) => {
      hookState = { shifted: false, stale: false };
      selectedId = "0.0#h";
      structuralPending = pending;
      textEdit = phase === null ? null : { phase, id: "0.0#h" };
      view();
      const remove = screen.getByRole("button", { name: "Delete" });
      expect(remove.matches(":disabled")).toBe(copy !== null);
      for (const line of [APPLYING, IN_TEXT, NOTICES.fixText]) {
        expect(screen.queryByText(line) !== null).toBe(line === copy);
      }
    }
  );

  it.each([
    ["open", false, 0],
    ["saving", false, 0],
    ["refused", false, 0],
    [null, true, 0],
    ["pending", true, 0],
    ["pending", false, 1],
    [null, false, 1],
  ] as const)(
    "text edit %s, structural pending %s: an outline move sends %i edit",
    async (phase, pending, sent) => {
      hookState = { shifted: false, stale: false };
      nodes = TWO_BLOCKS;
      structuralPending = pending;
      textEdit = phase === null ? null : { phase, id: "0.0#h" };
      view();
      const names = () =>
        screen.getAllByRole("treeitem").map((el) => el.textContent);
      const heading = screen.getByRole("treeitem", { name: "Heading" });
      heading.focus();
      for (const key of [" ", "ArrowDown", " "]) {
        fireEvent.keyDown(heading, { key });
      }
      await act(() => new Promise<void>((resolve) => setTimeout(resolve)));
      expect(edit).toHaveBeenCalledTimes(sent);
      expect(select.mock.calls).toEqual(sent ? [["0.0#h"]] : []);
      if (!sent) {
        expect(names()).toEqual(["Html", "Heading", "Text"]);
      }
    }
  );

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
