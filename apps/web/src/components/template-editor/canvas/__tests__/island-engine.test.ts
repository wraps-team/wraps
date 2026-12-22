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
import { EditorState, TextSelection } from "prosemirror-state";
import { describe, expect, it } from "vitest";
import {
  depthHints,
  docToRuns,
  MARK_RANK,
  makeSchema,
  runsToDoc,
} from "../island/schema";
import {
  isStringOnly,
  newMarkFits,
  type StringOnlyRule,
  touchesStringOnly,
} from "../island/string-only";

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

/**
 * What the island lets a block take: the string-only rule for its marks, and whether the block itself takes marks
 * (not plain, not string-only) and variables (not string-only).
 */
type Rules = StringOnlyRule & { marks: boolean; vars: boolean };

type Block = {
  id: string;
  runs: InlineRun[];
  stringOnly: boolean;
  rule: Rules;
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
        stringOnly: b.stringOnly,
        rule: {
          keys: b.stringOnlyKeys,
          newTypes: b.newStringOnlyMarks,
          marks: !(b.plain || b.stringOnly),
          vars: !b.stringOnly,
        },
      });
    }
  }
  return [...seen.values()];
}

function corpus(): { entry: string; ms: ModuleSet }[] {
  const all = files(CORPUS);
  return Object.keys(all)
    .filter((p) => /^templates\/[^_/][^/]*\.tsx$/.test(p))
    .sort()
    .map((entry) => ({ entry, ms: { entry, files: all } }));
}

/** The island's runs for a doc built from `runs` and then changed by `change`. */
function island(runs: InlineRun[], change?: (r: InlineRun[]) => InlineRun[]) {
  const schema = makeSchema();
  const doc = runsToDoc(schema, change ? change(runs) : runs);
  return docToRuns(doc, depthHints(runs));
}

type IslandEdit = (state: EditorState) => EditorState | null;

/** The island's runs after an edit of the block's doc (null: the edit doesn't apply here). */
function islandEdit(runs: InlineRun[], edit: IslandEdit): InlineRun[] | null {
  const state = EditorState.create({ doc: runsToDoc(makeSchema(), runs) });
  const next = edit(state);
  return next ? docToRuns(next.doc, depthHints(runs)) : null;
}

const keyed = (rule: StringOnlyRule) => (m: Mark) => isStringOnly(m, rule);

/** Steps of a multi-mark edit the island's rules turned down (`string-only.ts`), by edit. */
const turnedDown = new Map<string, number>();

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
 * `type` added over `from`-`to` the way the toolbar does (the link field's addMark, else the mark button's toggle),
 * or null where the island's rules turn it down: the block takes no marks, the selection touches a string-only mark,
 * or a new link would be a string-only element with something nested in it.
 */
function markRange(
  state: EditorState,
  type: string,
  from: number,
  to: number,
  rule: Rules
): EditorState | null {
  const markType = state.schema.marks[type];
  const selected = state.apply(
    state.tr.setSelection(TextSelection.create(state.doc, from, to))
  );
  if (!(markType && rule.marks) || touchesStringOnly(selected, rule)) {
    return null;
  }
  if (type === "link") {
    if (
      rule.newTypes.includes("link") &&
      !newMarkFits(selected, markType, from, to)
    ) {
      return null;
    }
    return selected.apply(
      selected.tr.addMark(
        from,
        to,
        markType.create({ href: "https://wraps.dev/new", key: null })
      )
    );
  }
  let out: EditorState | null = null;
  toggleMark(markType)(selected, (tr) => {
    out = selected.apply(tr);
  });
  return out;
}

/**
 * Up to four characters of the first text the island takes marks on (outside every string-only mark), given each
 * of `types` in turn; a step the island turns down leaves the text as it was. Two types on one range have the same
 * reach and no source depth: the engine's rank decides.
 */
function addMarks(types: string[], rule: Rules): IslandEdit {
  return (state) => {
    const t = texts(state.doc).find(
      ({ node }) =>
        (node.text?.length ?? 0) >= 2 &&
        !node.marks.some(keyed(rule)) &&
        // The link field on a link edits that link's whole extent; this adds a new one.
        !(
          types.includes("link") &&
          node.marks.some((m) => m.type.name === "link")
        )
    );
    if (!t) {
      return null;
    }
    const from = t.pos;
    const to = t.pos + Math.min(4, t.node.text?.length ?? 0);
    let next = state;
    for (const type of types) {
      const after = markRange(next, type, from, to, rule);
      if (after) {
        next = after;
      } else {
        const name = types.join("+");
        turnedDown.set(name, (turnedDown.get(name) ?? 0) + 1);
      }
    }
    return next;
  };
}

/**
 * A `{{plan}}` chip at `pos` with the marks there, as the island inserts one, or null where its rules turn it down
 * (a string-only block, or the caret touches a string-only mark).
 */
function varAt(
  state: EditorState,
  pos: number,
  rule: Rules
): EditorState | null {
  const caret = state.apply(
    state.tr.setSelection(TextSelection.create(state.doc, pos))
  );
  if (!rule.vars || touchesStringOnly(caret, rule)) {
    return null;
  }
  const chip = state.schema.nodes.variable?.create(
    { src: "{{plan}}" },
    null,
    state.doc.resolve(pos).marks()
  );
  return chip ? caret.apply(caret.tr.insert(pos, chip)) : null;
}

/** The first text of two or more characters that `ok` accepts, with its position. */
const firstText = (state: EditorState, ok: (n: PMNode) => boolean) =>
  texts(state.doc).find(
    ({ node }) => (node.text?.length ?? 0) >= 2 && ok(node)
  );

/** A variable after the first character of the first text outside every string-only mark. */
function addVar(rule: Rules): IslandEdit {
  return (state) => {
    const t = firstText(state, (n) => !n.marks.some(keyed(rule)));
    if (t && !rule.vars) {
      turnedDown.set(
        "var-in-string-only-block",
        (turnedDown.get("var-in-string-only-block") ?? 0) + 1
      );
    }
    return t ? varAt(state, t.pos + 1, rule) : null;
  };
}

/** A variable inside the first kept string-only mark; the island turns it down, so the text stays as it was. */
function varInStringOnly(rule: Rules): IslandEdit {
  return (state) => {
    const t = firstText(state, (n) => n.marks.some(keyed(rule)));
    if (!t) {
      return null;
    }
    const next = varAt(state, t.pos + 1, rule);
    if (!next) {
      turnedDown.set(
        "var-in-string-only",
        (turnedDown.get("var-in-string-only") ?? 0) + 1
      );
    }
    return next ?? state;
  };
}

/** A new link on the first free text, then a variable inside it (turned down where a new link is an `A`). */
function linkThenVar(rule: Rules): IslandEdit {
  return (state) => {
    const linked = addMarks(["link"], rule)(state);
    if (!linked) {
      return null;
    }
    const t = firstText(linked, (n) =>
      n.marks.some((m) => m.type.name === "link" && !m.attrs.key)
    );
    if (!t) {
      return linked;
    }
    const next = varAt(linked, t.pos + 1, rule);
    if (!next) {
      turnedDown.set("link+var", (turnedDown.get("link+var") ?? 0) + 1);
    }
    return next ?? linked;
  };
}

/**
 * A new mark over exactly the extent of the first kept mark (not string-only, not a link): the same reach as the
 * kept one, so the kept mark's source depth decides the nesting.
 */
function overKept(rule: Rules): IslandEdit {
  return (state) => {
    const children: { node: PMNode; pos: number }[] = [];
    state.doc.forEach((node, pos) => {
      children.push({ node, pos });
    });
    for (const [i, c] of children.entries()) {
      const kept = c.node.marks.find(
        (m) => m.attrs.key && !keyed(rule)(m) && m.type.name !== "link"
      );
      if (!kept) {
        continue;
      }
      let end = c.pos + c.node.nodeSize;
      for (const n of children.slice(i + 1)) {
        if (!kept.isInSet(n.node.marks)) {
          break;
        }
        end = n.pos + n.node.nodeSize;
      }
      return markRange(
        state,
        kept.type.name === "italic" ? "bold" : "italic",
        c.pos,
        end,
        rule
      );
    }
    return null;
  };
}

/** A kept mark (one the source wrote) stretched one character over the text after it. */
function extendKept(rule: Rules): IslandEdit {
  return (state) => {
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
          !keyed(rule)(m) &&
          !m.isInSet(b.node.marks) &&
          !b.node.marks.some(keyed(rule))
      );
      if (kept) {
        return state.apply(state.tr.addMark(b.pos, b.pos + 1, kept));
      }
    }
    return null;
  };
}

const ISLAND_MARKS = ["bold", "italic", "underline", "strike", "link"];
const EDITS = [
  ...ISLAND_MARKS,
  "kept",
  "bold+italic",
  "link+bold",
  "bold+link",
  "over-kept",
  "var",
  "link+var",
];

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

  // Every edit kind on every block of a template: about 1.6 s of CPU a template
  // on average, 72 s for the corpus (46 templates), too much for every local run.
  // A local run walks every 4th template; CI (test.yml sets `CORPUS_FULL`) and
  // `pnpm test:corpus-full` walk them all. One test per template, so a failure names its template and
  // the work is not one test of minutes. The timeout only has to outlast the
  // wall time a loaded machine needs for the CPU a template costs: this is
  // synchronous work, which Vitest cannot interrupt, and the test asserts
  // correctness, not speed.
  const FULL = process.env.CORPUS_FULL === "1";
  const SAMPLE_EVERY = 4;
  const allEntries = corpus();
  const entries = allEntries.filter((_, i) => FULL || i % SAMPLE_EVERY === 0);
  const TEMPLATE_WALL_ALLOWANCE_MS = 300_000;
  const tried = new Map<string, number>();
  let stringOnlyBlocks = 0;
  let walked = 0;

  it.each(entries)(
    "on every block of $entry, string-only and plain ones too, each toolbar mark, two marks on one range, a mark over a kept mark's extent, a stretched kept mark and a variable are runs setInline accepts",
    ({ entry, ms }) => {
      const refused: string[] = [];
      const hash = bundleHash(ms);
      for (const b of blocks(ms)) {
        if (b.stringOnly) {
          stringOnlyBlocks++;
        }
        const { rule } = b;
        const edits: [string, IslandEdit][] = [
          ...ISLAND_MARKS.map(
            (m) => [m, addMarks([m], rule)] as [string, IslandEdit]
          ),
          ["kept", extendKept(rule)],
          ["bold+italic", addMarks(["bold", "italic"], rule)],
          ["link+bold", addMarks(["link", "bold"], rule)],
          ["bold+link", addMarks(["bold", "link"], rule)],
          ["over-kept", overKept(rule)],
          ["var", addVar(rule)],
          ["var-in-string-only", varInStringOnly(rule)],
          ["link+var", linkThenVar(rule)],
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
      walked++;
      expect(refused).toEqual([]);
    },
    TEMPLATE_WALL_ALLOWANCE_MS
  );

  it("the walk above tried every kind of edit, and the island turned down what it must", (ctx) => {
    // Run alone with -t, the walk did not happen and there is nothing to count.
    if (walked !== entries.length) {
      ctx.skip();
    }
    // The floors were set for the whole corpus. A sample holds no floor but "it
    // happened at all". The two counts of what exists only where a string-only
    // mark or block does are skipped in sample mode, by name below: the sample
    // may hold no such block (the corpus has 9), and a floor of -1 would pass
    // whatever the data was.
    const floor = (whole: number) => (FULL ? whole : 0);
    // Where a new link is an <A>, the island turns down bold on it, and a link on bold of the same reach.
    expect(turnedDown.get("link+bold") ?? 0).toBeGreaterThan(floor(50));
    expect(turnedDown.get("bold+link") ?? 0).toBeGreaterThan(floor(50));
    // No variable goes inside a string-only mark, kept or new. (Full walk only.)
    if (FULL) {
      expect(turnedDown.get("var-in-string-only") ?? 0).toBeGreaterThan(20);
    }
    expect(turnedDown.get("link+var") ?? 0).toBeGreaterThan(floor(50));
    // Nor in a string-only block, which takes no marks either.
    if (FULL) {
      expect(stringOnlyBlocks).toBeGreaterThan(5);
    }
    expect(turnedDown.get("bold") ?? 0).toBeGreaterThanOrEqual(
      stringOnlyBlocks
    );
    expect(turnedDown.get("var-in-string-only-block") ?? 0).toBe(
      stringOnlyBlocks
    );
    for (const name of EDITS) {
      expect(tried.get(name) ?? 0, name).toBeGreaterThan(floor(50));
    }
  });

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
