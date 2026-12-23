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
const requestSlash = vi.fn(() => true);
const waitForPreview = vi.fn();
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
    requestSlash,
    waitForPreview,
    undo: vi.fn(),
    flush: async () => "saved" as const,
    retryRender: vi.fn(),
  }),
}));

afterEach(() => {
  cleanup();
  select.mockClear();
  edit.mockClear();
  requestSlash.mockClear();
  waitForPreview.mockClear();
  nodes = tree.nodes;
  codeOnly = false;
  notice = null;
  selectedId = null;
  structuralPending = false;
  textEdit = null;
});

const clickFrame = (id: string) =>
  fromFrame({ type: "wraps-canvas:select", id });

/** A message from the frame's current document. */
async function fromFrame(data: Record<string, unknown>) {
  const frame = (await screen.findByTitle(
    "Template canvas"
  )) as HTMLIFrameElement;
  const nonce = /var NONCE = "([^"]+)"/.exec(
    frame.getAttribute("srcdoc") ?? ""
  )?.[1];
  act(() => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: { ...data, nonce },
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

  it.each([
    ["nothing in the way", {}, true],
    ["a pending text edit", { phase: "pending" }, false],
    ["an open text edit", { phase: "open" }, false],
    ["a saving text edit", { phase: "saving" }, false],
    ["a refused text edit", { phase: "refused" }, false],
    ["a structural edit", { pending: true }, false],
    ["a preview behind the template", { stale: true }, false],
    ["blocks moved since the preview", { shifted: true }, false],
    ["the root selected", { selected: "0#r" }, false],
    ["another block selected", { selected: null }, false],
  ] as const)(
    "a slash from the focused frame, with %s: a menu opens is %s",
    async (_, state, opens) => {
      const {
        phase = null,
        pending = false,
        stale = false,
        shifted = false,
        selected = "0.0#h",
      } = state as {
        phase?: string;
        pending?: boolean;
        stale?: boolean;
        shifted?: boolean;
        selected?: string | null;
      };
      hookState = { shifted, stale };
      selectedId = selected;
      structuralPending = pending;
      textEdit = phase === null ? null : { phase, id: "0.0#h" };
      view();
      const frame = await screen.findByTitle("Template canvas");
      act(() => frame.focus());
      expect(document.activeElement).toBe(frame);
      await fromFrame({
        type: "wraps-canvas:slash",
        // For the block that is selected, so only the gate under test refuses it.
        id: selected ?? "0.0#h",
        rect: { x: 0, y: 0, width: 10, height: 10 },
      });
      expect(
        screen.queryByRole("dialog", { name: "Insert block" }) !== null
      ).toBe(opens);
      // Only a preview that is catching up is worth saying so.
      expect(waitForPreview).toHaveBeenCalledTimes(
        pending || stale || shifted ? 1 : 0
      );
    }
  );

  it.each(["dialog", "listbox", "menu", "combobox"])(
    "a slash in the view asks the frame, but not one typed inside a %s",
    (role) => {
      hookState = { shifted: false, stale: false };
      selectedId = "0.0#h";
      view();
      const button = screen.getByRole("button", { name: "Desktop" });
      // One the view renders, or one portaled out of it.
      button.parentElement?.setAttribute("role", role);
      button.focus();
      fireEvent.keyDown(button, { key: "/" });
      expect(requestSlash).not.toHaveBeenCalled();
      button.parentElement?.removeAttribute("role");
      fireEvent.keyDown(button, { key: "/" });
      expect(requestSlash).toHaveBeenCalledTimes(1);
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
