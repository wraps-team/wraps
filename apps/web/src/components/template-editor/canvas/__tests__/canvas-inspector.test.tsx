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
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CanvasNode, CanvasTree } from "../canvas-api";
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

/** Runs each queued builder against the tree with the selection given, like the hook. */
function mount(
  selectedId: string | null,
  locked = false,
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
  render(
    <CanvasInspector
      edit={edit}
      locked={locked}
      onOpenCode={onOpenCode}
      opError={null}
      selectedId={selectedId}
      tree={tree}
    />
  );
  return { edits, structural, onOpenCode, edit };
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

afterEach(cleanup);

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
    expect(
      (screen.getByLabelText("Padding (px)") as HTMLInputElement).value
    ).toBe("12");
    commitInput("Padding (px)", "24");
    commitInput("Font size (px)", "18");
    const color = screen.getByLabelText("Text colour");
    fireEvent.input(color, { target: { value: "#112233" } });
    fireEvent.change(color, { target: { value: "#112233" } });
    fireEvent.change(screen.getByLabelText("Background"), {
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
    const { edits } = mount("0.0.0#h", false, () => applied);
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
    const { edits } = mount("0.0.0#h", false, () => false);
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
    const size = screen.getByLabelText("Font size (px)") as HTMLInputElement;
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
    expect(screen.getByLabelText("Font size (px)")).toBe(size);
    expect(size.value).toBe("2");
    expect(document.activeElement).toBe(size);
    // A field without focus shows the tree's new value.
    expect(
      (screen.getByLabelText("Padding (px)") as HTMLInputElement).value
    ).toBe("20");
  });

  it("shows an unset colour as Not set, not black", () => {
    mount("0.0.0#h");
    const swatch = screen.getByLabelText("Text colour");
    expect(swatch.parentElement?.textContent).toBe("Not set");
    expect(
      (screen.getByLabelText("Font size (px)") as HTMLInputElement).placeholder
    ).toBe("Not set");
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
    expect(
      (screen.getByLabelText("Padding (px)") as HTMLInputElement).value
    ).toBe("16");
    // A named token can't be a px value: it is the placeholder.
    const size = screen.getByLabelText("Font size (px)") as HTMLInputElement;
    expect(size.value).toBe("");
    expect(size.placeholder).toBe("text-lg");
    expect(
      screen.getByLabelText("Text colour").parentElement?.textContent
    ).toBe("#ff0000");
    expect(
      (screen.getByLabelText("Text colour") as HTMLInputElement).value
    ).toBe("#ff0000");
    expect(screen.getByLabelText("Background").parentElement?.textContent).toBe(
      "bg-blue-500"
    );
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
    const padding = screen.getByLabelText("Padding (px)");
    expect(padding.matches(":disabled")).toBe(true);
    expect(screen.getByLabelText("Text colour").matches(":disabled")).toBe(true);
    expect(screen.getAllByText("Set in code")).toHaveLength(2);
    expect(screen.getByLabelText("Font size (px)").matches(":disabled")).toBe(
      false
    );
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
    expect(
      (screen.getByLabelText("Padding (px)") as HTMLInputElement).value
    ).toBe("16");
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
        locked={false}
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

  it("disables every edit and action control while a structural change is pending", () => {
    mount("0.0.2#btn", true);
    expect(screen.getByText("Applying the change...")).toBeTruthy();
    const controls = [
      screen.getByLabelText("Label"),
      screen.getByLabelText("Link"),
      screen.getByLabelText("Padding (px)"),
      screen.getByLabelText("Font size (px)"),
      screen.getByLabelText("Text colour"),
      screen.getByLabelText("Background"),
      ...[
        "Align left",
        "Align center",
        "Align right",
        "Move up",
        "Move down",
        "Insert below",
        "Delete",
      ].map((name) => screen.getByRole("button", { name })),
    ];
    for (const control of controls) {
      expect(control.matches(":disabled")).toBe(true);
    }
  });

  it("enables the controls when nothing is pending", () => {
    mount("0.0.2#btn");
    expect(screen.queryByText("Applying the change...")).toBeNull();
    expect(screen.getByLabelText("Label").matches(":disabled")).toBe(false);
    expect(
      screen.getByRole("button", { name: "Delete" }).matches(":disabled")
    ).toBe(false);
  });
});
