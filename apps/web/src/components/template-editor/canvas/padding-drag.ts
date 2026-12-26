// The rules of dragging a block's padding: which sides show a write, what value
// a drag gives, and the edit it makes.

import { readStyle } from "@wraps/template-engine/style-read";
import { SIDES, selectedEdit, styleOp } from "./block-edits";
import { type CanvasNode, takesStyle } from "./canvas-api";
import type { EditBuilder } from "./use-canvas-editor";

export type Side = (typeof SIDES)[number];

/** A drag stops at 0 and here; a side that already measures more has no grip. */
export const MAX_DRAG_PX = 400;
/** Less pointer travel than this leaves the value as it was. */
export const DEAD_ZONE_PX = 3;

/** One key of the style the render builds, and what sets it. */
type Entry = {
  key: string;
  from: "class" | "inline";
  /** A one-side class (`pt-4`), which a write of that side rewrites. */
  own?: boolean;
};

/** Padding utilities, and the style keys each one sets. */
const UTILITIES: Record<string, string[]> = {
  p: ["padding"],
  pt: ["paddingTop"],
  pr: ["paddingRight"],
  pb: ["paddingBottom"],
  pl: ["paddingLeft"],
  px: ["paddingLeft", "paddingRight"],
  py: ["paddingTop", "paddingBottom"],
  ps: ["paddingInlineStart"],
  pe: ["paddingInlineEnd"],
};
const UTILITY = /^(p[xytrblse]?)-/;
const SPACES = /\s+/;
const LEADING_BANG = /^!/;
const ONE_SIDE = /^p[trbl]$/;
/** Padding as an arbitrary property, behind a variant or not: `[padding:10px]`. */
const ARBITRARY = /(^|:)!?\[padding/;

/** The keys besides its own that set a side. */
function coverKeys(side: Side): string[] {
  const axis = side === "Top" || side === "Bottom" ? "Block" : "Inline";
  const edge = side === "Top" || side === "Left" ? "Start" : "End";
  return ["padding", `padding${axis}`, `padding${axis}${edge}`];
}

/**
 * The class list's padding in order, and the sides it hides: an arbitrary
 * property hides all four, and a class with `!` or behind a variant hides the
 * sides it covers.
 */
function readClasses(className: string) {
  const entries: Entry[] = [];
  const hidden = new Set<Side>();
  for (const token of className.split(SPACES)) {
    if (ARBITRARY.test(token)) {
      for (const side of SIDES) {
        hidden.add(side);
      }
      continue;
    }
    const variants = token.split(":");
    const utility = variants.pop() ?? "";
    const important = utility.startsWith("!") || utility.endsWith("!");
    const name = UTILITY.exec(utility.replace(LEADING_BANG, ""))?.[1];
    const keys = name ? UTILITIES[name] : undefined;
    if (!(name && keys)) {
      continue;
    }
    if (variants.length > 0 || important) {
      for (const side of SIDES) {
        const reach = [`padding${side}`, ...coverKeys(side)];
        if (keys.some((key) => reach.includes(key))) {
          hidden.add(side);
        }
      }
      continue;
    }
    for (const key of keys) {
      entries.push({ key, from: "class", own: ONE_SIDE.test(name) });
    }
  }
  return { entries, hidden };
}

/**
 * Whether a write of `padding<side>` would show. The render puts class tokens,
 * then inline entries, into one object: a key keeps the place where it first
 * appears and takes the last value, and the browser lets a later key win. The
 * write lands on the side's inline entry, else on its class token, else on a
 * new last inline entry.
 */
function shows(entries: Entry[], side: Side): boolean {
  const key = `padding${side}`;
  const inline = entries.findIndex((e) => e.from === "inline" && e.key === key);
  const token = entries.findLastIndex(
    (e) => e.from === "class" && e.own && e.key === key
  );
  let write = entries.length;
  if (inline !== -1) {
    write = inline;
  } else if (token !== -1) {
    write = token;
  }
  const first = entries.findIndex((e) => e.key === key);
  const place = first === -1 ? entries.length : first;
  const covered = coverKeys(side).some(
    (cover) => entries.findIndex((e) => e.key === cover) > place
  );
  // A later value wins; a later spread or computed key may set this one.
  const overridden = entries.some(
    (e, i) =>
      i > write &&
      (e.key === key ||
        (e.from === "inline" && (e.key === "..." || e.key === "?")))
  );
  return !(covered || overridden);
}

/**
 * The sides of a block's padding a drag can set: the inspector's field for the
 * side isn't locked, and the render would show what it writes. A `className`
 * that isn't a literal, spread props and padding classes without `<Tailwind>`
 * are not seen, as in the inspector.
 */
export function draggableSides(node: CanvasNode): Side[] {
  if (!takesStyle(node)) {
    return [];
  }
  const props = node.props ?? [];
  const style = props.find((p) => p.name === "style");
  const className = props.find((p) => p.name === "className");
  const classes = readClasses(
    className?.kind === "literal" && typeof className.value === "string"
      ? className.value
      : ""
  );
  const entries: Entry[] = [
    ...classes.entries,
    ...((style?.kind === "style" ? style.entries : undefined) ?? []).map(
      (entry) => ({ key: entry.key, from: "inline" as const })
    ),
  ];
  return SIDES.filter(
    (side) =>
      readStyle(props, `padding${side}`).kind !== "code" &&
      !classes.hidden.has(side) &&
      shows(entries, side)
  );
}

/**
 * A side's padding after the pointer has travelled `dx`, `dy` from the press:
 * more is down for top and bottom, and inward for left and right.
 */
export function draggedPadding(
  side: Side,
  start: number,
  dx: number,
  dy: number
): number {
  const travel = { Top: dy, Right: -dx, Bottom: dy, Left: dx }[side];
  if (Math.abs(travel) < DEAD_ZONE_PX) {
    return start;
  }
  return Math.min(Math.max(Math.round(start + travel), 0), MAX_DRAG_PX);
}

/** The write of one side of the selected block's padding. */
export function sideEdit(side: Side, px: number): EditBuilder {
  return selectedEdit((node) => ({
    ops: [styleOp(node.id, `padding${side}`, `${px}px`)],
  }));
}
