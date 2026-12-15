// Rich text inside a block. `parseInline` reads a block's runs, which `GET /tree` doesn't carry;
// `setInline` (an op, see ops.ts) writes them back. `inlineBlockFor` is the editor's read: it takes any node id
// (a click lands on the innermost element, which can be a mark) and answers for the text block around it.
import { type EntryTree, type IElement, parseEntry, pathOf } from "../parse";
import type { ModuleSet } from "../types";
import {
  analyzeBlock,
  elementAt,
  type ParsedInline,
  parseInlineOf,
  textBlocks,
  unitsToRuns,
} from "./analyze";
import { blockSigOf, resolveVocab, vocabOf } from "./vocab";

export type { InlineMark, InlineRun, ParsedInline } from "./analyze";
export { inlineMarkSchema, inlineRunSchema, inlineRunsSchema } from "./schema";

/** Why a block can't be a `setInline` target, before its children are read; null when it can. */
function notABlock(n: IElement): string | null {
  return n.isFragment || n.selfClosing ? "not a block with children" : null;
}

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
  const reason = notABlock(n);
  if (reason) {
    return { ok: false, reason };
  }
  return parseInlineOf(tree, n);
}

export type InlineBlock =
  | { ok: false; reason: string }
  | { ok: false; reason: string; blockId: string }
  | (Extract<ParsedInline, { ok: true }> & {
      blockId: string;
      /** Keys of the marks whose element is string-only (site-kit `A`, `Code`): nothing may nest inside them. */
      stringOnlyKeys: string[];
      /**
       * Mark types a new mark of which `setInline` would write as a string-only element in this block (a template
       * that links with site-kit's `A`): nothing may nest inside such a new mark either.
       */
      newStringOnlyMarks: string[];
      /** Each mark's `key` -> its element's tree id (its `data-node-id` in a `nodeIds` render). */
      keyNodeIds: Record<string, string>;
    });

/** The text block (`textBlocks`: outermost text-bearing elements) that is `id` or holds it. */
function blockAround(tree: EntryTree, id: string): IElement | null {
  const path = pathOf(id);
  return (
    textBlocks(tree).find((b) => {
      const p = pathOf(b.id);
      return path === p || path.startsWith(`${p}.`);
    }) ?? null
  );
}

/**
 * The text block that is the node `id` or one of its ancestors, with its runs (`parseInline` of that block), the
 * keys of its string-only marks, and each mark key's element id. `{ ok: false, reason }` with no `blockId` when no
 * text block encloses `id`; with `blockId` when the block can't be edited as rich text.
 */
export function inlineBlockFor(moduleSet: ModuleSet, id: string): InlineBlock {
  const tree = parseEntry(moduleSet);
  if (!tree.nodes.has(id)) {
    return { ok: false, reason: `no node ${id}` };
  }
  const block = blockAround(tree, id);
  if (!block) {
    return { ok: false, reason: "not inside a text block" };
  }
  const blockId = block.id;
  const refused = notABlock(block);
  if (refused) {
    return { ok: false, reason: refused, blockId };
  }
  const a = analyzeBlock(tree, block);
  if (a.reason) {
    return { ok: false, reason: a.reason, blockId };
  }
  const stringOnlyKeys: string[] = [];
  const keyNodeIds: Record<string, string> = {};
  for (const [key, c] of a.els) {
    if (c.info?.stringOnly) {
      stringOnlyKeys.push(key);
    }
    const el = elementAt(tree, c.el.start ?? 0);
    if (el) {
      keyNodeIds[key] = el.id;
    }
  }
  return {
    ok: true,
    blockId,
    runs: unitsToRuns(a.units),
    codeAtoms: a.codeAtoms,
    comments: a.comments,
    plain: a.plain,
    stringOnly: a.stringOnly,
    blockMark: a.blockMark,
    stringOnlyKeys,
    newStringOnlyMarks: newStringOnlyMarks(tree, a.root.el),
    keyNodeIds,
  };
}

/** The mark types whose new element in a block like `el` would be string-only (the vocabulary `setInline` uses). */
function newStringOnlyMarks(
  tree: EntryTree,
  el: Parameters<typeof blockSigOf>[1]
): string[] {
  const vocab = resolveVocab(vocabOf(tree), blockSigOf(tree, el));
  return Object.keys(vocab)
    .filter((type) => vocab[type]?.stringOnly)
    .sort();
}
