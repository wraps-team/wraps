// Alignment, per kind of block: what a press writes so the block a person sees
// moves, and which way it reads back from the node that write targets.

import { readStyle, type StyleRead } from "@wraps/template-engine/style-read";
import { type CanvasNode, type CanvasTree, takesStyle } from "./canvas-api";
import { placementOf } from "./insert-items";
import type { CanvasEdit } from "./use-canvas-editor";

export type AlignValue = "left" | "center" | "right";

type AlignRead = {
  /** `""` when no item is pressed. */
  pressed: AlignValue | "";
  /** The write would be refused, or render nothing. */
  disabled: boolean;
};

/** An `<Img>` is a block, so only its side margins move it: left, right. */
const MARGINS = {
  left: ["0", "auto"],
  center: ["auto", "auto"],
  right: ["auto", "0"],
} as const;

const AUTO_TOKEN = /^m[lr]-auto$/;
const ZERO_TOKEN = /^m[lr]-0$/;

/** Why a library component can't be styled, or aligned, from here. */
export const LIBRARY_STYLES = "Styles of this component live in its own file";

const asAlign = (value: unknown): AlignValue | "" =>
  value === "left" || value === "center" || value === "right" ? value : "";

const styleOp = (id: string, key: string, value: string) => ({
  op: "setStyle",
  id,
  key,
  value,
});
const alignProp = (id: string, value: AlignValue) => ({
  op: "setProp",
  id,
  name: "align",
  value,
});

/**
 * A `<Button>` is inline, so only its parent's `textAlign` moves it. Null for a
 * parent that can't take that style.
 */
function buttonParent(tree: CanvasTree, node: CanvasNode): CanvasNode | null {
  const parent = placementOf(tree, node.id)?.parent;
  return parent && takesStyle(parent) ? parent : null;
}

function textAlignOf(node: CanvasNode): AlignRead {
  const read = readStyle(node.props ?? [], "textAlign");
  return {
    pressed: read.kind === "value" ? asAlign(read.value) : "",
    disabled: read.kind === "code",
  };
}

function marginOf(read: StyleRead): "auto" | "zero" | null {
  if (read.kind === "value") {
    if (read.value === "auto") {
      return "auto";
    }
    return read.value === "0" || read.value === "0px" ? "zero" : null;
  }
  if (read.kind === "token") {
    if (AUTO_TOKEN.test(read.token)) {
      return "auto";
    }
    return ZERO_TOKEN.test(read.token) ? "zero" : null;
  }
  return null;
}

function imageAlignOf(node: CanvasNode): AlignRead {
  const left = readStyle(node.props ?? [], "marginLeft");
  const right = readStyle(node.props ?? [], "marginRight");
  const sides = `${marginOf(left)} ${marginOf(right)}`;
  const pressed = {
    "zero auto": "left",
    "auto auto": "center",
    "auto zero": "right",
  }[sides];
  return {
    pressed: asAlign(pressed),
    disabled: left.kind === "code" || right.kind === "code",
  };
}

export function alignRead(tree: CanvasTree, node: CanvasNode): AlignRead {
  switch (node.tag) {
    case "Column": {
      // A `<td>`: its own `align` prop moves what is in it.
      const align = node.props?.find((p) => p.name === "align");
      return {
        pressed: align?.kind === "literal" ? asAlign(align.value) : "",
        disabled: align?.kind === "code",
      };
    }
    case "Img": {
      const read = imageAlignOf(node);
      // A press also writes the Column's `align`, which is refused over code.
      const parent = placementOf(tree, node.id)?.parent;
      const cell = parent?.tag === "Column" ? alignRead(tree, parent) : null;
      return cell?.disabled ? { ...read, disabled: true } : read;
    }
    case "Button": {
      const parent = buttonParent(tree, node);
      return parent ? textAlignOf(parent) : { pressed: "", disabled: true };
    }
    default:
      return textAlignOf(node);
  }
}

/** One edit that aligns the selected block; the selection stays on it. */
export function alignEdit(value: AlignValue) {
  return (node: CanvasNode, tree: CanvasTree): CanvasEdit | null => {
    switch (node.tag) {
      case "Column":
        return { ops: [alignProp(node.id, value)] };
      case "Img": {
        const [left, right] = MARGINS[value];
        const ops: unknown[] = [
          styleOp(node.id, "marginLeft", left),
          styleOp(node.id, "marginRight", right),
        ];
        // Outlook on Windows ignores auto margins; the cell's `align` covers it.
        const parent = placementOf(tree, node.id)?.parent;
        if (parent?.kind === "element" && parent.tag === "Column") {
          ops.push(alignProp(parent.id, value));
        }
        return { ops };
      }
      case "Button": {
        const parent = buttonParent(tree, node);
        return parent
          ? { ops: [styleOp(parent.id, "textAlign", value)] }
          : null;
      }
      default:
        return { ops: [styleOp(node.id, "textAlign", value)] };
    }
  };
}

/** The line under the alignment control, or null. */
export function alignHint(tree: CanvasTree, node: CanvasNode): string | null {
  const parent = node.tag === "Button" ? buttonParent(tree, node) : null;
  if (node.tag === "Button" && !parent) {
    return "This button's container can't be aligned here.";
  }
  if (alignRead(tree, node).disabled) {
    return "Set in code";
  }
  // The write is on the parent, so the block's neighbours move with it.
  return parent
    ? `Aligns everything in this ${parent.tag?.toLowerCase()}.`
    : null;
}
