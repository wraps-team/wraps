// The rows of SECTIONS, SPREADS, ON_TAGS and OTHERS were checked against
// renders: a side listed there moves when written. One left out is covered or
// overridden, or it is behind `!`, a variant, an arbitrary property or a spread,
// where some are left out that would move: the rule doesn't read what those do.
// The engine refuses the write of a side left out of QUARTERS. The locked and
// computed-key rows were not rendered: a computed key drops the element.
import { describe, expect, it } from "vitest";
import {
  draggableSides,
  draggedPadding,
  type Side,
  sideEdit,
} from "../padding-drag";
import { applyTo, byTag, canvasTree, sourceOf, template } from "./engine-tree";

const ALL = "Top Right Bottom Left";
const NO_TOP = "Right Bottom Left";

const sidesOf = (jsx: string, tag: string, declarations = "") =>
  draggableSides(
    byTag(canvasTree(template(jsx, true, declarations)), tag)
  ).join(" ");

const section = (className: string, style: string) =>
  `<Section${className ? ` className="${className}"` : ""}${style ? ` style={{ ${style} }}` : ""}><Text>a</Text></Section>`;

const SECTIONS: [className: string, style: string, sides: string][] = [
  ["", "", ALL],
  ["p-6", "", ALL],
  ["pt-4 p-6", "", NO_TOP],
  ["p-6 pt-4", "", ALL],
  ["py-3 pt-4", "", ALL],
  ["pt-4 py-3", "", NO_TOP],
  ["px-6 pl-4", "", ALL],
  ["pl-4 px-6", "", "Top Right Bottom"],
  ["px-6 p-2", "", "Top Bottom"],
  ["p-2 px-6", "", ALL],
  ["px-6 py-3", 'padding: "10px"', ""],
  ["p-2 pt-4", 'padding: "10px"', ALL],
  ["pt-4", 'padding: "10px"', NO_TOP],
  ["pt-4", 'padding: "10px", paddingTop: "5px"', NO_TOP],
  ["px-6 py-3", 'paddingTop: "5px"', ALL],
  ["[padding:10px]", "", ""],
  ["pt-4 [padding:10px]", "", ""],
  ["[padding-top:10px] pt-4", "", ""],
  ["max-sm:[padding:10px]", "", ""],
  ["max-sm:pt-2", "", NO_TOP],
  ["max-md:p-4", "", ""],
  ["sm:pt-2", "", NO_TOP],
  ["md:p-4", "", ""],
  ["!pt-4", "", NO_TOP],
  ["!p-4", "", ""],
  ["p-4!", "", ""],
  ["!pt-4 p-6", "", NO_TOP],
  ["!px-4", "", "Top Bottom"],
  ["pt-4!", "", NO_TOP],
  ["ps-4", "", ALL],
  ["ps-4 pe-4", 'paddingLeft: "3px"', ALL],
  ["pl-4 ps-6", "", "Top Right Bottom"],
  ["", 'paddingTop: "5px", padding: "10px"', NO_TOP],
  ["", 'padding: "10px", paddingTop: "5px"', ALL],
  ["", 'paddingTop: "5px", ...base', NO_TOP],
  ["", '...base, paddingTop: "5px"', ALL],
  ["", "...base", ALL],
  ["", 'paddingTop: "5px", paddingTop: "8px"', NO_TOP],
  ["", 'paddingTop: "5px", paddingBlock: "10px"', NO_TOP],
  ["", 'paddingBlock: "10px"', ALL],
  ["", 'paddingBlockStart: "10px"', ALL],
  ["", 'paddingTop: "5px", paddingInline: "10px"', ALL],
  ["", "paddingTop: 5", ALL],
  ["", 'padding: "5%"', ALL],
];
const declare = (base: string) => `const base = { ${base} };\n`;
const BASE = declare('padding: "10px"');

/** A spread puts its keys where it stands, ahead of whatever is written after it. */
const SPREADS: [
  base: string,
  className: string,
  style: string,
  sides: string,
][] = [
  ['padding: "10px"', "px-6", "...base", "Top Bottom"],
  ['padding: "10px"', "py-3", "...base", "Right Left"],
  ['padding: "10px"', "px-6", 'paddingTop: "7px", ...base', "Bottom"],
  ['padding: "10px"', "pt-4", '...base, paddingTop: "7px"', NO_TOP],
  ['paddingTop: "5px"', "", '...base, padding: "10px"', ""],
  ['paddingLeft: "5px"', "py-3", '...base, padding: "10px"', ""],
  ['paddingBlock: "10px"', "pt-4 px-6", '...base, paddingTop: "7px"', "Bottom"],
];

/** The engine rewrites a one-side class by whole and half steps only. */
const QUARTERS: [className: string, sides: string][] = [
  ["pt-4.25", NO_TOP],
  ["pl-4.75", "Top Right Bottom"],
  ["pt-4.5", ALL],
  ["pt-[4.25px]", ALL],
  ["p-4.25", ALL],
  ["px-4.25", ALL],
];

const TAGS = ["Heading", "Text", "Button", "Link"];
const ON_TAGS: [props: string, sides: string][] = [
  ["", ALL],
  [' className="pt-4 p-6"', NO_TOP],
  [' className="px-6 py-3"', ALL],
  [' style={{ padding: "12px 20px" }}', ALL],
];

const HR = 'import { Hr } from "@react-email/components";\n';
const OTHERS: [tag: string, jsx: (props: string) => string][] = [
  ["Hr", (p) => `<Hr${p} />`],
  ["Column", (p) => `<Row><Column${p}><Text>a</Text></Column></Row>`],
  ["div", (p) => `<div${p}>a</div>`],
  ["td", (p) => `<table><tbody><tr><td${p}>a</td></tr></tbody></table>`],
];

describe("draggableSides", () => {
  it.each(SECTIONS)("Section [%s] {%s} gives %s", (className, style, sides) => {
    expect(sidesOf(section(className, style), "Section", BASE)).toBe(sides);
  });

  it.each(SPREADS)(
    "base { %s }, Section [%s] {%s} gives %s",
    (base, className, style, sides) => {
      expect(sidesOf(section(className, style), "Section", declare(base))).toBe(
        sides
      );
    }
  );

  it.each(QUARTERS)("Section [%s] gives %s", (className, sides) => {
    expect(sidesOf(section(className, ""), "Section")).toBe(sides);
  });

  it.each(TAGS.flatMap((tag) => ON_TAGS.map(([p, s]) => [tag, p, s] as const)))(
    "%s%s gives %s",
    (tag, props, sides) => {
      const href =
        tag === "Button" || tag === "Link" ? ' href="https://x.dev"' : "";
      expect(sidesOf(`<${tag}${href}${props}>a</${tag}>`, tag)).toBe(sides);
    }
  );

  it.each(OTHERS)(
    "%s gives every side, with a style or without",
    (tag, jsx) => {
      const declarations = tag === "Hr" ? HR : "";
      for (const props of ["", ' style={{ padding: "10px" }}']) {
        expect(sidesOf(jsx(props), tag, declarations)).toBe(ALL);
      }
    }
  );

  it("gives none where the inspector's fields are locked", () => {
    expect(sidesOf("<Section style={base}>a</Section>", "Section", BASE)).toBe(
      ""
    );
    expect(
      sidesOf("<Section style={{ paddingTop: x }}>a</Section>", "Section")
    ).toBe(NO_TOP);
  });

  it("leaves out a side written before a computed key, which may set it", () => {
    const jsx = (style: string) => `<Section style={{ ${style} }}>a</Section>`;
    expect(sidesOf(jsx('paddingTop: "5px", [s]: "1px"'), "Section")).toBe(
      NO_TOP
    );
    // A new entry, or one already after it, is the later of the two.
    expect(sidesOf(jsx('[s]: "1px", paddingTop: "5px"'), "Section")).toBe(ALL);
  });

  it("gives none on a node that takes no style", () => {
    const tree = canvasTree(template("<>{s}<Text>a</Text></>"));
    for (const node of tree.nodes) {
      if (node.kind !== "element" || node.tag === "Head") {
        expect(draggableSides(node)).toEqual([]);
      }
    }
    expect(draggableSides(byTag(tree, "Tailwind"))).toEqual([]);
  });
});

describe("draggedPadding", () => {
  it.each([
    ["Top", 0, 7, 17],
    ["Bottom", 0, 7, 17],
    ["Bottom", 0, -7, 3],
    ["Left", 7, 0, 17],
    ["Right", -7, 0, 17],
    ["Right", 7, 0, 3],
  ] satisfies [Side, number, number, number][])(
    "%s from 10, pointer %i,%i gives %i",
    (side, dx, dy, px) => {
      expect(draggedPadding(side, 10, dx, dy)).toBe(px);
    }
  );

  it("ignores travel across the side", () => {
    expect(draggedPadding("Top", 10, 50, 0)).toBe(10);
    expect(draggedPadding("Left", 10, 0, 50)).toBe(10);
  });

  it("changes nothing under 3px, and counts from 3px", () => {
    expect(draggedPadding("Top", 10, 0, 2.9)).toBe(10);
    expect(draggedPadding("Top", 10, 0, -2.9)).toBe(10);
    expect(draggedPadding("Top", 10, 0, 3)).toBe(13);
  });

  it("stops at 0 and at 400, in whole pixels", () => {
    expect(draggedPadding("Top", 10, 0, -500)).toBe(0);
    expect(draggedPadding("Top", 390, 0, 500)).toBe(400);
    expect(draggedPadding("Top", 10, 0, 4.6)).toBe(15);
  });
});

describe("sideEdit", () => {
  it("writes one side of the selected block in whole pixels", () => {
    const ms = template(
      '<Section style={{ padding: "1em" }}><Text>a</Text></Section>'
    );
    const tree = canvasTree(ms);
    const node = byTag(tree, "Section");
    const edit = sideEdit("Left", 24)({ targetId: node.id, tree });
    expect(edit).toEqual({
      ops: [{ op: "setStyle", id: node.id, key: "paddingLeft", value: "24px" }],
    });
    const next = applyTo(ms, edit?.ops ?? []).moduleSet;
    expect(sourceOf(next)).toContain(
      'style={{ padding: "1em", paddingLeft: "24px" }}'
    );
  });
});
