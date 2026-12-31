// The rules of dragging a column edge. What the offered Rows then render was
// checked in browsers, not here: jsdom lays nothing out.
import { describe, expect, it } from "vitest";
import { type CanvasTree, pathOf } from "../canvas-api";
import {
  columnsEdit,
  dragEdge,
  draggableColumns,
  startWidths,
  wholePercents,
} from "../column-drag";
import { applyTo, byTag, canvasTree, template } from "./engine-tree";

const col = (attrs = "", text = "a") =>
  `<Column${attrs ? ` ${attrs}` : ""}><Text>${text}</Text></Column>`;
const row = (cols: string[], attrs = "") =>
  `<Row${attrs ? ` ${attrs}` : ""}>${cols.join("")}</Row>`;
const cls = (names: string) => `className="${names}"`;
const styled = (body: string) => `style={{ ${body} }}`;
const width = (value: string) => styled(`width: "${value}"`);

function edgesOf(jsx: string) {
  const ms = template(jsx);
  const tree = canvasTree(ms);
  return { ms, tree, found: draggableColumns(tree, byTag(tree, "Row")) };
}

/** The first Column's width, with a second one that sets nothing. */
const first = (attrs: string) => {
  const { found } = edgesOf(row([col(attrs), col()]));
  return found ? found.declared[0] : "no edges";
};

describe("a Column's declared width", () => {
  it.each([
    ["an inline percentage", width("40%"), 40],
    ["an inline decimal percentage", width("33.33%"), 33.33],
    ["an arbitrary class", cls("w-[40%]"), 40],
    ["a fraction class", cls("w-1/3"), 100 / 3],
    ["w-full", cls("w-full"), 100],
    ["the last width class", cls("w-1/2 w-1/4"), 25],
    ["nothing set", "", null],
    ["an inline auto", width("auto"), null],
    ["w-auto", cls("w-auto"), null],
    ["a percentage width prop", `width="50%"`, null],
    ["a class that isn't a width", cls("pr-4 min-w-[200px] max-w-full"), null],
    ["a className that isn't a literal", "className={s}", null],
    ["an inline width over a class", `${cls("w-40")} ${width("50%")}`, 50],
    ["an inline width over a prop", `width="300" ${width("50%")}`, 50],
    ["a width class over a prop", `width={40} ${cls("w-1/2")}`, 50],
    [
      "nothing from the stack-on-phones pair",
      cls("max-[480px]:block max-[480px]:w-auto"),
      null,
    ],
    [
      "a width class beside the stack-on-phones pair",
      cls("w-1/4 max-[480px]:block max-[480px]:w-auto"),
      25,
    ],
    [
      "an inline width beside the stack-on-phones pair",
      `${cls("max-[480px]:block max-[480px]:w-auto")} ${width("40%")}`,
      40,
    ],
  ])("reads %s", (_name, attrs, declared) => {
    expect(first(attrs)).toEqual(declared);
  });

  it.each([
    ["inline px", width("120px")],
    ["an inline number", styled("width: 120")],
    ["inline calc()", width("calc(50% - 4px)")],
    ["an inline width that isn't a literal", styled("width: x")],
    ["an inline undefined", styled("width: undefined")],
    ["w-40", cls("w-40")],
    ["w-px", cls("w-px")],
    ["w-screen", cls("w-screen")],
    ["w-min", cls("w-min")],
    ["w-[12rem]", cls("w-[12rem]")],
    ["w-[calc()]", cls("w-[calc(100%-1px)]")],
    ["a size class", cls("size-10")],
    [
      "a size class beside an inline width",
      `${cls("size-10")} ${width("50%")}`,
    ],
    ["a px width prop", `width="300"`],
    ["a number width prop", "width={40}"],
    ["a width prop that isn't a literal", "width={x}"],
    ["a width class with !", cls("!w-1/2")],
    ["a width class with a trailing !", cls("w-1/2!")],
    ["a width class behind a variant", cls("w-1/2 max-sm:w-full")],
    ["another width under 480px", cls("max-[480px]:w-full")],
    ["w-auto under another width", cls("max-[640px]:w-auto")],
    ["w-auto under 480px with !", cls("max-[480px]:!w-auto")],
    ["w-auto under 480px and a second variant", cls("dark:max-[480px]:w-auto")],
    ["! beside an inline width", `${cls("!w-1/2")} ${width("50%")}`],
    ["an arbitrary width property", cls("[width:300px]")],
    ["an arbitrary width property behind a variant", cls("sm:[width:300px]")],
    ["a style that isn't an object", "style={s}"],
    ["a spread in style", styled(`...s, width: "50%"`)],
    ["a computed key in style", styled("[x]: 1")],
    ["width twice in style", styled(`width: "50%", width: "40%"`)],
    ["spread props", "{...x}"],
  ])("offers no edges for %s", (_name, attrs) => {
    expect(first(attrs)).toBe("no edges");
  });
});

describe("draggableColumns", () => {
  it.each([2, 3, 4])("offers every edge of %i Columns", (count) => {
    const { found } = edgesOf(row(Array.from({ length: count }, () => col())));
    expect(found?.edges).toEqual(
      Array.from({ length: count - 1 }, (_, i) => i)
    );
  });

  it.each([
    ["one Column", row([col()])],
    ["five Columns", row(Array.from({ length: 5 }, () => col()))],
    ["a Text beside the Columns", row([col(), "<Text>b</Text>", col()])],
    ["a non-breaking space between Columns", row([col(), "&nbsp;", col()])],
    ["code beside the Columns", row([col(), "{x}", col()])],
    ["a fragment around a Column", row([col(), `<>${col()}</>`, col()])],
    ["spread props on the Row", row([col(), col()], "{...x}")],
  ])("offers none for %s", (_name, jsx) => {
    expect(edgesOf(jsx).found).toBeNull();
  });

  it("takes text of only spaces between Columns", () => {
    const { found } = edgesOf(row([col(), " ", col()]));
    expect(found?.columns).toHaveLength(2);
  });

  it.each(["Row", "Column"])(
    "offers none for a %s of another origin",
    (tag) => {
      const { tree } = edgesOf(row([col(), col()]));
      const other: CanvasTree = {
        ...tree,
        nodes: tree.nodes.map((n) =>
          n.tag === tag ? { ...n, origin: "local" } : n
        ),
      };
      expect(draggableColumns(other, byTag(other, "Row"))).toBeNull();
    }
  );

  it("finds the Row of a selected Column, and none from a block inside one", () => {
    const { tree } = edgesOf(row([col(), col()]));
    const rowId = byTag(tree, "Row").id;
    expect(draggableColumns(tree, byTag(tree, "Column", 1))?.row.id).toBe(
      rowId
    );
    expect(draggableColumns(tree, byTag(tree, "Text"))).toBeNull();
  });

  it("offers only Rows the engine takes the write of", () => {
    const rows = [
      row([col(), col()]),
      row([col(width("50%")), " ", col(cls("w-1/2 pr-4"))]),
      row([col(`width="50%"`), col(`width="50%"`)]),
      row([col(cls("w-1/3")), col(cls("w-1/3")), col(cls("w-1/3"))]),
      row([col(styled(`width: "50%", padding: "0 20px"`)), col()], cls("px-6")),
    ];
    for (const jsx of rows) {
      const { ms, found } = edgesOf(jsx);
      const widths = found?.columns.length === 3 ? [20, 46, 34] : [30, 70];
      expect(() =>
        applyTo(ms, [{ op: "setColumns", id: found?.row.id, widths }])
      ).not.toThrow();
    }
  });
});

describe("startWidths", () => {
  const thirds = [100 / 3, 100 / 3, 100 / 3];
  it("takes the declared percentages when each is within a point of the screen", () => {
    expect(startWidths(thirds, [195, 194, 195])).toEqual(thirds);
    expect(startWidths([50, 50], [200, 204])).toEqual([50, 50]);
  });

  it("takes the screen when one is further off", () => {
    expect(startWidths([50, 50], [200, 160])).toEqual([
      (100 * 200) / 360,
      (100 * 160) / 360,
    ]);
  });

  it("takes the screen when any Column sets nothing", () => {
    expect(startWidths([50, null], [100, 300])).toEqual([25, 75]);
  });

  it("scales declared percentages to 100 before comparing", () => {
    // 80 and 50 ask for more than there is; 20 and 30 for less.
    expect(startWidths([80, 50], [80, 50])).toEqual([
      (100 * 80) / 130,
      (100 * 50) / 130,
    ]);
    expect(startWidths([20, 30], [40, 60])).toEqual([40, 60]);
    // Within a point only once scaled.
    expect(startWidths([20, 30], [200, 303])).toEqual([40, 60]);
  });

  it("takes the screen when the declared add to nothing", () => {
    expect(startWidths([0, 0], [100, 100])).toEqual([50, 50]);
  });
});

describe("wholePercents", () => {
  it("rounds the edges, not the widths", () => {
    expect(wholePercents([33.33, 33.33, 33.33])).toEqual([33, 34, 33]);
    expect(wholePercents([100 / 3, 100 / 3, 100 / 3])).toEqual([33, 34, 33]);
    // Rounded one by one these would add to 99, and the middle edge would move.
    expect(wholePercents([24.5, 24.5, 24.5, 26.5])).toEqual([25, 24, 25, 26]);
  });

  it("gives a width that comes out as 0 one percent of the widest", () => {
    expect(wholePercents([0.2, 40, 59.8])).toEqual([1, 40, 59]);
    expect(wholePercents([0.2, 0.2, 99.6])).toEqual([1, 1, 98]);
  });

  it("is not tipped at a half by float error", () => {
    // 0.1 + 0.2 style sums: the edge is meant to be at 12.5 both ways.
    const exact = wholePercents([12.5, 37.5, 50]);
    expect(wholePercents([12.5 - 1e-12, 37.5, 50])).toEqual(exact);
  });
});

describe("dragEdge", () => {
  const ACROSS = 600;

  it("moves the edge between its two columns, and no other", () => {
    const start = [25, 25, 25, 25];
    expect(dragEdge(start, 1, 60, ACROSS)).toEqual({
      px: 60,
      widths: [25, 35, 15, 25],
      writes: true,
    });
  });

  it("keeps the undragged columns' numbers when the thirds are declared", () => {
    const start = [100 / 3, 100 / 3, 100 / 3];
    expect(dragEdge(start, 0, 60, ACROSS).widths).toEqual([43, 24, 33]);
  });

  it("stops at 5% on either side", () => {
    expect(dragEdge([50, 50], 0, -999, ACROSS)).toEqual({
      px: -270,
      widths: [5, 95],
      writes: true,
    });
    expect(dragEdge([50, 50], 0, 999, ACROSS)).toEqual({
      px: 270,
      widths: [95, 5],
      writes: true,
    });
    // At an edge that rounds at a half.
    expect(dragEdge([42.5, 30, 27.5], 1, -999, ACROSS).widths[1]).toBe(5);
  });

  it("takes a column already under 5% no further, and lets it grow", () => {
    const start = [98, 2];
    expect(dragEdge(start, 0, 60, ACROSS)).toEqual({
      px: 0,
      widths: [98, 2],
      writes: false,
    });
    expect(dragEdge(start, 0, -60, ACROSS).widths).toEqual([88, 12]);
    // The same on the other side of the edge.
    expect(dragEdge([2, 98], 0, -60, ACROSS).widths).toEqual([2, 98]);
  });

  it("writes nothing under 3px of travel, wherever that would round to", () => {
    // 2px of a 100px Row is 2%.
    expect(dragEdge([50, 50], 0, 2.9, 100)).toEqual({
      px: 2.9,
      widths: [50, 50],
      writes: false,
    });
    expect(dragEdge([50, 50], 0, 3, 100)).toEqual({
      px: 3,
      widths: [53, 47],
      writes: true,
    });
  });

  it("writes nothing when the result rounds to where it started", () => {
    const start = [100 / 3, 200 / 3];
    expect(dragEdge(start, 0, 3, 3000)).toMatchObject({
      widths: [33, 67],
      writes: false,
    });
  });
});

describe("columnsEdit", () => {
  const BEFORE = row([col(width("50%")), col()]);

  function pressed(jsx: string) {
    const tree = canvasTree(template(jsx));
    const found = draggableColumns(tree, byTag(tree, "Row"));
    return {
      path: pathOf(found?.row.id ?? ""),
      declared: found?.declared ?? [],
    };
  }

  const built = (then: string, tag = "Row", nth = 0) => {
    const tree = canvasTree(template(then));
    const node = byTag(tree, tag, nth);
    return {
      edit: columnsEdit(pressed(BEFORE), [30, 70])({ targetId: node.id, tree }),
      row: byTag(tree, "Row").id,
      path: pathOf(node.id),
    };
  };

  it("is one setColumns that keeps the selected block selected", () => {
    for (const [tag, nth] of [
      ["Row", 0],
      ["Column", 1],
    ] as const) {
      const { edit, row: id, path } = built(BEFORE, tag, nth);
      expect(edit).toEqual({
        ops: [{ op: "setColumns", id, widths: [30, 70] }],
        select: { kind: "path", path },
      });
    }
  });

  it("takes a change that leaves the Row's widths declared as they were", () => {
    const then = row([col(width("50%")), col("", "other words")]);
    expect(built(then).edit).not.toBeNull();
  });

  it.each([
    ["another width", row([col(width("40%")), col()])],
    [
      "a width where there was none",
      row([col(width("50%")), col(width("5%"))]),
    ],
    ["one Column more", row([col(width("50%")), col(), col()])],
    ["a width that is now fixed", row([col(width("50%")), col("width={40}")])],
    ["the Row somewhere else", `<Text>new</Text>${BEFORE}`],
  ])("is dropped after %s", (_name, then) => {
    expect(built(then).edit).toBeNull();
  });

  it("is dropped after one Column less", () => {
    const three = row([col(), col(), col()]);
    const tree = canvasTree(template(row([col(), col()])));
    const edit = columnsEdit(pressed(three), [30, 40, 30]);
    expect(edit({ targetId: byTag(tree, "Row").id, tree })).toBeNull();
  });

  it("is dropped with no block selected any more", () => {
    const tree = canvasTree(template(BEFORE));
    expect(
      columnsEdit(pressed(BEFORE), [30, 70])({ targetId: null, tree })
    ).toBeNull();
  });
});
