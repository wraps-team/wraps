// Rich text inside a block. `parseInline` reads a block's runs, which `GET /tree` doesn't carry;
// `setInline` (an op, see ops.ts) writes them back.
import { parseEntry } from "../parse";
import type { ModuleSet } from "../types";
import { type ParsedInline, parseInlineOf } from "./analyze";

export type { InlineMark, InlineRun, ParsedInline } from "./analyze";
export { inlineMarkSchema, inlineRunSchema, inlineRunsSchema } from "./schema";

/**
 * The runs of the block `id` (an element id from `parse`), or `{ ok: false, reason }` when the block can't be
 * edited as rich text (it holds a non-mark element, a fragment, preformatted text, ...). Runs from here are the
 * `runs` a `setInline` op takes: the marks' `key`s let an edit keep a kept element's exact opening tag.
 */
export function parseInline(moduleSet: ModuleSet, id: string): ParsedInline {
  const tree = parseEntry(moduleSet);
  const n = tree.nodes.get(id);
  if (!n || (n.kind !== "element" && n.kind !== "libraryComponent")) {
    return { ok: false, reason: `no element ${id}` };
  }
  if (n.isFragment || n.selfClosing) {
    return { ok: false, reason: "not a block with children" };
  }
  return parseInlineOf(tree, n);
}
