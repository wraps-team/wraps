/**
 * @vitest-environment jsdom
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type CanvasNode, type CanvasTree, pathOf } from "../canvas-api";
import { CanvasInspector } from "../canvas-inspector";
import type {
  CanvasEdit,
  EditBuilder,
  EditOptions,
} from "../use-canvas-editor";

const tree: CanvasTree = {
  bundleHash: "h1",
  entry: "templates/t.tsx",
  codeOnly: false,
  codeOnlyReasons: [],
  codeNodes: [{ id: "0.0.4#c", reason: "a .map() call" }],
  issues: [],
  rootId: "0#r",
  nodes: [
    { id: "0#r", kind: "element", tag: "Html", childIds: ["0.0#b"] },
    {
      id: "0.0#b",
      kind: "element",
      tag: "Container",
      childIds: [
        "0.0.0#h",
        "0.0.1#t",
        "0.0.2#btn",
        "0.0.3#img",
        "0.0.4#c",
        "0.0.5#rich",
      ],
    },
    {
      id: "0.0.0#h",
      kind: "element",
      tag: "Heading",
      childIds: ["0.0.0.0#x"],
      props: [
        {
          name: "style",
          kind: "style",
          entries: [{ key: "padding", kind: "literal", value: "12px" }],
        },
      ],
    },
    { id: "0.0.0.0#x", kind: "text", value: "Welcome", childIds: [] },
    { id: "0.0.1#t", kind: "element", tag: "Text", childIds: ["0.0.1.0#y"] },
    { id: "0.0.1.0#y", kind: "text", value: "Body", childIds: [] },
    {
      id: "0.0.2#btn",
      kind: "element",
      tag: "Button",
      childIds: ["0.0.2.0#z"],
      props: [{ name: "href", kind: "literal", value: "https://a.test" }],
    },
    { id: "0.0.2.0#z", kind: "text", value: "Go", childIds: [] },
    {
      id: "0.0.3#img",
      kind: "element",
      tag: "Img",
      childIds: [],
      props: [
        { name: "src", kind: "literal", value: "https://a.test/i.png" },
        { name: "alt", kind: "literal", value: "" },
        { name: "width", kind: "literal", value: "560" },
      ],
    },
    { id: "0.0.4#c", kind: "code", childIds: [], reason: "a .map() call" },
    {
      id: "0.0.5#rich",
      kind: "element",
      tag: "Text",
      childIds: ["0.0.5.0#a", "0.0.5.1#b"],
    },
    { id: "0.0.5.0#a", kind: "text", value: "Hi ", childIds: [] },
    { id: "0.0.5.1#b", kind: "ref", childIds: [] },
  ],
};

type Lock = ComponentProps<typeof CanvasInspector>["lock"];

/** Runs each queued builder against the tree with the selection given, like the hook. */
function mount(
  selectedId: string | null,
  lock: Lock = null,
  applied: () => boolean = () => true
) {
  const edits: CanvasEdit[] = [];
  const structural: boolean[] = [];
  const edit = vi.fn((build: EditBuilder, options?: EditOptions) => {
    const e = build({ targetId: selectedId, tree });
    if (e) {
      edits.push(e);
      structural.push(options?.structural === true);
    }
    return Promise.resolve(e !== null && applied());
  });
  const onOpenCode = vi.fn();
  const element = (locked: Lock) => (
    <CanvasInspector
      edit={edit}
      lock={locked}
      onOpenCode={onOpenCode}
      opError={null}
      selectedId={selectedId}
      tree={tree}
    />
  );
  const view = render(element(lock));
  const rerender = (next: Lock) => view.rerender(element(next));
  return { edits, structural, onOpenCode, edit, rerender };
}

/** The test tree with these props on the first `<Text>`. */
const textWith = (props: CanvasNode["props"]): CanvasTree => ({
  ...tree,
  nodes: tree.nodes.map((n) => (n.id === "0.0.1#t" ? { ...n, props } : n)),
});

const commitInput = (label: string, value: string) => {
  const input = screen.getByLabelText(label);
  fireEvent.change(input, { target: { value } });
  fireEvent.blur(input);
};

/** A closed accordion panel is unmounted: open a group before reaching into it. */
const openGroup = (name: string) => {
  fireEvent.click(screen.getByRole("button", { name }));
  return screen.getByRole("region", { name });
};

const field = (label: string) =>
  screen.getByLabelText(label) as HTMLInputElement;

/** A `<CanvasInspector>` over one tree node with these props, and what it sends. */
function mountWith(props: CanvasNode["props"]) {
  const edits: CanvasEdit[] = [];
  const styled = textWith(props);
  const edit = vi.fn((build: EditBuilder) => {
    const e = build({ targetId: "0.0.1#t", tree: styled });
    if (e) {
      edits.push(e);
    }
    return Promise.resolve(e !== null);
  });
  const view = render(
    <CanvasInspector
      edit={edit}
      onOpenCode={vi.fn()}
      opError={null}
      selectedId="0.0.1#t"
      tree={styled}
    />
  );
  /** The tree after an edit landed. */
  const update = (next: CanvasNode["props"]) =>
    view.rerender(
      <CanvasInspector
        edit={edit}
        onOpenCode={vi.fn()}
        opError={null}
        selectedId="0.0.1#t"
        tree={textWith(next)}
      />
    );
  return { edits, update };
}

const inline = (
  ...entries: [string, unknown][]
): NonNullable<CanvasNode["props"]> => [
  {
    name: "style",
    kind: "style",
    entries: entries.map(([key, value]) => ({ key, kind: "literal", value })),
  },
];
const classes = (value: string): NonNullable<CanvasNode["props"]> => [
  { name: "className", kind: "literal", value },
];
const styleOps = (edits: CanvasEdit[]) =>
  edits.flatMap((e) =>
    (e.ops as { key: string; value: string }[]).map((o) => [o.key, o.value])
  );

// The Weight select needs these, which jsdom lacks.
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

/** A `<Row>` of columns with these widths (`null`: none written). */
const rowOf = (...widths: (string | null)[]): CanvasTree => ({
  ...tree,
  nodes: [
    { id: "0#r", kind: "element", tag: "Html", childIds: ["0.0#row"] },
    {
      id: "0.0#row",
      kind: "element",
      tag: "Row",
      childIds: widths.map((_width, i) => `0.0.${i}#c`),
    },
    ...widths.map((width, i) => ({
      id: `0.0.${i}#c`,
      kind: "element",
      tag: "Column",
      childIds: [],
      props: width === null ? [] : inline(["width", width]),
    })),
  ],
});

describe("CanvasInspector", () => {
  it("with nothing selected, asks for a selection", () => {
    mount(null);
    expect(
      screen.getByText("Select a block in the canvas to edit it.")
    ).toBeTruthy();
  });

  it("Text: sends setText with the selected id on blur", () => {
    const { edits } = mount("0.0.1#t");
    commitInput("Text", "Hello there");
    expect(edits).toEqual([
      { ops: [{ op: "setText", id: "0.0.1#t", text: "Hello there" }] },
    ]);
  });

  it("Heading: Enter sends setText; Shift+Enter doesn't", () => {
    const { edits } = mount("0.0.0#h");
    const box = screen.getByLabelText("Text");
    fireEvent.change(box, { target: { value: "New title" } });
    fireEvent.keyDown(box, { key: "Enter", shiftKey: true });
    expect(edits).toHaveLength(0);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(edits).toEqual([
      { ops: [{ op: "setText", id: "0.0.0#h", text: "New title" }] },
    ]);
  });

  it("a block with formatting or variables gets Edit text and no locked plain field", () => {
    const onEditText = vi.fn();
    render(
      <CanvasInspector
        edit={vi.fn()}
        onEditText={onEditText}
        onOpenCode={vi.fn()}
        opError={null}
        selectedId="0.0.5#rich"
        tree={tree}
      />
    );
    expect(screen.queryByLabelText("Text")).toBeNull();
    expect(screen.queryByText(/formatting or variables/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Edit text" }));
    expect(onEditText).toHaveBeenCalledTimes(1);
  });

  it("a block with plain text keeps its plain field beside Edit text", () => {
    render(
      <CanvasInspector
        edit={vi.fn()}
        onEditText={vi.fn()}
        onOpenCode={vi.fn()}
        opError={null}
        selectedId="0.0.1#t"
        tree={tree}
      />
    );
    expect(screen.getByLabelText("Text")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit text" })).toBeTruthy();
  });

  it("shows the read's reason when it refused the block, and waits while an edit is open", () => {
    const { rerender } = render(
      <CanvasInspector
        edit={vi.fn()}
        inlineRefusal={{
          ids: ["0.0.5.0#a", "0.0.5#rich"],
          reason: "contains <Img>",
        }}
        onEditText={vi.fn()}
        onOpenCode={vi.fn()}
        opError={null}
        selectedId="0.0.5#rich"
        tree={tree}
      />
    );
    expect(
      screen.getByText(
        "This block can't be edited as rich text (contains <Img>); edit it in the Code view."
      )
    ).toBeTruthy();
    rerender(
      <CanvasInspector
        edit={vi.fn()}
        onEditText={vi.fn()}
        onOpenCode={vi.fn()}
        opError={null}
        selectedId="0.0.5#rich"
        textEditing
        tree={tree}
      />
    );
    expect(
      (screen.getByRole("button", { name: "Edit text" }) as HTMLButtonElement)
        .disabled
    ).toBe(true);
  });

  it("Button: label sends setText and link sends setProp href", () => {
    const { edits } = mount("0.0.2#btn");
    commitInput("Label", "Buy now");
    commitInput("Link", "https://b.test");
    expect(edits).toEqual([
      { ops: [{ op: "setText", id: "0.0.2#btn", text: "Buy now" }] },
      {
        ops: [
          {
            op: "setProp",
            id: "0.0.2#btn",
            name: "href",
            value: "https://b.test",
          },
        ],
      },
    ]);
  });

  it("Image: src, alt and width each send setProp", () => {
    const { edits } = mount("0.0.3#img");
    commitInput("Source URL", "https://c.test/x.png");
    commitInput("Alt text", "Logo");
    commitInput("Width", "320");
    expect(edits.map((e) => e.ops[0])).toEqual([
      {
        op: "setProp",
        id: "0.0.3#img",
        name: "src",
        value: "https://c.test/x.png",
      },
      { op: "setProp", id: "0.0.3#img", name: "alt", value: "Logo" },
      { op: "setProp", id: "0.0.3#img", name: "width", value: "320" },
    ]);
  });

  it("an unchanged field sends nothing", () => {
    const { edits } = mount("0.0.2#btn");
    fireEvent.blur(screen.getByLabelText("Link"));
    fireEvent.blur(screen.getByLabelText("Label"));
    expect(edits).toHaveLength(0);
  });

  it("align, padding, font size and both colours send setStyle", () => {
    const { edits } = mount("0.0.0#h");
    fireEvent.click(screen.getByRole("button", { name: "Align left" }));
    fireEvent.click(screen.getByRole("button", { name: "Align center" }));
    fireEvent.click(screen.getByRole("button", { name: "Align right" }));
    expect(field("Padding").value).toBe("12px");
    commitInput("Padding", "24");
    commitInput("Font size", "18");
    const color = screen.getByLabelText("Text colour");
    fireEvent.input(color, { target: { value: "#112233" } });
    fireEvent.change(color, { target: { value: "#112233" } });
    openGroup("Background");
    fireEvent.change(screen.getByLabelText("Background colour"), {
      target: { value: "#ffeedd" },
    });
    expect(edits.map((e) => e.ops[0])).toEqual([
      { op: "setStyle", id: "0.0.0#h", key: "textAlign", value: "left" },
      { op: "setStyle", id: "0.0.0#h", key: "textAlign", value: "center" },
      { op: "setStyle", id: "0.0.0#h", key: "textAlign", value: "right" },
      { op: "setStyle", id: "0.0.0#h", key: "padding", value: "24px" },
      { op: "setStyle", id: "0.0.0#h", key: "fontSize", value: "18px" },
      { op: "setStyle", id: "0.0.0#h", key: "color", value: "#112233" },
      {
        op: "setStyle",
        id: "0.0.0#h",
        key: "backgroundColor",
        value: "#ffeedd",
      },
    ]);
  });

  it("move up and move down send move within the parent and follow the block", () => {
    const { edits } = mount("0.0.1#t");
    fireEvent.click(screen.getByRole("button", { name: "Move up" }));
    fireEvent.click(screen.getByRole("button", { name: "Move down" }));
    expect(edits).toEqual([
      {
        ops: [{ op: "move", id: "0.0.1#t", parentId: "0.0#b", index: 0 }],
        select: { kind: "path", path: "0.0.0" },
      },
      {
        ops: [{ op: "move", id: "0.0.1#t", parentId: "0.0#b", index: 2 }],
        select: { kind: "path", path: "0.0.2" },
      },
    ]);
  });

  it("move up is disabled for the first block", () => {
    mount("0.0.0#h");
    expect(
      (screen.getByRole("button", { name: "Move up" }) as HTMLButtonElement)
        .disabled
    ).toBe(true);
  });

  it("delete sends remove and clears the selection", () => {
    const { edits } = mount("0.0.1#t");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(edits).toEqual([
      { ops: [{ op: "remove", id: "0.0.1#t" }], select: { kind: "clear" } },
    ]);
  });

  it.each([
    ["Text", { palette: "Text" }],
    ["Heading", { palette: "Heading" }],
    ["Button", { palette: "Button" }],
    ["Image", { palette: "Image" }],
    ["Divider", { palette: "Divider" }],
    ["Section", { palette: "Section" }],
    ["2 columns", { palette: "Columns", count: 2 }],
    ["3 columns", { palette: "Columns", count: 3 }],
    ["4 columns", { palette: "Columns", count: 4 }],
  ])(
    "Insert below > %s sends insert at index + 1 and selects it",
    async (label, node) => {
      const { edits } = mount("0.0.1#t");
      const user = userEvent.setup();
      await user.click(screen.getByRole("button", { name: "Insert below" }));
      await user.click(await screen.findByRole("menuitem", { name: label }));
      expect(edits).toEqual([
        {
          ops: [{ op: "insert", parentId: "0.0#b", index: 2, node }],
          select: { kind: "path", path: "0.0.2" },
        },
      ]);
    }
  );

  it("a code node shows Edit in Code instead of controls", () => {
    const { onOpenCode } = mount("0.0.4#c");
    expect(screen.queryByLabelText("Text")).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    expect(screen.getByText(/a \.map\(\) call/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Edit in Code" }));
    expect(onOpenCode).toHaveBeenCalledTimes(1);
  });

  it("Enter then blur sends one setText, not two", () => {
    const { edits } = mount("0.0.0#h");
    const box = screen.getByLabelText("Text");
    fireEvent.change(box, { target: { value: "New title" } });
    fireEvent.keyDown(box, { key: "Enter" });
    fireEvent.blur(box);
    expect(edits).toHaveLength(1);
  });

  it("a value that isn't applied can be committed again: Enter is refused, then blur sends it", async () => {
    let applied = false;
    const { edits } = mount("0.0.0#h", null, () => applied);
    const box = screen.getByLabelText("Text") as HTMLTextAreaElement;
    box.focus();
    fireEvent.change(box, { target: { value: "New title" } });
    fireEvent.keyDown(box, { key: "Enter" });
    await act(async () => undefined);
    // Refused while the field has focus: the typing stays.
    expect(box.value).toBe("New title");
    applied = true;
    fireEvent.blur(box);
    expect(edits).toHaveLength(2);
  });

  it("a value that isn't applied leaves an unfocused field: it shows the tree's value again", async () => {
    const { edits } = mount("0.0.0#h", null, () => false);
    const box = screen.getByLabelText("Text") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "Never applied" } });
    fireEvent.blur(box);
    expect(edits).toHaveLength(1);
    await waitFor(() => expect(box.value).toBe("Welcome"));
  });

  it("keeps the person's typing and focus when an edit changes the block's id", () => {
    const edit = vi.fn();
    const props = { edit, onOpenCode: vi.fn(), opError: null };
    const view = render(
      <CanvasInspector {...props} selectedId="0.0.0#h" tree={tree} />
    );
    const size = field("Font size");
    size.focus();
    fireEvent.change(size, { target: { value: "2" } });
    // An earlier edit's tree refetch lands: same block, new id, new padding.
    const renamed: CanvasTree = {
      ...tree,
      nodes: tree.nodes.map((n) =>
        n.id === "0.0.0#h"
          ? {
              ...n,
              id: "0.0.0#h2",
              props: [
                {
                  name: "style",
                  kind: "style",
                  entries: [{ key: "padding", kind: "literal", value: "20px" }],
                },
              ],
            }
          : n
      ),
    };
    view.rerender(
      <CanvasInspector {...props} selectedId="0.0.0#h2" tree={renamed} />
    );
    expect(field("Font size")).toBe(size);
    expect(size.value).toBe("2");
    expect(document.activeElement).toBe(size);
    // A field without focus shows the tree's new value.
    expect(field("Padding").value).toBe("20px");
  });

  it("shows an unset colour as Not set, not black", () => {
    mount("0.0.0#h");
    const swatch = screen.getByLabelText("Text colour");
    expect(swatch.parentElement?.textContent).toBe("Not set");
    expect(field("Font size").placeholder).toBe("Not set");
  });

  it("reads styles written as Tailwind classes back from className", () => {
    const styled: CanvasTree = {
      ...tree,
      nodes: tree.nodes.map((n) =>
        n.id === "0.0.1#t"
          ? {
              ...n,
              props: [
                {
                  name: "className",
                  kind: "literal",
                  value: "md:p-2 p-[16px] text-lg text-[#ff0000] bg-blue-500",
                },
              ],
            }
          : n
      ),
    };
    render(
      <CanvasInspector
        edit={vi.fn()}
        onOpenCode={vi.fn()}
        opError={null}
        selectedId="0.0.1#t"
        tree={styled}
      />
    );
    expect(field("Padding").value).toBe("16px");
    // A named token has no value here: it is the placeholder.
    const size = field("Font size");
    expect(size.value).toBe("");
    expect(size.placeholder).toBe("text-lg");
    expect(
      screen.getByLabelText("Text colour").parentElement?.textContent
    ).toBe("#ff0000");
    expect(
      (screen.getByLabelText("Text colour") as HTMLInputElement).value
    ).toBe("#ff0000");
    openGroup("Background");
    expect(
      screen.getByLabelText("Background colour").parentElement?.textContent
    ).toBe("bg-blue-500");
  });

  it("a style written as code disables its field and says so", () => {
    render(
      <CanvasInspector
        edit={vi.fn()}
        onOpenCode={vi.fn()}
        opError={null}
        selectedId="0.0.1#t"
        tree={textWith([
          {
            name: "style",
            kind: "style",
            entries: [
              { key: "padding", kind: "ref" },
              { key: "color", kind: "code" },
            ],
          },
        ])}
      />
    );
    const padding = screen.getByLabelText("Padding");
    expect(padding.matches(":disabled")).toBe(true);
    expect(screen.getByLabelText("Text colour").matches(":disabled")).toBe(
      true
    );
    expect(screen.getAllByText("Set in code")).toHaveLength(2);
    expect(screen.getByLabelText("Font size").matches(":disabled")).toBe(false);
  });

  it("reads the token the next write would change: the last one that sets the property", () => {
    render(
      <CanvasInspector
        edit={vi.fn()}
        onOpenCode={vi.fn()}
        opError={null}
        selectedId="0.0.1#t"
        tree={textWith([
          { name: "className", kind: "literal", value: "p-[4px] p-[16px]" },
        ])}
      />
    );
    expect(field("Padding").value).toBe("16px");
  });

  it("opens Typography and Spacing, and leaves Background, Border and Size closed", () => {
    mountWith([]);
    expect(screen.getByRole("region", { name: "Typography" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Spacing" })).toBeTruthy();
    for (const name of ["Background", "Border", "Size"]) {
      expect(screen.queryByRole("region", { name })).toBeNull();
      expect(screen.getByRole("button", { name })).toBeTruthy();
    }
  });

  it.each([
    ["24", "24px"],
    ["-4", "-4px"],
    ["1.5em", "1.5em"],
    ["2rem", "2rem"],
    ["50%", "50%"],
    ["auto", "auto"],
  ])("a length typed as %s is written as %s", (typed, written) => {
    const { edits } = mountWith([]);
    commitInput("Font size", typed);
    expect(styleOps(edits)).toEqual([["fontSize", written]]);
  });

  it("a length that isn't one, or an empty field, sends nothing and shows the tree's value again", async () => {
    const { edits } = mountWith(inline(["padding", "8px"]));
    for (const typed of ["wide", "12 px", "calc(1px)", ""]) {
      commitInput("Padding", typed);
      await waitFor(() => expect(field("Padding").value).toBe("8px"));
    }
    expect(edits).toHaveLength(0);
  });

  it("a line height typed as a bare number stays unitless", () => {
    const { edits } = mountWith([]);
    commitInput("Line height", "1.5");
    expect(styleOps(edits)).toEqual([["lineHeight", "1.5"]]);
  });

  it("a number written as the tree's value sends nothing on focus and blur", () => {
    const { edits } = mountWith(inline(["padding", 12]));
    expect(field("Padding").value).toBe("12");
    fireEvent.focus(field("Padding"));
    fireEvent.blur(field("Padding"));
    expect(edits).toHaveLength(0);
  });

  it("a side set inline shows with its unit", () => {
    mountWith(inline(["paddingTop", "8px"]));
    expect(field("Padding top").value).toBe("8px");
  });

  it.each([
    [
      "an inline value",
      inline(["padding", "8px"]),
      inline(["padding", "24px"]),
    ],
    ["a class token", classes("p-[4px]"), classes("p-[24px]")],
  ])(
    "a bare number over %s: Enter, the tree catching up, then blur send one edit",
    async (_name, before, after) => {
      const { edits, update } = mountWith(before);
      const input = field("Padding");
      input.focus();
      fireEvent.change(input, { target: { value: "24" } });
      fireEvent.keyDown(input, { key: "Enter" });
      await act(async () => undefined);
      update(after);
      fireEvent.blur(input);
      expect(styleOps(edits)).toEqual([["padding", "24px"]]);
    }
  );

  it("Split sides shows four fields, each writing its own side", () => {
    const { edits } = mountWith(inline(["padding", "8px"]));
    expect(screen.queryByLabelText("Padding left")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "Split sides: padding" })
    );
    expect(screen.queryByLabelText("Padding")).toBeNull();
    for (const side of ["top", "right", "bottom", "left"]) {
      // An unset side shows what the shorthand gives it.
      expect(field(`Padding ${side}`).placeholder).toBe("8px");
    }
    commitInput("Padding left", "4");
    expect(styleOps(edits)).toEqual([["paddingLeft", "4px"]]);
  });

  it("margin splits on its own, and starts split when a side is set", () => {
    const { edits } = mountWith(classes("mt-4 p-6"));
    expect(field("Margin top").placeholder).toBe("mt-4");
    expect(field("Margin left").placeholder).toBe("Not set");
    expect(field("Padding").placeholder).toBe("p-6");
    commitInput("Margin bottom", "2");
    fireEvent.click(
      screen.getByRole("button", { name: "Split sides: margin" })
    );
    commitInput("Margin", "16");
    expect(styleOps(edits)).toEqual([
      ["marginBottom", "2px"],
      ["margin", "16px"],
    ]);
  });

  const splitToggle = (box: "padding" | "margin") =>
    screen.getByRole("button", { name: `Split sides: ${box}` });

  it.each(["padding", "margin"] as const)(
    "a %s side set from elsewhere splits the box and shows it",
    (box) => {
      const title = box === "padding" ? "Padding" : "Margin";
      const { update } = mountWith(inline([box, "8px"]));
      expect(screen.queryByLabelText(`${title} top`)).toBeNull();
      update(inline([box, "8px"], [`${box}Top`, "24px"]));
      expect(screen.queryByLabelText(title)).toBeNull();
      expect(field(`${title} top`).value).toBe("24px");
      for (const side of ["right", "bottom", "left"]) {
        expect(field(`${title} ${side}`).placeholder).toBe("8px");
      }
    }
  );

  it("with focus in the one field, a side set from elsewhere leaves it, also once it blurs", () => {
    const { update } = mountWith(inline(["padding", "8px"]));
    const input = field("Padding");
    act(() => input.focus());
    const next = inline(["padding", "8px"], ["paddingTop", "24px"]);
    update(next);
    expect(field("Padding")).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(screen.queryByLabelText("Padding top")).toBeNull();
    act(() => input.blur());
    update(next);
    expect(screen.queryByLabelText("Padding top")).toBeNull();
  });

  it("split turned off by hand stays off after another edit of the same side", () => {
    const { update } = mountWith(inline(["padding", "8px"]));
    update(inline(["padding", "8px"], ["paddingTop", "24px"]));
    fireEvent.click(splitToggle("padding"));
    expect(field("Padding").value).toBe("8px");
    update(inline(["padding", "8px"], ["paddingTop", "30px"]));
    expect(screen.queryByLabelText("Padding top")).toBeNull();
    // A side that wasn't set before splits it again.
    update(
      inline(["padding", "8px"], ["paddingTop", "30px"], ["paddingLeft", "2px"])
    );
    expect(field("Padding left").value).toBe("2px");
  });

  it.each([
    ["Regular", "400"],
    ["Medium", "500"],
    ["Semibold", "600"],
    ["Bold", "700"],
  ])("Weight %s writes %s", async (name, value) => {
    const { edits } = mountWith([]);
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: "Weight" }));
    await user.click(await screen.findByRole("option", { name }));
    expect(styleOps(edits)).toEqual([["fontWeight", value]]);
  });

  it.each([
    ["nothing", "Not set", []],
    ["a weight it lists", "Semibold", inline(["fontWeight", "600"])],
    ["a number it lists", "Bold", inline(["fontWeight", 700])],
    ["a weight it doesn't list", "bold", inline(["fontWeight", "bold"])],
    ["a named class", "font-bold", classes("font-bold")],
  ])("Weight reading %s shows %s", (_name, shown, props) => {
    mountWith(props);
    expect(screen.getByRole("combobox", { name: "Weight" }).textContent).toBe(
      shown
    );
  });

  it("a Weight written as code is disabled and says so", () => {
    mountWith([
      {
        name: "style",
        kind: "style",
        entries: [{ key: "fontWeight", kind: "ref" }],
      },
    ]);
    expect(
      screen.getByRole("combobox", { name: "Weight" }).matches(":disabled")
    ).toBe(true);
    expect(screen.getByText("Set in code")).toBeTruthy();
  });

  it("Background, Border colour and Radius write their keys", () => {
    const { edits } = mountWith([]);
    openGroup("Background");
    openGroup("Border");
    fireEvent.change(screen.getByLabelText("Background colour"), {
      target: { value: "#102030" },
    });
    fireEvent.change(screen.getByLabelText("Border colour"), {
      target: { value: "#405060" },
    });
    commitInput("Radius", "6");
    expect(styleOps(edits)).toEqual([
      ["backgroundColor", "#102030"],
      ["borderColor", "#405060"],
      ["borderRadius", "6px"],
    ]);
  });

  it("a border width on a block with no border style also writes a solid one, in one edit", () => {
    const { edits } = mountWith([]);
    openGroup("Border");
    commitInput("Border width", "2");
    expect(edits).toEqual([
      {
        ops: [
          {
            op: "setStyle",
            id: "0.0.1#t",
            key: "borderWidth",
            value: "2px",
          },
          {
            op: "setStyle",
            id: "0.0.1#t",
            key: "borderStyle",
            value: "solid",
          },
        ],
      },
    ]);
  });

  it.each([
    ["an inline border style", inline(["borderStyle", "dotted"])],
    ["a border style class", classes("border border-dashed")],
    ["border-none", classes("border-none p-4")],
  ])("a border width beside %s writes the width only", (_name, props) => {
    const { edits } = mountWith(props);
    openGroup("Border");
    commitInput("Border width", "2");
    expect(styleOps(edits)).toEqual([["borderWidth", "2px"]]);
  });

  it("a variant's border style class doesn't count as the block's", () => {
    const { edits } = mountWith(classes("md:border-dashed"));
    openGroup("Border");
    commitInput("Border width", "2");
    expect(styleOps(edits)).toEqual([
      ["borderWidth", "2px"],
      ["borderStyle", "solid"],
    ]);
  });

  it("Size writes width and max width", () => {
    const { edits } = mountWith([]);
    openGroup("Size");
    commitInput("Width", "100%");
    commitInput("Max width", "400");
    expect(styleOps(edits)).toEqual([
      ["width", "100%"],
      ["maxWidth", "400px"],
    ]);
  });

  it("an image's width stays in Image: Size has Max width only", () => {
    mount("0.0.3#img");
    const size = openGroup("Size");
    expect(within(size).queryByLabelText("Width")).toBeNull();
    expect(within(size).getByLabelText("Max width")).toBeTruthy();
    expect(screen.getByLabelText("Width")).toBeTruthy();
  });

  it.each([
    ["Tailwind", { kind: "element", tag: "Tailwind" }],
    ["Preview", { kind: "element", tag: "Preview" }],
    ["Head", { kind: "element", tag: "Head" }],
    ["a fragment", { kind: "element", tag: "", origin: "fragment" }],
    ["a library component", { kind: "libraryComponent", tag: "Card" }],
  ])("%s has no style groups", (_name, shape) => {
    render(
      <CanvasInspector
        edit={vi.fn()}
        onOpenCode={vi.fn()}
        opError={null}
        selectedId="0.0.1#t"
        tree={{
          ...tree,
          nodes: tree.nodes.map((n) =>
            n.id === "0.0.1#t" ? { ...n, ...shape } : n
          ),
        }}
      />
    );
    for (const name of [
      "Typography",
      "Spacing",
      "Background",
      "Border",
      "Size",
    ]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(screen.queryByRole("button", { name: "Align center" })).toBeNull();
    expect(
      screen.queryByText("Styles of this component live in its own file") !==
        null
    ).toBe(shape.kind === "libraryComponent");
    expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
  });

  /** `<Container>` holding a `<Row>` of one `<Column>` with an image and a button. */
  const columns: CanvasTree = {
    ...tree,
    nodes: [
      { id: "0#r", kind: "element", tag: "Html", childIds: ["0.0#b"] },
      {
        id: "0.0#b",
        kind: "element",
        tag: "Container",
        childIds: ["0.0.0#row", "0.0.1#img", "0.0.2#f"],
      },
      {
        id: "0.0.0#row",
        kind: "element",
        tag: "Row",
        childIds: ["0.0.0.0#col"],
      },
      {
        id: "0.0.0.0#col",
        kind: "element",
        tag: "Column",
        childIds: ["0.0.0.0.0#in", "0.0.0.0.1#btn"],
      },
      { id: "0.0.0.0.0#in", kind: "element", tag: "Img", childIds: [] },
      { id: "0.0.0.0.1#btn", kind: "element", tag: "Button", childIds: [] },
      { id: "0.0.1#img", kind: "element", tag: "Img", childIds: [] },
      {
        id: "0.0.2#f",
        kind: "element",
        tag: "",
        origin: "fragment",
        childIds: ["0.0.2.0#fb"],
      },
      { id: "0.0.2.0#fb", kind: "element", tag: "Button", childIds: [] },
    ],
  };

  function alignCenter(selectedId: string) {
    const edits: CanvasEdit[] = [];
    render(
      <CanvasInspector
        edit={(build) => {
          const e = build({ targetId: selectedId, tree: columns });
          if (e) {
            edits.push(e);
          }
          return Promise.resolve(e !== null);
        }}
        onOpenCode={vi.fn()}
        opError={null}
        selectedId={selectedId}
        tree={columns}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Align center" }));
    return edits;
  }
  const centreText = (id: string) => ({
    op: "setStyle",
    id,
    key: "textAlign",
    value: "center",
  });
  const centreImage = (id: string) => [
    { op: "setStyle", id, key: "marginLeft", value: "auto" },
    { op: "setStyle", id, key: "marginRight", value: "auto" },
  ];
  const centreColumn = {
    op: "setProp",
    id: "0.0.0.0#col",
    name: "align",
    value: "center",
  };

  it.each([
    [
      "a Button writes on its parent",
      "0.0.0.0.1#btn",
      [centreText("0.0.0.0#col")],
    ],
    ["a Column writes its align prop", "0.0.0.0#col", [centreColumn]],
    [
      "an Img in a Column writes its margins and the Column's align",
      "0.0.0.0.0#in",
      [...centreImage("0.0.0.0.0#in"), centreColumn],
    ],
    [
      "an Img elsewhere writes its margins only",
      "0.0.1#img",
      centreImage("0.0.1#img"),
    ],
    ["a Row writes on itself", "0.0.0#row", [centreText("0.0.0#row")]],
  ])("Align center: %s, in one edit", (_name, selected, ops) => {
    expect(alignCenter(selected)).toEqual([{ ops }]);
  });

  it("presses what the tree says, and pressing it again sends nothing", () => {
    const { edits } = mountWith(classes("text-center"));
    const center = screen.getByRole("button", { name: "Align center" });
    expect(center.getAttribute("aria-pressed")).toBe("true");
    expect(
      screen
        .getByRole("button", { name: "Align left" })
        .getAttribute("aria-pressed")
    ).toBe("false");
    fireEvent.click(center);
    expect(edits).toHaveLength(0);
  });

  it("says a Button moves everything beside it, and nothing under a Text's align", () => {
    mount("0.0.2#btn");
    expect(
      screen.getByText("Aligns everything in this container.")
    ).toBeTruthy();
    cleanup();
    mount("0.0.1#t");
    expect(screen.queryByText(/Aligns everything/)).toBeNull();
  });

  it("a Button in a fragment can't be aligned, and says why", () => {
    const edits = alignCenter("0.0.2.0#fb");
    expect(edits).toEqual([]);
    // A toggle in a group stays reachable when disabled, and ignores presses.
    expect(
      screen
        .getByRole("button", { name: "Align center" })
        .getAttribute("aria-disabled")
    ).toBe("true");
    expect(
      screen.getByText("This button's container can't be aligned here.")
    ).toBeTruthy();
  });

  it("the root block has no alignment", () => {
    mount("0#r");
    expect(screen.queryByRole("button", { name: "Align center" })).toBeNull();
  });

  function mountRow(row: CanvasTree, selectedId = "0.0#row") {
    const edits: CanvasEdit[] = [];
    const structural: boolean[] = [];
    render(
      <CanvasInspector
        edit={(build, options) => {
          const e = build({ targetId: selectedId, tree: row });
          if (e) {
            edits.push(e);
            structural.push(options?.structural === true);
          }
          return Promise.resolve(e !== null);
        }}
        onOpenCode={vi.fn()}
        opError={null}
        selectedId={selectedId}
        tree={row}
      />
    );
    return { edits, structural };
  }
  const setColumns = (...widths: number[]) => ({
    ops: [{ op: "setColumns", id: "0.0#row", widths }],
    select: { kind: "path", path: "0.0" },
  });
  const pressed = (name: string) =>
    screen.getByRole("button", { name }).getAttribute("aria-pressed");

  it.each([
    ["1 column", [100]],
    ["3 columns", [33, 33, 34]],
    ["4 columns", [25, 25, 25, 25]],
  ])(
    "%s splits the Row's width equally, as one structural edit",
    (name, widths) => {
      const { edits, structural } = mountRow(rowOf("70%", "30%"));
      expect(pressed("2 columns")).toBe("true");
      fireEvent.click(screen.getByRole("button", { name }));
      expect(edits).toEqual([setColumns(...widths)]);
      expect(structural).toEqual([true]);
    }
  );

  it("shows each Column's width, and one typed width comes off its neighbour", () => {
    const { edits } = mountRow(rowOf("50%", "50%"));
    expect(field("Column 1 width").value).toBe("50%");
    commitInput("Column 1 width", "60");
    expect(edits).toEqual([setColumns(60, 40)]);
  });

  it("the last column's width comes off the one before it", () => {
    const { edits } = mountRow(rowOf("20%", "30%", "50%"));
    commitInput("Column 3 width", "60%");
    expect(edits).toEqual([setColumns(20, 20, 60)]);
  });

  it("a selected Column shows and edits its Row's columns, and stays selected", () => {
    const { edits } = mountRow(rowOf("50%", "50%"), "0.0.1#c");
    commitInput("Column 2 width", "70");
    expect(edits).toEqual([
      { ...setColumns(30, 70), select: { kind: "path", path: "0.0.1" } },
    ]);
  });

  it("a count change from a selected Column selects the Row, which may lose it", () => {
    const { edits } = mountRow(rowOf("50%", "50%"), "0.0.1#c");
    fireEvent.click(screen.getByRole("button", { name: "1 column" }));
    expect(edits).toEqual([setColumns(100)]);
  });

  it("shows equal widths as placeholders unless every Column has a percentage", () => {
    const { edits } = mountRow(rowOf("70%", null, "200px"));
    for (const [n, width] of [
      [1, "33%"],
      [2, "33%"],
      [3, "34%"],
    ] as const) {
      expect(field(`Column ${n} width`).value).toBe("");
      expect(field(`Column ${n} width`).placeholder).toBe(width);
    }
    commitInput("Column 1 width", "50");
    expect(edits).toEqual([setColumns(50, 16, 34)]);
  });

  it.each(["0", "100", "half", "12.5", "50"])(
    "a width of %s sends nothing and the field shows the tree's width",
    async (typed) => {
      const { edits } = mountRow(rowOf("50%", "50%"));
      commitInput("Column 1 width", typed);
      await waitFor(() => expect(field("Column 1 width").value).toBe("50%"));
      expect(edits).toEqual([]);
    }
  );

  it("a width may leave its neighbour as little as 1%", () => {
    const { edits } = mountRow(rowOf("50%", "50%"));
    commitInput("Column 1 width", "99");
    expect(edits).toEqual([setColumns(99, 1)]);
  });

  it("pressing the current count sends nothing, and other blocks have no Columns", () => {
    const { edits } = mountRow(rowOf("50%", "50%"));
    fireEvent.click(screen.getByRole("button", { name: "2 columns" }));
    expect(edits).toEqual([]);
    cleanup();
    mount("0.0.1#t");
    expect(screen.queryByRole("region", { name: "Columns" })).toBeNull();
  });

  it("marks move, delete and insert as structural, and field edits not", async () => {
    const user = userEvent.setup();
    const { structural } = mount("0.0.1#t");
    fireEvent.click(screen.getByRole("button", { name: "Align center" }));
    commitInput("Text", "Changed");
    fireEvent.click(screen.getByRole("button", { name: "Move down" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Insert below" }));
    await user.click(await screen.findByRole("menuitem", { name: "Text" }));
    expect(structural).toEqual([false, false, true, true, true]);
  });

  it("closes the insert menu at once while the edit is still in flight", async () => {
    const user = userEvent.setup();
    const edit = vi.fn(() => new Promise<boolean>(() => undefined));
    render(
      <CanvasInspector
        edit={edit}
        onOpenCode={vi.fn()}
        opError={null}
        selectedId="0.0.1#t"
        tree={tree}
      />
    );
    await user.click(screen.getByRole("button", { name: "Insert below" }));
    await user.click(await screen.findByRole("menuitem", { name: "Text" }));
    expect(edit).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menuitem", { name: "Text" })).toBeNull();
  });

  it.each([
    ["applying", "Applying the change..."],
    ["text", "Finish the text edit to use these controls."],
    ["refused", "Fix the text or press Esc, then try again."],
  ] as const)(
    "a %s lock disables every edit and action control and says why",
    (lock, copy) => {
      const { rerender } = mount("0.0.2#btn");
      openGroup("Background");
      rerender(lock);
      expect(screen.getByRole("status").textContent).toBe(copy);
      const controls = [
        screen.getByLabelText("Label"),
        screen.getByLabelText("Link"),
        screen.getByLabelText("Padding"),
        screen.getByLabelText("Font size"),
        screen.getByLabelText("Text colour"),
        screen.getByLabelText("Background colour"),
        screen.getByRole("combobox", { name: "Weight" }),
        ...[
          "Align left",
          "Align center",
          "Align right",
          "Split sides: padding",
          "Background",
          "Move up",
          "Move down",
          "Insert below",
          "Delete",
        ].map((name) => screen.getByRole("button", { name })),
      ];
      for (const control of controls) {
        expect(control.matches(":disabled")).toBe(true);
      }
    }
  );

  it("enables the controls when nothing is pending", () => {
    mount("0.0.2#btn");
    expect(screen.getByRole("status").textContent).toBe("");
    expect(screen.getByLabelText("Label").matches(":disabled")).toBe(false);
    expect(
      screen.getByRole("button", { name: "Delete" }).matches(":disabled")
    ).toBe(false);
  });
});

/** The test tree with these props on the node `id`. */
const propsOn = (id: string, props: CanvasNode["props"]): CanvasTree => ({
  ...tree,
  nodes: tree.nodes.map((n) => (n.id === id ? { ...n, props } : n)),
});

/**
 * One block whose edits stay in flight until the test settles them, as the
 * hook's queue keeps them until the server answers.
 */
function mountDeferred(props: CanvasNode["props"], selectedId = "0.0.1#t") {
  const edits: CanvasEdit[] = [];
  const settlers: ((applied: boolean) => void)[] = [];
  let current = propsOn(selectedId, props);
  const element = () => (
    <CanvasInspector
      edit={(build) => {
        const e = build({ targetId: selectedId, tree: current });
        if (e) {
          edits.push(e);
        }
        return new Promise<boolean>((resolve) => {
          settlers.push(resolve);
        });
      }}
      onOpenCode={vi.fn()}
      opError={null}
      selectedId={selectedId}
      tree={current}
    />
  );
  const view = render(element());
  return {
    edits,
    /** The tree an edit left arrives. */
    update(next: CanvasNode["props"]) {
      current = propsOn(selectedId, next);
      view.rerender(element());
    },
    settle: (index: number, applied = true) =>
      act(async () => settlers[index]?.(applied)),
  };
}

const type = (input: HTMLInputElement, value: string) =>
  fireEvent.change(input, { target: { value } });
const enter = (input: HTMLInputElement) =>
  fireEvent.keyDown(input, { key: "Enter" });
const focus = (input: HTMLInputElement) => act(() => input.focus());
const blur = (input: HTMLInputElement) => act(() => input.blur());
const press = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));
const isPressed = (name: string) =>
  screen.getByRole("button", { name }).getAttribute("aria-pressed") === "true";
const margins = (left: unknown, right: unknown) =>
  inline(["marginLeft", left], ["marginRight", right]);

describe("a field while edits are in flight", () => {
  it("a focused field nothing was typed into takes the tree's new value, and blur sends nothing", () => {
    const { edits, update } = mountDeferred(
      margins("10px", "10px"),
      "0.0.3#img"
    );
    press("Align center");
    focus(field("Margin left"));
    update(margins("auto", "auto"));
    expect(field("Margin left").value).toBe("auto");
    blur(field("Margin left"));
    expect(edits).toHaveLength(1);
    expect(field("Margin left").value).toBe("auto");
  });

  it("typed text stays when the tree changes under it, and is what gets sent", () => {
    const { edits, update } = mountDeferred(inline(["padding", "8px"]));
    focus(field("Padding"));
    type(field("Padding"), "30");
    update(inline(["padding", "24px"]));
    expect(field("Padding").value).toBe("30");
    blur(field("Padding"));
    expect(styleOps(edits)).toEqual([["padding", "30px"]]);
  });

  it("going back to the tree's value while another is in flight sends both, in order", async () => {
    const { edits, update, settle } = mountDeferred(inline(["padding", "8px"]));
    focus(field("Padding"));
    type(field("Padding"), "24");
    enter(field("Padding"));
    type(field("Padding"), "8");
    blur(field("Padding"));
    expect(styleOps(edits)).toEqual([
      ["padding", "24px"],
      ["padding", "8px"],
    ]);
    update(inline(["padding", "24px"]));
    await settle(0);
    update(inline(["padding", "8px"]));
    await settle(1);
    expect(field("Padding").value).toBe("8px");
    expect(edits).toHaveLength(2);
  });

  it("an older edit failing leaves the newer one's value and doesn't send it again", async () => {
    const { edits, update, settle } = mountDeferred(inline(["padding", "8px"]));
    type(field("Padding"), "24");
    enter(field("Padding"));
    type(field("Padding"), "32");
    enter(field("Padding"));
    await settle(0, false);
    expect(field("Padding").value).toBe("32");
    focus(field("Padding"));
    blur(field("Padding"));
    expect(edits).toHaveLength(2);
    update(inline(["padding", "32px"]));
    await settle(1);
    expect(field("Padding").value).toBe("32px");
  });

  it("the latest edit failing brings the tree's value back, and the same value can be sent again", async () => {
    const { edits, settle } = mountDeferred(inline(["padding", "8px"]));
    commitInput("Padding", "24");
    await settle(0, false);
    expect(field("Padding").value).toBe("8px");
    commitInput("Padding", "24");
    expect(edits).toHaveLength(2);
  });

  it("invalid text, Enter, then leaving a focused field restores the tree's value", () => {
    const { edits } = mountDeferred(inline(["padding", "8px"]));
    focus(field("Padding"));
    type(field("Padding"), "wide");
    enter(field("Padding"));
    blur(field("Padding"));
    expect(field("Padding").value).toBe("8px");
    expect(edits).toHaveLength(0);
  });

  it("a bare 0 is written as 0px", () => {
    const { edits } = mountDeferred([]);
    commitInput("Padding", "0");
    expect(styleOps(edits)).toEqual([["padding", "0px"]]);
  });

  it.each([
    [
      "an alt text that is a space",
      [{ name: "alt", kind: "literal", value: " " }],
      "Alt text",
      "0.0.3#img",
    ],
    [
      "an alt text with a trailing space",
      [{ name: "alt", kind: "literal", value: "Logo " }],
      "Alt text",
      "0.0.3#img",
    ],
    [
      "a padding with a leading space",
      inline(["padding", " 8px"]),
      "Padding",
      "0.0.1#t",
    ],
  ])(
    "%s, focused and left untouched, sends nothing",
    (_name, props, label, id) => {
      const { edits } = mountDeferred(props, id);
      focus(field(label));
      blur(field(label));
      expect(edits).toEqual([]);
    }
  );

  it("Margin stays one field, with what was typed, when an align sets its sides", () => {
    const { edits, update } = mountDeferred([], "0.0.3#img");
    press("Align center");
    focus(field("Margin"));
    type(field("Margin"), "10");
    update(margins("auto", "auto"));
    expect(field("Margin").value).toBe("10");
    expect(screen.queryByLabelText("Margin left")).toBeNull();
    blur(field("Margin"));
    expect(edits.at(-1)?.ops).toEqual([
      { op: "setStyle", id: "0.0.3#img", key: "margin", value: "10px" },
    ]);
  });
});

describe("align and weight while edits are in flight", () => {
  const aligned = (value: string) => inline(["textAlign", value]);

  it("Center then Left sends both in order, and shows the last one asked for", async () => {
    const { edits, update, settle } = mountDeferred(aligned("left"));
    press("Align center");
    expect(isPressed("Align center")).toBe(true);
    press("Align left");
    expect(isPressed("Align left")).toBe(true);
    expect(styleOps(edits)).toEqual([
      ["textAlign", "center"],
      ["textAlign", "left"],
    ]);
    update(aligned("center"));
    await settle(0);
    expect(isPressed("Align left")).toBe(true);
    update(aligned("left"));
    await settle(1);
    expect(isPressed("Align left")).toBe(true);
  });

  it("Center pressed twice before it lands sends one edit", () => {
    const { edits } = mountDeferred(aligned("left"));
    press("Align center");
    press("Align center");
    expect(edits).toHaveLength(1);
  });

  it("a refused align goes back to what the tree says", async () => {
    const { settle } = mountDeferred(aligned("left"));
    press("Align center");
    await settle(0, false);
    expect(isPressed("Align left")).toBe(true);
    expect(isPressed("Align center")).toBe(false);
  });

  it("Weight shows the pick until its edit settles, and two picks go in order", async () => {
    const user = userEvent.setup();
    const weight = () => screen.getByRole("combobox", { name: "Weight" });
    const pick = async (name: string) => {
      await user.click(weight());
      await user.click(await screen.findByRole("option", { name }));
    };
    const { edits, update, settle } = mountDeferred(
      inline(["fontWeight", "400"])
    );
    await pick("Semibold");
    expect(weight().textContent).toBe("Semibold");
    await pick("Regular");
    expect(weight().textContent).toBe("Regular");
    expect(styleOps(edits)).toEqual([
      ["fontWeight", "600"],
      ["fontWeight", "400"],
    ]);
    update(inline(["fontWeight", "600"]));
    await settle(0);
    expect(weight().textContent).toBe("Regular");
    update(inline(["fontWeight", "400"]));
    await settle(1);
    expect(weight().textContent).toBe("Regular");
  });
});

describe("inspector details", () => {
  const swatch = () => screen.getByLabelText("Text colour") as HTMLInputElement;
  const described = (el: Element) =>
    document.getElementById(el.getAttribute("aria-describedby") ?? "")
      ?.textContent;
  const pickColour = (value: string) =>
    fireEvent.change(swatch(), { target: { value } });

  it.each([
    ["set", inline(["color", "#111111"]), "#111111"],
    ["unset", [], "#000000"],
  ])("a refused colour leaves the swatch: %s", async (_name, props, back) => {
    const { settle } = mountDeferred(props);
    pickColour("#ff0000");
    await settle(0, false);
    expect(swatch().value).toBe(back);
  });

  it("an older colour failing leaves the newer pick in the swatch", async () => {
    const { settle } = mountDeferred(inline(["color", "#111111"]));
    pickColour("#ff0000");
    pickColour("#00ff00");
    await settle(0, false);
    expect(swatch().value).toBe("#00ff00");
  });

  it("says what a colour input's value stands for: unset, or set in code", () => {
    mountDeferred([]);
    expect(described(swatch())).toBe("Not set");
    cleanup();
    mountDeferred([
      {
        name: "style",
        kind: "style",
        entries: [{ key: "color", kind: "ref" }],
      },
    ]);
    expect(described(swatch())).toBe("Set in code");
  });

  it.each([
    ["an inline border shorthand", inline(["border", "1px dashed #ccc"])],
    ["a className written as code", [{ name: "className", kind: "ref" }]],
  ])(
    "a border width on a block with %s leaves its style alone",
    (_name, props) => {
      const { edits } = mountDeferred(props);
      openGroup("Border");
      commitInput("Border width", "2");
      expect(styleOps(edits)).toEqual([["borderWidth", "2px"]]);
    }
  );

  it("an Img whose Column's align is code can't be aligned, and says why", () => {
    const image: CanvasTree = {
      ...tree,
      nodes: [
        { id: "0#r", kind: "element", tag: "Html", childIds: ["0.0#col"] },
        {
          id: "0.0#col",
          kind: "element",
          tag: "Column",
          childIds: ["0.0.0#in"],
          props: [{ name: "align", kind: "code" }],
        },
        { id: "0.0.0#in", kind: "element", tag: "Img", childIds: [] },
      ],
    };
    render(
      <CanvasInspector
        edit={vi.fn()}
        onOpenCode={vi.fn()}
        opError={null}
        selectedId="0.0.0#in"
        tree={image}
      />
    );
    expect(
      screen
        .getByRole("button", { name: "Align center" })
        .getAttribute("aria-disabled")
    ).toBe("true");
    expect(screen.getByText("Set in code")).toBeTruthy();
  });

  it("a Row with more than four Columns can't set their widths, and says why", () => {
    const five: CanvasTree = {
      ...tree,
      nodes: [
        { id: "0#r", kind: "element", tag: "Html", childIds: ["0.0#row"] },
        {
          id: "0.0#row",
          kind: "element",
          tag: "Row",
          childIds: [0, 1, 2, 3, 4].map((i) => `0.0.${i}#c`),
        },
        ...[0, 1, 2, 3, 4].map((i) => ({
          id: `0.0.${i}#c`,
          kind: "element",
          tag: "Column",
          childIds: [],
        })),
      ],
    };
    render(
      <CanvasInspector
        edit={vi.fn()}
        onOpenCode={vi.fn()}
        opError={null}
        selectedId="0.0#row"
        tree={five}
      />
    );
    const width = screen.getByLabelText("Column 1 width");
    expect(width.matches(":disabled")).toBe(true);
    expect(described(width)).toBe("Widths can be set for up to 4 columns.");
  });

  it("a refused value that applies without changing the tree doesn't stay in the field", async () => {
    const { settle } = mountDeferred(inline(["padding", "8px"]));
    focus(field("Padding"));
    for (const typed of ["24", "8", "wide"]) {
      type(field("Padding"), typed);
      enter(field("Padding"));
    }
    blur(field("Padding"));
    await settle(0, false);
    await settle(1);
    expect(field("Padding").value).toBe("8px");
  });

  it("the lock's reason changes inside a region that was already there", () => {
    const { rerender } = mount("0.0.2#btn");
    const region = screen.getByRole("status");
    rerender("text");
    expect(screen.getByRole("status")).toBe(region);
    expect(region.textContent).toBe(
      "Finish the text edit to use these controls."
    );
  });
});

describe("focus across a structural edit's lock", () => {
  type Shown = { lock?: Lock; selectedId?: string; tree?: CanvasTree };

  /** A Row of two columns, shown as the hook moves it through an edit. */
  function mountFocus(
    selectedId = "0.0#row",
    onBuild: (build: EditBuilder) => void = () => undefined
  ) {
    const row = rowOf("50%", "50%");
    const edit = (build: EditBuilder) => {
      onBuild(build);
      return Promise.resolve(true);
    };
    const element = (shown: Shown) => (
      <CanvasInspector
        edit={edit}
        lock={shown.lock ?? null}
        onOpenCode={vi.fn()}
        opError={null}
        selectedId={shown.selectedId ?? selectedId}
        tree={shown.tree ?? row}
      />
    );
    const view = render(element({}));
    return { row, show: (shown: Shown) => view.rerender(element(shown)) };
  }
  const one = () => field("Column 1 width");
  const two = () => field("Column 2 width");
  /**
   * A browser drops focus to the page when it disables the focused field.
   * jsdom leaves it there, so it is moved to a throwaway element and that is
   * removed.
   */
  const drop = () => {
    const passing = document.body.appendChild(document.createElement("button"));
    act(() => passing.focus());
    act(() => passing.remove());
    expect(document.activeElement).toBe(document.body);
  };

  it("Tab: the field focus moved to has it again, its text selected", async () => {
    const user = userEvent.setup();
    const { show } = mountFocus();
    focus(one());
    await user.tab();
    expect(document.activeElement).toBe(two());
    show({ lock: "applying" });
    drop();
    show({});
    expect(document.activeElement).toBe(two());
    expect([two().selectionStart, two().selectionEnd]).toEqual([0, 3]);
  });

  it("click: the lock starts while focus is still on its way", () => {
    const { show } = mountFocus();
    focus(one());
    // The blur's own commit disables the fieldset before the next field has it.
    fireEvent.focusOut(one(), { relatedTarget: two() });
    show({ lock: "applying" });
    drop();
    show({});
    expect(document.activeElement).toBe(two());
  });

  it("Enter: the field that had focus has it again", () => {
    const { show } = mountFocus();
    focus(one());
    show({ lock: "applying" });
    drop();
    show({});
    expect(document.activeElement).toBe(one());
  });

  it("focus that went somewhere else during the lock stays there", () => {
    const outside = document.body.appendChild(document.createElement("button"));
    const { show } = mountFocus();
    focus(one());
    show({ lock: "applying" });
    drop();
    act(() => outside.focus());
    show({});
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("focus that had left the inspector before the lock isn't called back", () => {
    const { show } = mountFocus();
    focus(one());
    blur(one());
    show({ lock: "applying" });
    show({});
    expect(document.activeElement).toBe(document.body);
  });

  it("a control the edit removed is left alone", () => {
    const { show } = mountFocus();
    focus(two());
    show({ lock: "applying" });
    drop();
    show({ tree: rowOf("100%") });
    expect(screen.queryByLabelText("Column 2 width")).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it("does nothing when the edit moved the selection to another block", () => {
    const { show } = mountFocus();
    focus(one());
    show({ lock: "applying" });
    drop();
    show({ lock: "applying", selectedId: "0.0.1#c" });
    show({ selectedId: "0.0.1#c" });
    expect(document.activeElement).toBe(document.body);
  });

  it.each(["text", "refused"] as const)(
    "a %s lock never pulls focus back",
    (lock) => {
      const { show } = mountFocus();
      focus(one());
      show({ lock });
      drop();
      show({});
      expect(document.activeElement).toBe(document.body);
    }
  );

  it("an applying lock that turns into a text lock forgets the field", () => {
    const { show } = mountFocus();
    focus(one());
    show({ lock: "applying" });
    drop();
    show({ lock: "text" });
    show({});
    expect(document.activeElement).toBe(document.body);
  });

  it("after a width edit from a selected Column, it is still selected and focus is in the field the person went to", async () => {
    const user = userEvent.setup();
    const sent: (CanvasEdit | null)[] = [];
    const { show } = mountFocus("0.0.0#c", (build) => {
      sent.push(build({ targetId: "0.0.0#c", tree: rowOf("50%", "50%") }));
    });
    focus(one());
    type(one(), "60");
    await user.tab();
    show({ lock: "applying" });
    drop();
    // The same blocks under new ids; the hook selects by the edit's path.
    const next = JSON.parse(
      JSON.stringify(rowOf("60%", "40%")).replaceAll("#", "#next-")
    ) as CanvasTree;
    const select = sent[0]?.select;
    const selectedId = next.nodes.find(
      (n) => select?.kind === "path" && pathOf(n.id) === select.path
    )?.id;
    show({ lock: "applying", tree: next, selectedId });
    show({ tree: next, selectedId });
    expect(selectedId).toBe("0.0.0#next-c");
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe(
      "Column"
    );
    expect(document.activeElement).toBe(two());
    expect(two().value).toBe("40%");
  });
});
