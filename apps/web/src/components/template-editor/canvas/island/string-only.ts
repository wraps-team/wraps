// Which marks take nothing nested. `setInline` writes some elements as string-only components (site-kit's `A` and
// `Code` take `children: string`), so it refuses a run that nests anything inside one. That is a kept mark whose key
// the read lists in `stringOnlyKeys`, or a new mark of a type the read lists in `newStringOnlyMarks` (a template
// that links with `A` gets an `A` for a new link too). The island keeps edits inside those rules, so a commit the
// engine would refuse, and the session's text with it, can't be made.
import type { Mark, MarkType, Node as PMNode } from "prosemirror-model";
import type { EditorState } from "prosemirror-state";

export type StringOnlyRule = {
  /** Keys of kept marks whose element is string-only. */
  keys: readonly string[];
  /** Mark types whose new element would be string-only. */
  newTypes: readonly string[];
};

export function isStringOnly(m: Mark, rule: StringOnlyRule): boolean {
  const key = m.attrs.key as string | null | undefined;
  return key ? rule.keys.includes(key) : rule.newTypes.includes(m.type.name);
}

/** Whether the selection touches a run inside a string-only mark (the caret next to one counts). */
export function touchesStringOnly(
  state: EditorState,
  rule: StringOnlyRule
): boolean {
  if (rule.keys.length === 0 && rule.newTypes.length === 0) {
    return false;
  }
  const hit = (marks: readonly Mark[]) =>
    marks.some((m) => isStringOnly(m, rule));
  const { from, to, $from } = state.selection;
  if (from === to) {
    return (
      hit($from.marks()) ||
      hit($from.nodeBefore?.marks ?? []) ||
      hit($from.nodeAfter?.marks ?? [])
    );
  }
  let found = false;
  state.doc.nodesBetween(from, to, (n) => {
    found ||= n.isInline && hit(n.marks);
    return !found;
  });
  return found;
}

/**
 * Whether a new mark of `type` over `from`-`to` can be written, when its element would be string-only: the range is
 * text only, and every other mark on it covers all of it and reaches past it, so the engine nests the new element
 * inside them rather than around them.
 */
export function newMarkFits(
  state: EditorState,
  type: MarkType,
  from: number,
  to: number
): boolean {
  if (from >= to) {
    return false;
  }
  const inline: PMNode[] = [];
  state.doc.nodesBetween(from, to, (n) => {
    if (n.isInline) {
      inline.push(n);
    }
    return true;
  });
  if (inline.length === 0 || inline.some((n) => !n.isText)) {
    return false;
  }
  const others = (n: PMNode) => n.marks.filter((m) => m.type !== type);
  const shared = others(inline[0] as PMNode);
  const uniform = inline.every((n) => {
    const marks = others(n);
    return (
      marks.length === shared.length && shared.every((m) => m.isInSet(marks))
    );
  });
  const before = state.doc.resolve(from).nodeBefore?.marks ?? [];
  const after = state.doc.resolve(to).nodeAfter?.marks ?? [];
  return uniform && shared.every((m) => m.isInSet(before) || m.isInSet(after));
}
