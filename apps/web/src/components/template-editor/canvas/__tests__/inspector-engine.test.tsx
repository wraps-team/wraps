/**
 * @vitest-environment jsdom
 */

// The inspector over a real template: what it writes, the engine applies, and
// what it then reads back.
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ModuleSet } from "@wraps/template-engine";
import { readStyle } from "@wraps/template-engine/style-read";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canDuplicate, duplicateEdit } from "../block-edits";
import { type CanvasNode, type CanvasTree, pathOf } from "../canvas-api";
import { CanvasInspector } from "../canvas-inspector";
import type { CanvasEdit, EditBuilder } from "../use-canvas-editor";
import { applyTo, byTag, canvasTree, sourceOf, template } from "./engine-tree";

class ResizeObserverStub {
  observe() {
    // no-op
  }
  unobserve() {
    // no-op
  }
  disconnect() {
    // no-op
  }
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {
    // no-op
  };
}

afterEach(cleanup);

type Pick = (tree: CanvasTree) => CanvasNode;

/** The inspector wired to the engine, as the hook and the ops route wire it. */
function inspect(initial: ModuleSet, pick: Pick) {
  const session = { ms: initial, edits: [] as CanvasEdit[] };

  function Harness() {
    const first = canvasTree(initial);
    const [state, setState] = useState({
      tree: first,
      selectedId: pick(first).id as string | null,
      opError: null as string | null,
    });
    const latest = useRef(state);
    latest.current = state;
    const edit = (build: EditBuilder) => {
      const { tree, selectedId } = latest.current;
      const e = build({ targetId: selectedId, tree });
      if (!e) {
        return Promise.resolve(false);
      }
      session.edits.push(e);
      try {
        session.ms = applyTo(session.ms, e.ops).moduleSet;
      } catch (err) {
        setState({ ...latest.current, opError: (err as Error).message });
        return Promise.resolve(false);
      }
      const next = canvasTree(session.ms);
      const path =
        e.select?.kind === "path" ? e.select.path : pathOf(selectedId ?? "");
      latest.current = {
        tree: next,
        selectedId: next.nodes.find((n) => pathOf(n.id) === path)?.id ?? null,
        opError: null,
      };
      setState(latest.current);
      return Promise.resolve(true);
    };
    return (
      <CanvasInspector
        edit={edit}
        onOpenCode={() => undefined}
        opError={state.opError}
        selectedId={state.selectedId}
        tree={state.tree}
      />
    );
  }

  render(<Harness />);
  return session;
}

const field = (label: string) =>
  screen.getByLabelText(label) as HTMLInputElement;

/** Type into a length field and commit it with Enter, then blur, as a person leaving it does. */
async function commit(label: string, value: string) {
  const input = field(label);
  act(() => input.focus());
  fireEvent.change(input, { target: { value } });
  fireEvent.keyDown(input, { key: "Enter" });
  await act(async () => undefined);
  act(() => input.blur());
  await act(async () => undefined);
}

const heading: Pick = (tree) => byTag(tree, "Text");
const TEXTS = [
  ["a Tailwind", template('<Text className="text-base">Hi</Text>')],
  ["a plain", template('<Text style={{ color: "#000000" }}>Hi</Text>', false)],
] as const;

describe.each(TEXTS)(
  "on %s template, what the inspector writes reads back",
  (_name, ms) => {
    it("Padding top 24", async () => {
      const session = inspect(ms, heading);
      fireEvent.click(
        screen.getByRole("button", { name: "Split sides: padding" })
      );
      await commit("Padding top", "24");
      expect(field("Padding top").value).toBe("24px");
      expect(session.edits).toHaveLength(1);
      expect(sourceOf(session.ms)).toContain('paddingTop: "24px"');
    });

    it("Weight Semibold", async () => {
      const session = inspect(ms, heading);
      const user = userEvent.setup();
      await user.click(screen.getByRole("combobox", { name: "Weight" }));
      await user.click(await screen.findByRole("option", { name: "Semibold" }));
      expect(screen.getByRole("combobox", { name: "Weight" }).textContent).toBe(
        "Semibold"
      );
      expect(sourceOf(session.ms)).toContain('fontWeight: "600"');
    });

    it("Border width 2, with a solid style", async () => {
      const session = inspect(ms, heading);
      fireEvent.click(screen.getByRole("button", { name: "Border" }));
      await commit("Border width", "2");
      expect(field("Border width").value).toBe("2px");
      expect(sourceOf(session.ms)).toContain('borderStyle: "solid"');
      expect(session.edits).toHaveLength(1);
    });
  }
);

describe("over an existing class token", () => {
  it("a length typed as a bare number is written into the class and sent once", async () => {
    const session = inspect(
      template('<Text className="pt-2 text-[14px]">Hi</Text>'),
      heading
    );
    expect(field("Padding top").placeholder).toBe("pt-2");
    await commit("Padding top", "24");
    expect(sourceOf(session.ms)).toContain("pt-[24px]");
    expect(field("Padding top").value).toBe("24px");
    await commit("Font size", "16");
    expect(sourceOf(session.ms)).toContain("text-[16px]");
    expect(field("Font size").value).toBe("16px");
    expect(session.edits).toHaveLength(2);
  });

  it("Weight written as a word reads as the class it became", () => {
    const ms = template('<Text className="font-medium">Hi</Text>');
    const id = byTag(canvasTree(ms), "Text").id;
    const written = applyTo(ms, [
      { op: "setStyle", id, key: "fontWeight", value: "bold" },
    ]);
    inspect(written.moduleSet, heading);
    expect(screen.getByRole("combobox", { name: "Weight" }).textContent).toBe(
      "font-bold"
    );
  });
});

describe("columns", () => {
  const row = (...columns: string[]) =>
    template(`<Row>\n${columns.join("\n")}\n</Row>`);
  const widths = (ms: ModuleSet) =>
    canvasTree(ms)
      .nodes.filter((n) => n.tag === "Column")
      .map((n) => readStyle(n.props ?? [], "width"));
  const selectRow: Pick = (tree) => byTag(tree, "Row");

  it("2 to 3 adds an empty Column, and one width moves its neighbour", async () => {
    const session = inspect(
      row("<Column><Text>a</Text></Column>", "<Column><Text>b</Text></Column>"),
      selectRow
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "3 columns" }));
    });
    expect(widths(session.ms)).toMatchObject([
      { value: "33%" },
      { value: "33%" },
      { value: "34%" },
    ]);
    expect(field("Column 3 width").value).toBe("34%");
    await commit("Column 1 width", "50");
    expect(widths(session.ms)).toMatchObject([
      { value: "50%" },
      { value: "16%" },
      { value: "34%" },
    ]);
    expect(field("Column 2 width").value).toBe("16%");
  });

  it("3 to 2 with a block in the third is refused and says why", async () => {
    const initial = row(
      "<Column><Text>a</Text></Column>",
      "<Column><Text>b</Text></Column>",
      "<Column><Text>c</Text></Column>"
    );
    const session = inspect(initial, selectRow);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "2 columns" }));
    });
    expect(screen.getByRole("alert").textContent).toContain(
      "a Column that would be removed has content"
    );
    expect(sourceOf(session.ms)).toBe(sourceOf(initial));
  });
});

/** How much of the start of `a` is also the start of `b`. */
function sharedStart(a: string, b: string): number {
  let i = 0;
  while (i < a.length && a[i] === b[i]) {
    i += 1;
  }
  return i;
}

/**
 * Where `after` added to `before`, when it only added: `before` is whole on
 * both sides of the added text. Null when anything of `before` changed.
 */
function insertedAt(before: string, after: string) {
  const reversed = (s: string) => [...s].reverse().join("");
  const start = sharedStart(before, after);
  const end = sharedStart(reversed(before), reversed(after));
  return start + end >= before.length ? start : null;
}

describe("a duplicated block, over the real engine", () => {
  const CARD = "function Card() {\n  return <Text>card</Text>;\n}\n";
  it.each([
    [
      "a Text",
      template("<Text>one</Text>\n<Text>two</Text>"),
      "Text",
      "<Text>one</Text>",
      1,
      "0.0.1.0.1",
    ],
    [
      "a Section holding a Row",
      template(
        "<Section>\n<Row>\n<Column><Text>a</Text></Column>\n</Row>\n</Section>"
      ),
      "Section",
      "<Section>\n<Row>\n<Column><Text>a</Text></Column>\n</Row>\n</Section>",
      1,
      "0.0.1.0.1",
    ],
    [
      "a Button in a Tailwind template",
      template(
        '<Text>one</Text>\n<Button className="bg-black" href="https://a.dev">go</Button>'
      ),
      "Button",
      '<Button className="bg-black" href="https://a.dev">go</Button>',
      2,
      "0.0.1.0.2",
    ],
    [
      "a library component",
      template("<Card />\n<Text>two</Text>", true, CARD),
      "Card",
      "<Card />",
      1,
      "0.0.1.0.1",
    ],
    [
      "an only child on one line",
      template("<Section><Text>only</Text></Section>"),
      "Text",
      "<Text>only</Text>",
      1,
      "0.0.1.0.0.1",
    ],
    [
      "a block holding a .map()",
      template(
        "<Section>\n{x.map((i) => (\n<Text key={i}>{i}</Text>\n))}\n</Section>"
      ),
      "Section",
      "{x.map((i) => (",
      1,
      "0.0.1.0.1",
    ],
  ])("%s", (_name, ms, tag, written, index, path) => {
    const tree = canvasTree(ms);
    const node = byTag(tree, tag);
    expect(canDuplicate(tree, node)).toBe(true);
    const edit = duplicateEdit()(node, tree);
    expect(edit?.ops).toEqual([
      expect.objectContaining({ op: "insert", index }),
    ]);
    expect(edit?.select).toEqual({ kind: "path", path });

    const after = applyTo(ms, edit?.ops ?? []).moduleSet;
    const at = insertedAt(sourceOf(ms), sourceOf(after));
    // Nothing of the template changed, and the copy went in after the original.
    expect(at).not.toBeNull();
    expect(at).toBeGreaterThan(sourceOf(ms).indexOf(written));
    expect(sourceOf(after).split(written)).toHaveLength(3);
    const copy = canvasTree(after).nodes.find((n) => pathOf(n.id) === path);
    expect(copy?.tag).toBe(tag);
    expect(copy?.childIds).toHaveLength(node.childIds.length);
  });
});
