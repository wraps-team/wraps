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
import { apply, bundleHash, type ModuleSet } from "@wraps/template-engine";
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

describe("stack on phones", () => {
  const PAIR = "max-[480px]:block max-[480px]:w-auto";
  const col = (attrs = "") =>
    `<Column${attrs ? ` ${attrs}` : ""}><Text>a</Text></Column>`;
  const stacked = col(`className="${PAIR}"`);
  const jsx = (...columns: string[]) => `<Row>\n${columns.join("\n")}\n</Row>`;
  /** `<Head />` inside `<Tailwind>`: the shape that can stack. */
  const can = (...columns: string[]) => template(jsx(...columns));
  const shell = (ms: ModuleSet, from: string, to: string): ModuleSet => ({
    ...ms,
    files: { [ms.entry]: sourceOf(ms).replace(from, to) },
  });
  const headOutside = (...columns: string[]) =>
    shell(can(...columns), "<Tailwind><Head />", "<Head /><Tailwind>");

  const selectRow: Pick = (tree) => byTag(tree, "Row");
  const toggle = () => screen.getByRole("switch", { name: "Stack on phones" });
  const isOn = () => toggle().getAttribute("aria-checked") === "true";
  const isDisabled = () =>
    toggle().getAttribute("aria-disabled") === "true" ||
    toggle().hasAttribute("disabled") ||
    toggle().hasAttribute("data-disabled");
  const press = () =>
    act(async () => {
      fireEvent.click(toggle());
    });
  const HINT =
    "Columns go one above the other on screens up to 480px wide. Some email apps, such as classic Outlook, keep them side by side.";
  const described = (description: string) =>
    screen.queryByRole("switch", {
      name: "Stack on phones",
      description,
    }) !== null;

  it("is off for an existing Row, and says what it does", () => {
    inspect(can(col(), col()), selectRow);
    expect(isOn()).toBe(false);
    expect(isDisabled()).toBe(false);
    expect(described(HINT)).toBe(true);
  });

  it("writes the pair on every Column in one edit, then takes it back", async () => {
    const initial = can(col('className="p-2"'), col());
    const session = inspect(initial, selectRow);
    await press();
    expect(isOn()).toBe(true);
    expect(session.edits).toHaveLength(1);
    expect(session.edits[0]?.ops).toMatchObject([
      { op: "setProp", name: "className", value: `p-2 ${PAIR}` },
      { op: "setProp", name: "className", value: PAIR },
    ]);
    await press();
    expect(isOn()).toBe(false);
    expect(session.edits).toHaveLength(2);
    expect(session.edits[1]?.ops).toMatchObject([
      { op: "setProp", name: "className", value: "p-2" },
      { op: "setProp", name: "className", value: null },
    ]);
    expect(sourceOf(session.ms)).not.toContain("max-[480px]");
  });

  it("is one apply, whose inverse (the one Undo) restores the source", () => {
    const initial = can(col(), col());
    const session = inspect(initial, selectRow);
    fireEvent.click(toggle());
    expect(session.edits).toHaveLength(1);
    const result = applyTo(initial, session.edits[0]?.ops ?? []);
    const back = apply(result.moduleSet, result.inverse, {
      bundleHash: bundleHash(result.moduleSet),
      allowInternal: true,
    });
    expect(sourceOf(back.moduleSet)).toBe(sourceOf(initial));
  });

  it("works from the keyboard", async () => {
    const session = inspect(can(col(), col()), selectRow);
    const user = userEvent.setup();
    act(() => toggle().focus());
    await user.keyboard(" ");
    expect(session.edits).toHaveLength(1);
    expect(isOn()).toBe(true);
  });

  it("shows a half-stacked Row as off, and pressing it completes the pair", async () => {
    const session = inspect(can(stacked, col()), selectRow);
    expect(isOn()).toBe(false);
    await press();
    expect(session.edits[0]?.ops).toHaveLength(1);
    expect(sourceOf(session.ms).split(PAIR)).toHaveLength(3);
    expect(isOn()).toBe(true);
  });

  it("is there from a selected Column too, which stays selected", async () => {
    const session = inspect(can(col(), col()), (t) => byTag(t, "Column", 1));
    const column = byTag(canvasTree(can(col(), col())), "Column", 1);
    await press();
    expect(session.edits[0]?.select).toEqual({
      kind: "path",
      path: pathOf(column.id),
    });
    expect(isOn()).toBe(true);
  });

  it("isn't shown for a Row with one Column", () => {
    inspect(can(col()), selectRow);
    expect(screen.queryByRole("switch")).toBeNull();
  });

  const CODE = "Set in code";
  const NO_TAILWIND =
    "This template doesn't use Tailwind classes, which stacking needs.";
  const MOVE_HEAD =
    "Move <Head /> inside <Tailwind> in the Code view to use this.";
  const ADD_HEAD =
    "Add <Head /> inside <Tailwind> in the Code view to use this.";

  it.each([
    [
      "a template without Tailwind",
      template(jsx(col(), col()), false),
      NO_TAILWIND,
    ],
    ["<Head /> outside <Tailwind>", headOutside(col(), col()), MOVE_HEAD],
    ["no <Head />", shell(can(col(), col()), "<Head />", ""), ADD_HEAD],
    [
      "<Head /> in a condition",
      shell(can(col(), col()), "<Head />", "{x && <Head />}"),
      CODE,
    ],
    ["a hidden Column", can(col('className="max-sm:hidden"'), col()), CODE],
    ["a Text in the Row", can(col(), col(), "<Text>b</Text>"), CODE],
    [
      "a hidden Column in a template without Tailwind",
      template(jsx(col('style={{ display: "none" }}'), col()), false),
      CODE,
    ],
  ])("is off and disabled, and says why, for %s", async (_name, ms, reason) => {
    const session = inspect(ms, selectRow);
    expect(isOn()).toBe(false);
    expect(isDisabled()).toBe(true);
    expect(described(reason)).toBe(true);
    expect(screen.getByText(reason)).toBeTruthy();
    await press();
    expect(session.edits).toHaveLength(0);
  });

  it.each([
    ["on", [stacked, stacked]],
    ["mixed", [stacked, col()]],
  ])(
    "shows an %s Row that can't stack as on, and pressing it only removes the pair",
    async (_state, columns) => {
      const session = inspect(headOutside(...columns), selectRow);
      expect(isOn()).toBe(true);
      expect(isDisabled()).toBe(false);
      expect(described(MOVE_HEAD)).toBe(true);
      await press();
      expect(sourceOf(session.ms)).not.toContain("max-[480px]");
      expect(isOn()).toBe(false);
      expect(isDisabled()).toBe(true);
    }
  );

  it.each([
    ["on", [stacked, col(`className="${PAIR} hidden"`)]],
    ["mixed", [stacked, col('className="hidden"')]],
  ])(
    "leaves an %s Row with a hidden Column on and disabled",
    (_state, columns) => {
      inspect(can(...columns), selectRow);
      expect(isOn()).toBe(true);
      expect(isDisabled()).toBe(true);
      expect(described(CODE)).toBe(true);
    }
  );

  it("never adds the pair when the template stopped being able to before the queue reached it", () => {
    const tree = canvasTree(can(col(), col()));
    let build: EditBuilder | undefined;
    render(
      <CanvasInspector
        edit={(b) => {
          build = b;
          return new Promise(() => undefined);
        }}
        onOpenCode={() => undefined}
        opError={null}
        selectedId={byTag(tree, "Row").id}
        tree={tree}
      />
    );
    fireEvent.click(toggle());
    const then = canvasTree(headOutside(col(), col()));
    expect(build?.({ targetId: byTag(then, "Row").id, tree: then })).toBeNull();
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
