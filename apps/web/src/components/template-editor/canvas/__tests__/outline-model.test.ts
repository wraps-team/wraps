/**
 * @vitest-environment node
 */

// The outline's rows and moves against the real engine: every move the panel
// plans is applied, and the template then reads in the order the panel showed.
import { describe, expect, it } from "vitest";
import { type CanvasTree, pathOf } from "../canvas-api";
import {
  canDrop,
  moveOp,
  type OutlineBlock,
  outlineRows,
  pinned,
} from "../outline-model";
import { applyTo, canvasTree, ENTRY, template } from "./engine-tree";

const IMPORTS = `import { Body, Head, Heading, Html, Link, Preview, Section, Text } from "@react-email/components";
import { Code, P, Shell } from "./_components/kit";
`;

const KIT = `export function Shell({ children }: { children: React.ReactNode }) { return <div>{children}</div>; }
export function P({ children }: { children: React.ReactNode }) { return <p>{children}</p>; }
export function Code({ children }: { children: string }) { return <code>{children}</code>; }
`;

/** A template that returns `jsx` as it is. */
const returns = (jsx: string) => ({
  entry: ENTRY,
  files: {
    [ENTRY]: `${IMPORTS}export default function T({ x, items }) {
  return (
${jsx}
  );
}
`,
    "templates/_components/kit.tsx": KIT,
  },
});

/** Each row as `<indent>label`, the whole outline at a glance. */
const lines = (rows: OutlineBlock[]) =>
  rows.map((r) => `${"  ".repeat(r.depth)}${r.label}`);

/** The row whose label is `label` (the `nth` of them). */
function row(tree: CanvasTree, label: string, nth = 0): OutlineBlock {
  const hit = outlineRows(tree).filter((r) => r.label === label)[nth];
  if (!hit) {
    throw new Error(`no row "${label}" in ${lines(outlineRows(tree))}`);
  }
  return hit;
}

/** The rows after `id`'s block moves before the row `before` (or to the end) at `depth`, as a drag reports it. */
function dragged(
  rows: OutlineBlock[],
  id: string,
  before: string | null,
  depth: number
) {
  const from = rows.findIndex((r) => r.id === id);
  let end = from + 1;
  while (end < rows.length && rows[end]!.depth > rows[from]!.depth) {
    end += 1;
  }
  const shift = depth - rows[from]!.depth;
  const block = rows
    .slice(from, end)
    .map((r) => ({ ...r, depth: r.depth + shift }));
  const rest = [...rows.slice(0, from), ...rows.slice(end)];
  const at =
    before === null ? rest.length : rest.findIndex((r) => r.id === before);
  rest.splice(at, 0, ...block);
  const parent =
    rest
      .slice(0, at)
      .reverse()
      .find((r) => r.depth < depth)?.id ?? null;
  return {
    rows: rest,
    move: {
      key: id,
      parent,
      rows: rest.map((r) => ({ key: r.id, depth: r.depth })),
    },
  };
}

type Where = {
  /** The row's label, then which of them, to drop before; null for the end. */
  before: [string, number?] | null;
  /** The label of the row the block lands under. */
  under: string;
};

/**
 * Plans the move of `label` with `moveOp`, applies it with the engine, and
 * checks the block is at the planned path and the outline reads as dragged.
 */
function moves(
  ms: ReturnType<typeof template>,
  label: [string, number?],
  where: Where
) {
  const tree = canvasTree(ms);
  const rows = outlineRows(tree);
  const moved = row(tree, ...label);
  const before = where.before ? row(tree, ...where.before).id : null;
  // The nearest such row above the drop.
  const end =
    before === null ? rows.length : rows.findIndex((r) => r.id === before);
  const under = rows
    .slice(0, end)
    .reverse()
    .find((r) => r.label === where.under && r.id !== moved.id);
  if (!under) {
    throw new Error(`no row "${where.under}" to go under`);
  }
  const drag = dragged(rows, moved.id, before, under.depth + 1);
  expect(drag.move.parent).toBe(under.id);
  const plan = moveOp(tree, drag.move);
  expect(plan).not.toBeNull();
  const parent = tree.nodes.find((n) => pathOf(n.id) === plan!.parentPath);
  const result = applyTo(ms, [
    { op: "move", id: moved.id, parentId: parent!.id, index: plan!.index },
  ]);
  const after = canvasTree(result.moduleSet);
  expect(lines(outlineRows(after))).toEqual(lines(drag.rows));
  expect(
    outlineRows(after).find((r) => pathOf(r.id) === plan!.newPath)?.label
  ).toBe(moved.label);
  return { after, plan: plan!, ms: result.moduleSet };
}

const three = `<Text>one</Text>
<Text>two</Text>
<Text>three</Text>`;

describe("outlineRows", () => {
  it("shows blocks in reading order, without the Head or bare text", () => {
    const tree = canvasTree(
      template(`<Section><Heading>Title</Heading></Section>
<Text>Read <Link href="https://wraps.dev">the docs</Link> now</Text>`)
    );
    expect(lines(outlineRows(tree))).toEqual([
      "Html",
      "  Tailwind",
      "    Body",
      "      Container",
      "        Section",
      "          Heading Title",
      "        Text Read the docs now",
    ]);
  });

  it("cuts a label to 40 characters of the block's text", () => {
    const long = "abcdefghij".repeat(6);
    const tree = canvasTree(template(`<Text>${long}</Text>`));
    expect(outlineRows(tree).at(-1)!.label).toBe(`Text ${long.slice(0, 40)}`);
  });

  it("shows a code block with its reason", () => {
    const tree = canvasTree(
      template("<Text>one</Text>\n{x ? <Text>yes</Text> : null}")
    );
    const code = outlineRows(tree).at(-1)!;
    expect(code.label).toMatch(/^Code: .+/);
    expect(pinned(tree, code.id)).toBe(true);
  });

  it("gives a library block that holds text no child rows", () => {
    const tree = canvasTree(
      returns("<Shell><P>Run <Code>wraps</Code> now</P></Shell>")
    );
    expect(lines(outlineRows(tree))).toEqual(["Shell", "  P Run wraps now"]);
  });

  it("keeps the blocks of a layout block that also holds a stray string", () => {
    const tree = canvasTree(
      template("<Text>one</Text>\nloose words\n<Text>two</Text>")
    );
    expect(lines(outlineRows(tree)).slice(3)).toEqual([
      "      Container",
      "        Text one",
      "        Text two",
    ]);
  });

  it("never lets the page's frame or code be picked up", () => {
    const tree = canvasTree(
      returns(
        `<Html><Head /><Preview>Hi</Preview><Body><Section><Text>one</Text></Section></Body></Html>`
      )
    );
    const held = outlineRows(tree).map((r) => [r.label, pinned(tree, r.id)]);
    expect(held).toEqual([
      ["Html", true],
      ["Preview Hi", true],
      ["Body", true],
      ["Section", false],
      ["Text one", false],
    ]);
  });
});

describe("moveOp, applied by the engine", () => {
  it("moves a block down by one", () => {
    moves(template(three), ["Text one"], {
      before: ["Text three"],
      under: "Container",
    });
  });

  it("moves a block up", () => {
    moves(template(three), ["Text three"], {
      before: ["Text one"],
      under: "Container",
    });
  });

  it("moves a block to the end", () => {
    moves(template(three), ["Text one"], {
      before: null,
      under: "Container",
    });
  });

  it("moves a block into a later sibling Section", () => {
    moves(
      template("<Text>one</Text>\n<Section><Text>two</Text></Section>"),
      ["Text one"],
      { before: ["Text two"], under: "Section" }
    );
  });

  const columns = `<Row>
<Column><Text>one</Text><Text>two</Text></Column>
<Column><Text>three</Text></Column>
</Row>`;

  it("moves a block out of a Column to above the Row", () => {
    moves(template(columns), ["Text one"], {
      before: ["Row"],
      under: "Container",
    });
  });

  it("moves a block from the first Column into the second", () => {
    moves(template(columns), ["Text one"], {
      before: null,
      under: "Column",
    });
  });

  it("keeps a Container's loose text where it is", () => {
    const ms = template(
      "<Text>one</Text>\nloose words\n<Text>two</Text>\n<Text>three</Text>"
    );
    const moved = moves(ms, ["Text three"], {
      before: ["Text one"],
      under: "Container",
    });
    const source = moved.ms.files[ENTRY] as string;
    expect(source.indexOf(">three<")).toBeLessThan(source.indexOf(">one<"));
    expect(source.indexOf(">one<")).toBeLessThan(source.indexOf("loose words"));
    expect(source.indexOf("loose words")).toBeLessThan(source.indexOf(">two<"));
  });

  it("moves into an earlier sibling without shifting its path", () => {
    const moved = moves(
      template(
        "<Section><Text>a</Text></Section>\n<Text>b</Text>\n<Text>c</Text>"
      ),
      ["Text c"],
      { before: ["Text a"], under: "Section" }
    );
    expect(moved.plan.parentPath.endsWith(".0")).toBe(true);
  });

  const many = [
    "<Text>zero</Text>",
    "<Section><Text>inside one</Text><Text>also one</Text></Section>",
    ...Array.from({ length: 8 }, (_, i) => `<Text>filler ${i}</Text>`),
    "<Section><Text>inside ten</Text><Section><Text>deep</Text></Section></Section>",
    "<Text>last</Text>",
  ].join("\n");

  it("tells path 1 from path 10 by segment, not by string prefix", () => {
    // From the Section at .1 into one nested in the Section at .10: ".1" begins
    // the string ".10", yet taking the block out shifts nothing there.
    const moved = moves(template(many), ["Text inside one"], {
      before: ["Text deep"],
      under: "Section",
    });
    expect(moved.plan.parentPath.endsWith(".10.1")).toBe(true);
    expect(moved.plan.newPath.endsWith(".10.1.0")).toBe(true);
  });

  it("shifts the target's path when a block before it leaves their parent", () => {
    const moved = moves(template(many), ["Text zero"], {
      before: ["Text inside ten"],
      under: "Section",
    });
    expect(moved.plan.parentPath.endsWith(".10")).toBe(true);
    expect(moved.plan.newPath.endsWith(".9.0")).toBe(true);
  });

  it("reorders the children of a div", () => {
    moves(
      template("<div><Text>one</Text><Text>two</Text></div>"),
      ["Text two"],
      { before: ["Text one"], under: "div" }
    );
  });

  it("reorders two Sections directly under Body", () => {
    moves(
      returns(
        "<Html><Body><Section><Text>one</Text></Section><Section><Text>two</Text></Section></Body></Html>"
      ),
      ["Section", 1],
      { before: ["Section", 0], under: "Body" }
    );
  });

  const shell = `<Shell>
<Text>one</Text>
<Text>two</Text>
<Section><Text>three</Text></Section>
</Shell>`;

  it("reorders the children of a library component at the root", () => {
    moves(returns(shell), ["Text two"], {
      before: ["Text one"],
      under: "Shell",
    });
  });

  it("drags a block out of a root Shell into a Section, and back again", () => {
    const start = returns(shell);
    const into = moves(start, ["Text one"], {
      before: ["Text three"],
      under: "Section",
    });
    const back = moves(into.ms, ["Text one"], {
      before: ["Text two"],
      under: "Shell",
    });
    expect(lines(outlineRows(back.after))).toEqual(
      lines(outlineRows(canvasTree(start)))
    );
  });
});

describe("drops the panel refuses", () => {
  const tree = canvasTree(
    returns(
      `<Shell>
<Text>text</Text>
<div><Text>in div</Text></div>
<Shell><Text>in shell</Text></Shell>
<Section><Row><Column><Text>in column</Text></Column></Row></Section>
</Shell>`
    )
  );
  const id = (label: string, nth = 0) => row(tree, label, nth).id;

  it.each([
    ["a Text into a Row", "Text text", ["Row", 0]],
    ["a Column into a Section", "Column", ["Section", 0]],
    ["a block into a div from outside", "Text text", ["div", 0]],
    ["a block into a Shell that isn't the root", "Text text", ["Shell", 1]],
    ["a block into a Text", "Text in div", ["Text text", 0]],
  ] as const)("%s", (_, moved, [into, nth]) => {
    const from = tree.nodes.find((n) => n.childIds.includes(id(moved)))!.id;
    expect(canDrop(tree, id(moved), id(into, nth), from)).toBe(false);
  });

  it("allows any reorder under one parent, pinned or not", () => {
    const root = tree.rootId!;
    expect(canDrop(tree, id("Text text"), root, root)).toBe(true);
    expect(canDrop(tree, id("Text in div"), id("div"), id("div"))).toBe(true);
  });

  it("plans nothing for a drop at the top level, or a refused one", () => {
    const rows = outlineRows(tree);
    const top = dragged(rows, id("Text text"), null, 0);
    expect(top.move.parent).toBeNull();
    expect(moveOp(tree, top.move)).toBeNull();
    const intoRow = dragged(rows, id("Text text"), id("Column"), 3);
    expect(intoRow.move.parent).toBe(id("Row"));
    expect(moveOp(tree, intoRow.move)).toBeNull();
  });
});
