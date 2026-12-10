/**
 * @vitest-environment node
 */

// The island's runs against the real engine: what the island sends must be runs `setInline` accepts, and a block it
// didn't change must come back exactly as the engine read it (ProseMirror reorders marks, see `canonicalMarks`).
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  apply,
  bundleHash,
  type InlineRun,
  inlineBlockFor,
  type ModuleSet,
  parse,
} from "@wraps/template-engine";
import { MARK_TYPES } from "@wraps/template-engine/inline-schema";
import { toggleMark } from "prosemirror-commands";
import type { Mark, Node as PMNode } from "prosemirror-model";
import {
  EditorState,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import { describe, expect, it } from "vitest";
import {
  depthHints,
  docToRuns,
  MARK_RANK,
  makeSchema,
  runsToDoc,
} from "../island/schema";

const CORPUS = resolve(
  import.meta.dirname,
  "../../../../../../../packages/template-engine/test/fixtures/corpus"
);

function files(dir: string, root = dir): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      Object.assign(out, files(p, root));
    } else if (/\.tsx?$/.test(e.name)) {
      out[relative(root, p)] = readFileSync(p, "utf8");
    }
  }
  return out;
}

type Block = {
  id: string;
  runs: InlineRun[];
  marksAllowed: boolean;
  stringOnlyKeys: string[];
};

/** Every text block of a module set, with the runs the engine reads for it and what the island lets it take. */
function blocks(ms: ModuleSet): Block[] {
  const seen = new Map<string, Block>();
  for (const id of parse(ms).nodes.keys()) {
    const b = inlineBlockFor(ms, id);
    if (b.ok && !seen.has(b.blockId)) {
      seen.set(b.blockId, {
        id: b.blockId,
        runs: b.runs,
        marksAllowed: !(b.plain || b.stringOnly),
        stringOnlyKeys: b.stringOnlyKeys,
      });
    }
  }
  return [...seen.values()];
}

function corpus(): { entry: string; ms: ModuleSet }[] {
  const all = files(CORPUS);
  return Object.keys(all)
    .filter((p) => /^templates\/[^_/][^/]*\.tsx$/.test(p))
    .map((entry) => ({ entry, ms: { entry, files: all } }));
}

/** The island's runs for a doc built from `runs` and then changed by `change`. */
function island(runs: InlineRun[], change?: (r: InlineRun[]) => InlineRun[]) {
  const schema = makeSchema();
  const doc = runsToDoc(schema, change ? change(runs) : runs);
  return docToRuns(doc, depthHints(runs));
}

/** The island's runs after a ProseMirror transaction on the block's doc (null: the edit doesn't apply here). */
function islandEdit(
  runs: InlineRun[],
  edit: (state: EditorState) => Transaction | null
): InlineRun[] | null {
  const state = EditorState.create({ doc: runsToDoc(makeSchema(), runs) });
  const tr = edit(state);
  return tr ? docToRuns(tr.doc, depthHints(runs)) : null;
}

const keyed = (keys: string[]) => (m: Mark) =>
  Boolean(m.attrs.key) && keys.includes(m.attrs.key);

/** The block's text nodes with their positions. */
function texts(doc: PMNode): { node: PMNode; pos: number }[] {
  const out: { node: PMNode; pos: number }[] = [];
  doc.descendants((node, pos) => {
    if (node.isText) {
      out.push({ node, pos });
    }
  });
  return out;
}

/**
 * Up to four characters of the first text the island takes marks on (outside every string-only mark), as the
 * toolbar's mark buttons would act on them.
 */
function addMark(type: string, keys: string[]) {
  return (state: EditorState): Transaction | null => {
    const markType = state.schema.marks[type];
    const t = texts(state.doc).find(
      ({ node }) =>
        (node.text?.length ?? 0) >= 2 &&
        !node.marks.some(keyed(keys)) &&
        // The link field on a link edits that link's whole extent; this adds a new one.
        !(type === "link" && node.marks.some((m) => m.type.name === "link"))
    );
    if (!(t && markType)) {
      return null;
    }
    const from = t.pos;
    const to = t.pos + Math.min(4, t.node.text?.length ?? 0);
    if (type === "link") {
      return state.tr.addMark(
        from,
        to,
        markType.create({ href: "https://wraps.dev/new", key: null })
      );
    }
    let out: Transaction | null = null;
    const selected = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, from, to))
    );
    toggleMark(markType)(selected, (tr) => {
      out = tr;
    });
    return out;
  };
}

/** A kept mark (one the source wrote) stretched one character over the text after it. */
function extendKept(keys: string[]) {
  return (state: EditorState): Transaction | null => {
    const all = texts(state.doc);
    for (let i = 0; i + 1 < all.length; i++) {
      const a = all[i];
      const b = all[i + 1];
      if (!(a && b) || a.pos + a.node.nodeSize !== b.pos) {
        continue;
      }
      const kept = a.node.marks.find(
        (m) =>
          m.attrs.key &&
          !keyed(keys)(m) &&
          !m.isInSet(b.node.marks) &&
          !b.node.marks.some(keyed(keys))
      );
      if (kept) {
        return state.tr.addMark(b.pos, b.pos + 1, kept);
      }
    }
    return null;
  };
}

const ISLAND_MARKS = ["bold", "italic", "underline", "strike", "link"];

const setInline = (ms: ModuleSet, id: string, runs: InlineRun[]) =>
  apply(ms, [{ op: "setInline", id, runs }], { bundleHash: bundleHash(ms) });

const ENTRY = "templates/t.tsx";
const one = (source: string): ModuleSet => ({
  entry: ENTRY,
  files: { [ENTRY]: source },
});

describe("the island's runs and the engine", () => {
  it("the island's mark order is the engine's", () => {
    expect(MARK_RANK).toEqual(MARK_TYPES);
  });

  it("every corpus block comes back through ProseMirror exactly as the engine read it", () => {
    let count = 0;
    const off: string[] = [];
    for (const { entry, ms } of corpus()) {
      for (const b of blocks(ms)) {
        count++;
        const back = island(b.runs);
        if (JSON.stringify(back) !== JSON.stringify(b.runs)) {
          off.push(`${entry} ${b.id}`);
        }
      }
    }
    expect(off).toEqual([]);
    expect(count).toBeGreaterThan(500);
  }, 120_000);

  it("on every corpus block, each mark the toolbar adds and a stretched kept mark are runs setInline accepts", () => {
    const tried = new Map<string, number>();
    const refused: string[] = [];
    for (const { entry, ms } of corpus()) {
      const hash = bundleHash(ms);
      for (const b of blocks(ms)) {
        if (!b.marksAllowed) {
          continue;
        }
        const edits: [string, (s: EditorState) => Transaction | null][] = [
          ...ISLAND_MARKS.map(
            (m) =>
              [m, addMark(m, b.stringOnlyKeys)] as [
                string,
                (s: EditorState) => Transaction | null,
              ]
          ),
          ["kept", extendKept(b.stringOnlyKeys)],
        ];
        for (const [name, edit] of edits) {
          const runs = islandEdit(b.runs, edit);
          if (!runs) {
            continue;
          }
          tried.set(name, (tried.get(name) ?? 0) + 1);
          try {
            apply(ms, [{ op: "setInline", id: b.id, runs }], {
              bundleHash: hash,
            });
          } catch (err) {
            refused.push(
              `${entry} ${b.id} ${name}: ${err instanceof Error ? err.message : err}`
            );
          }
        }
      }
    }
    expect(refused).toEqual([]);
    for (const name of [...ISLAND_MARKS, "kept"]) {
      expect(tried.get(name) ?? 0, name).toBeGreaterThan(50);
    }
  }, 300_000);

  it("a link inside a bold span, and bold over a variable and a line break, are runs setInline accepts", () => {
    const ms = one(`import { Html, Text } from "@react-email/components";
export default function T() {
  return (
    <Html>
      <Text>
        <strong>Everything is yours.</strong> Sends go through {"{{org}}"} now.
      </Text>
    </Html>
  );
}
`);
    const [b] = blocks(ms);
    if (!b) {
      throw new Error("no block");
    }
    const bold = { type: "bold" as const };
    const runs = island(b.runs, (r) => [
      ...r,
      { type: "text", text: "today. See the ", marks: [bold] },
      {
        type: "text",
        text: "docs",
        marks: [{ type: "link", href: "https://wraps.dev/docs" }, bold],
      },
      { type: "text", text: " for ", marks: [bold] },
      { type: "var", src: "{{plan}}", marks: [bold] },
      { type: "br", marks: [bold] },
      { type: "text", text: "Second line", marks: [bold] },
    ]);
    const res = setInline(ms, b.id, runs);
    const source = res.moduleSet.files[ENTRY] as string;
    expect(source).toContain('<Link href="https://wraps.dev/docs">docs</Link>');
    expect(source).toMatch(/<strong>\s*today\. See the/);
  });
});
