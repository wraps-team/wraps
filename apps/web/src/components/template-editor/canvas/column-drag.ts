// The rules of dragging the edge between two columns: which Rows have edges to
// drag, what widths a drag gives, and the edit it makes.

import { STACK_WIDTH_CLASS } from "@wraps/template-engine/stack";
import { readStyle } from "@wraps/template-engine/style-read";
import { selectedEdit } from "./block-edits";
import {
  type CanvasNode,
  type CanvasTree,
  pathOf,
  takesStyle,
} from "./canvas-api";
import { nodeById, placementOf } from "./insert-items";
import type { EditBuilder } from "./use-canvas-editor";

/** The `setColumns` op takes this many at most. */
export const MAX_COLUMNS = 4;
/** A drag takes neither of its two columns under this, or under what it had if that was less. */
const MIN_PERCENT = 5;
/** Less pointer travel than this writes nothing. */
const DEAD_ZONE_PX = 3;
/** Declared percentages this close to what is on screen are what a drag starts from. */
const NEAR_PERCENT = 1;

const PERCENT = /^(\d+(?:\.\d+)?)%$/;
/** JSX whitespace, as `setColumns` reads it: a non-breaking space is content. */
const ASCII_SPACE = /^[ \t\r\n]*$/;
const SPACES = /\s+/;
const BANGS = /^!|!$/g;
const FRACTION = /^w-(\d+)\/(\d+)$/;
const ARBITRARY_VALUE = /^w-\[(.*)\]$/;
/** Width as an arbitrary property, behind a variant or not: `[width:10px]`. */
const ARBITRARY_PROPERTY = /(^|:)!?\[width/;

/** The `<Row>` whose columns the selected block shows: itself, or a `<Column>`'s. */
export function columnsRow(
  tree: CanvasTree,
  node: CanvasNode
): CanvasNode | null {
  const row = node.tag === "Column" ? placementOf(tree, node.id)?.parent : node;
  return row?.kind === "element" && row.tag === "Row" ? row : null;
}

export const columnsOf = (tree: CanvasTree, row: CanvasNode): CanvasNode[] =>
  row.childIds
    .map((id) => nodeById(tree, id))
    .filter((n): n is CanvasNode => n?.tag === "Column");

/** A Column's width in percent; null when nothing sets one, so the columns share. */
export type DeclaredWidth = number | null;
/** A width a drag would not change, or a write would not show over. */
type Fixed = "fixed";

const percentOrAuto = (value: string): DeclaredWidth | Fixed => {
  const match = PERCENT.exec(value);
  if (match) {
    return Number(match[1]);
  }
  return value === "auto" ? null : "fixed";
};

/**
 * The last `w-` class, or null. Fixed for a width class with `!` or behind a
 * variant, an arbitrary `[width:...]` and any `size-` class. The stack-on-phones
 * width is passed over: it holds at 480px and under, so a drag's width still shows.
 */
function widthClass(className: string): string | null | Fixed {
  let last: string | null = null;
  for (const token of className.split(SPACES)) {
    if (token === STACK_WIDTH_CLASS) {
      continue;
    }
    if (ARBITRARY_PROPERTY.test(token)) {
      return "fixed";
    }
    const variants = token.split(":");
    const utility = variants.pop() ?? "";
    const bare = utility.replace(BANGS, "");
    if (bare.startsWith("size-")) {
      return "fixed";
    }
    if (bare.startsWith("w-")) {
      if (variants.length > 0 || bare !== utility) {
        return "fixed";
      }
      last = bare;
    }
  }
  return last;
}

function classWidth(token: string): DeclaredWidth | Fixed {
  if (token === "w-full") {
    return 100;
  }
  if (token === "w-auto") {
    return null;
  }
  const fraction = FRACTION.exec(token);
  if (fraction) {
    return (100 * Number(fraction[1])) / Number(fraction[2]);
  }
  const arbitrary = ARBITRARY_VALUE.exec(token)?.[1];
  return arbitrary === undefined ? "fixed" : percentOrAuto(arbitrary);
}

/**
 * The first of these that is set: the inline `width`, the last `w-` class, the
 * `width` prop. As for padding, a `className` that isn't a literal is not seen.
 */
function declaredWidth(column: CanvasNode): DeclaredWidth | Fixed {
  const props = column.props ?? [];
  const style = props.find((p) => p.name === "style");
  if (style && style.kind !== "style") {
    return "fixed";
  }
  const entries = style?.entries ?? [];
  const inline = entries.filter((e) => e.key === "width").length;
  // The engine rewrites the first of two, and the last is what renders.
  if (inline > 1 || entries.some((e) => e.key === "..." || e.key === "?")) {
    return "fixed";
  }
  const className = props.find((p) => p.name === "className");
  const token = widthClass(
    className?.kind === "literal" && typeof className.value === "string"
      ? className.value
      : ""
  );
  if (token === "fixed") {
    return "fixed";
  }
  if (inline === 1) {
    const read = readStyle(props, "width");
    return read.kind === "value" ? percentOrAuto(read.value) : "fixed";
  }
  if (token !== null) {
    return classWidth(token);
  }
  const prop = props.find((p) => p.name === "width");
  if (!prop) {
    return null;
  }
  // A percentage here is a hint the style a drag writes beats.
  return prop.kind === "literal" && PERCENT.test(String(prop.value))
    ? null
    : "fixed";
}

/** A React Email element of this tag that `setColumns` can work on. */
const isPlain = (node: CanvasNode) =>
  takesStyle(node) &&
  node.origin === "react-email" &&
  !(node.props ?? []).some((p) => p.name === "...");

export type ColumnEdges = {
  row: CanvasNode;
  columns: CanvasNode[];
  /** Each Column's declared width. */
  declared: DeclaredWidth[];
  /** The edges that can be dragged: `i` is between columns `i` and `i + 1`. */
  edges: number[];
};

/** The Row the selected block shows columns of, when its edges can be dragged. */
export function draggableColumns(
  tree: CanvasTree,
  node: CanvasNode
): ColumnEdges | null {
  const row = columnsRow(tree, node);
  if (!(row && isPlain(row))) {
    return null;
  }
  const columns: CanvasNode[] = [];
  for (const id of row.childIds) {
    const child = nodeById(tree, id);
    if (child?.tag === "Column" && isPlain(child)) {
      columns.push(child);
    } else if (
      !(child?.kind === "text" && ASCII_SPACE.test(child.value ?? ""))
    ) {
      return null;
    }
  }
  if (columns.length < 2 || columns.length > MAX_COLUMNS) {
    return null;
  }
  const declared = columns.map(declaredWidth);
  return declared.every((width) => width !== "fixed")
    ? {
        row,
        columns,
        declared,
        edges: columns.slice(1).map((_, i) => i),
      }
    : null;
}

/**
 * Whether every cell is drawn and they run left to right without overlap, which
 * a Row's don't when it runs right to left. A hidden cell measures nothing at
 * all; an empty one still has its row's height.
 */
export const drawnLeftToRight = (
  cells: { x: number; width: number; height: number }[]
) =>
  cells.every(
    (cell, i) =>
      cell.height > 0 &&
      (i === 0 || cell.x >= cells[i - 1].x + cells[i - 1].width)
  );

const total = (widths: number[]) => widths.reduce((sum, w) => sum + w, 0);

/**
 * The widths a drag starts from, in percent of the cells' summed width: the
 * declared ones when each is within a point of the screen, so that the columns
 * that aren't dragged keep their number, else what is on screen.
 */
export function startWidths(
  declared: DeclaredWidth[],
  cells: number[]
): number[] {
  const across = total(cells);
  const onScreen = cells.map((w) => (100 * w) / across);
  if (!declared.every((width) => width !== null)) {
    return onScreen;
  }
  const sum = total(declared);
  const scaled = declared.map((width) => (100 * width) / sum);
  return scaled.every((w, i) => Math.abs(w - onScreen[i]) <= NEAR_PERCENT)
    ? scaled
    : onScreen;
}

/**
 * Whole percents that add to 100, none under 1. The edges are rounded, not the
 * widths, so an edge that didn't move rounds as it did.
 */
export function wholePercents(widths: number[]): number[] {
  let run = 0;
  let last = 0;
  const whole = widths.map((width, i) => {
    run += width;
    // Cleared of the float error that would tip an edge at a half.
    const edge =
      i === widths.length - 1 ? 100 : Math.round(Math.round(run * 1e6) / 1e6);
    const own = edge - last;
    last = edge;
    return own;
  });
  for (let none = whole.indexOf(0); none !== -1; none = whole.indexOf(0)) {
    whole[whole.indexOf(Math.max(...whole))] -= 1;
    whole[none] = 1;
  }
  return whole;
}

export type ColumnTravel = {
  /** How far the edge is from where it was, stopped by the two columns' minimum. */
  px: number;
  /** What a release now would leave: whole percents for every Column. */
  widths: number[];
  writes: boolean;
};

/**
 * Edge `edge` after the pointer has travelled `dx` from the press. `across` is
 * the cells' summed width, `start` the widths there in percent of it.
 */
export function dragEdge(
  start: number[],
  edge: number,
  dx: number,
  across: number
): ColumnTravel {
  const left = start[edge];
  const right = start[edge + 1];
  const moved = Math.max(
    Math.min(MIN_PERCENT, left) - left,
    Math.min((100 * dx) / across, right - Math.min(MIN_PERCENT, right))
  );
  const px = (moved * across) / 100;
  const before = wholePercents(start);
  if (Math.abs(dx) < DEAD_ZONE_PX) {
    return { px, widths: before, writes: false };
  }
  const next = [...start];
  next[edge] += moved;
  next[edge + 1] -= moved;
  const widths = wholePercents(next);
  return { px, widths, writes: widths.some((w, i) => w !== before[i]) };
}

/** What a drag was pressed on: a write is dropped if any of it has changed. */
export type PressedRow = { path: string; declared: DeclaredWidth[] };

/** The write of every Column's width in the selected block's Row, which stays selected. */
export function columnsEdit(
  pressed: PressedRow,
  widths: number[]
): EditBuilder {
  return selectedEdit((node, tree) => {
    const now = draggableColumns(tree, node);
    const same =
      now !== null &&
      pathOf(now.row.id) === pressed.path &&
      now.declared.length === pressed.declared.length &&
      now.declared.every((width, i) => width === pressed.declared[i]);
    return same
      ? {
          ops: [{ op: "setColumns", id: now.row.id, widths }],
          select: { kind: "path", path: pathOf(node.id) },
        }
      : null;
  });
}
