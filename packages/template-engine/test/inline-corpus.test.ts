// setInline over the 46-template corpus (the corpus gate's copy, engine CLAUDE.md rule 8):
//   (a) the block's own runs leave the source byte-identical, with an empty inverse;
//   (b) a forced full-children rewrite reads back as the same runs, and its inverse is exact;
//   (c) with every representable block rewritten at once, the template renders identical HTML;
//   (d) the spike's perturbations (type at start, middle and end; bold a word; link a word; unmark a mark;
//       delete across a mark edge) apply, and `apply(out, inverse, { allowInternal })` gives the input back byte for byte;
//   (e) a new link in a template that doesn't import Link adds the import, and undo removes it;
//   (f) a two-op public list [setInline A, setText B], and the reverse, round-trips.
// Case counts go to the console, and with CORPUS_TABLE=1 to node_modules/.cache/template-engine-reports/.
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  apply,
  bundleHash,
  type InlineRun,
  type ModuleSet,
  parse,
  parseInline,
  render,
} from "../src/index";
import {
  type Analysis,
  analyzeBlock,
  textBlocks,
  type Unit,
  unitsToRuns,
} from "../src/inline/analyze";
import { parseEntry } from "../src/parse";
import { CORPUS, corpusTemplates, loadFiles, writeReport } from "./helpers";
import { diffLines, undo } from "./inline-helpers";

// A seam on the planner: force the full-children fallback, and see whether the window planner fell back.
const seam = vi.hoisted(() => ({
  force: false,
  fallbacks: 0,
  plans: 0,
}));
vi.mock("../src/inline/plan", async (orig) => {
  const real = await orig<typeof import("../src/inline/plan")>();
  return {
    ...real,
    planInline: (...args: Parameters<typeof real.planInline>) => {
      const [doc, block, runs, env, opts] = args;
      const plan = real.planInline(doc, block, runs, env, {
        ...opts,
        forceFull: seam.force || opts?.forceFull,
      });
      seam.plans++;
      if (plan.fallback && !seam.force) {
        seam.fallbacks++;
      }
      return plan;
    },
  };
});

const files = loadFiles(CORPUS);
const templates = corpusTemplates();
const stripComments = (h: string) => h.replace(/<!-- -->/g, "");

type Perturbation = { kind: string; runs: InlineRun[] };
type Marked = Unit & { m: Unit["m"] };
const clone = (u: Unit): Marked => ({ ...u, m: u.m.map((m) => ({ ...m })) });
const noLink = (ms: Unit["m"]) => ms.filter((m) => m.type !== "link");

/** The spike's perturbations on a block's units (roundtrip.mjs). */
function perturbations(a: Analysis): Perturbation[] {
  const U = a.units;
  const out: { kind: string; units: Unit[] }[] = [];
  const ins = (k: number, kind: string) => {
    const prev = U[k - 1];
    const next = U[k];
    // like ProseMirror: typed text takes the marks before the cursor, except a link that ends there
    const linkOn = (u: Unit | undefined) => u?.m.find((m) => m.type === "link");
    let m: Unit["m"] = [];
    if (prev) {
      m =
        linkOn(prev) && linkOn(next)?.key === linkOn(prev)?.key
          ? prev.m
          : noLink(prev.m);
    } else if (next) {
      m = noLink(next.m);
    }
    const nu = U.slice(0, k).map(clone);
    nu.push({ t: "c", v: "X", m: m.map((x) => ({ ...x })), mk: "" });
    nu.push(...U.slice(k).map(clone));
    out.push({ kind, units: nu });
  };
  if (U.length) {
    ins(0, "type at start");
    ins(Math.floor(U.length / 2), "type in middle");
    ins(U.length, "type at end");
  }
  if (!(a.plain || a.stringOnly)) {
    const isPlainLetter = (u: Unit | undefined) =>
      !!u && u.t === "c" && /[A-Za-z]/.test(u.v) && !u.m.length;
    const words: [number, number][] = [];
    for (let i = 0; i < U.length; ) {
      if (isPlainLetter(U[i])) {
        let j = i;
        while (j < U.length && isPlainLetter(U[j])) {
          j++;
        }
        if (j - i >= 3) {
          words.push([i, j]);
        }
        i = j;
      } else {
        i++;
      }
    }
    const w = words[Math.floor(words.length / 2)];
    if (w) {
      const inWord = (i: number) => i >= w[0] && i < w[1];
      out.push({
        kind: "bold a word",
        units: U.map((u, i) =>
          inWord(i)
            ? { ...clone(u), m: [...u.m, { type: "bold" as const }] }
            : clone(u)
        ),
      });
      out.push({
        kind: "link a word",
        units: U.map((u, i) =>
          inWord(i)
            ? {
                ...clone(u),
                m: [
                  ...u.m,
                  { type: "link" as const, href: "https://example.com/new" },
                ],
              }
            : clone(u)
        ),
      });
    }
    const keyed = U.flatMap((u) => u.m).find((m) => m.key && m.type !== "span");
    if (keyed) {
      out.push({
        kind: "unmark a mark",
        units: U.map((u) => ({
          ...clone(u),
          m: u.m.filter((m) => m.key !== keyed.key).map((m) => ({ ...m })),
        })),
      });
    }
    const b = U.findIndex(
      (u, i) => i > 1 && i < U.length - 2 && u.mk !== (U[i - 1] as Unit).mk
    );
    if (b > 0) {
      out.push({
        kind: "delete across a mark edge",
        units: [...U.slice(0, b - 2), ...U.slice(b + 2)].map(clone),
      });
    }
  }
  return out.map((p) => ({ kind: p.kind, runs: unitsToRuns(p.units) }));
}

type Tally = {
  cases: number;
  applied: number;
  refused: number;
  fallback: number;
  maxDiffLines: number;
};
const newTally = (): Tally => ({
  cases: 0,
  applied: 0,
  refused: 0,
  fallback: 0,
  maxDiffLines: 0,
});
const totals = {
  templates: 0,
  blocks: 0,
  representable: 0,
  zeroDiff: 0,
  forcedFull: 0,
  renderChecked: 0,
  renderIdentical: 0,
  inverseCases: 0,
  twoOpCases: 0,
  allBlocksLists: 0,
  forcedWithInverse: 0,
  renderedPerturbations: 0,
  newLinkImportCases: 0,
  reasons: {} as Record<string, number>,
  perturb: {} as Record<string, Tally>,
};

const REFUSED_BY_DESIGN = /only takes plain text|must be plain/;

function exact(
  before: ModuleSet,
  res: ReturnType<typeof apply>,
  label: string
) {
  const back = undo(res);
  for (const [path, text] of Object.entries(before.files)) {
    if (back.files[path] !== text) {
      throw new Error(`${label}: the inverse did not restore ${path}`);
    }
  }
  totals.inverseCases++;
}

const msFor = (entry: string): ModuleSet => ({ entry, files });
const run = (ms: ModuleSet, ops: unknown[]) =>
  apply(ms, ops, { bundleHash: bundleHash(ms) });

describe("setInline on the corpus", () => {
  afterAll(() => {
    const path = writeReport("inline-corpus", totals);
    console.log(
      `setInline corpus: ${JSON.stringify(totals)}${path ? ` -> ${path}` : ""}`
    );
  });

  it.each(templates)("%s", async (entry) => {
    const ms = msFor(entry);
    const source = files[entry] as string;
    const tree = parseEntry(ms);
    const blocks = textBlocks(tree);
    totals.templates++;
    totals.blocks += blocks.length;
    const okBlocks: { id: string; runs: InlineRun[] }[] = [];
    const baseline = await render(ms);
    const renderedKinds = new Set<string>();

    for (const block of blocks) {
      const r = parseInline(ms, block.id);
      if (!r.ok) {
        totals.reasons[r.reason] = (totals.reasons[r.reason] ?? 0) + 1;
        continue;
      }
      totals.representable++;
      okBlocks.push({ id: block.id, runs: r.runs });

      // (a) same runs: no change, nothing to undo
      const same = run(ms, [{ op: "setInline", id: block.id, runs: r.runs }]);
      expect(same.moduleSet.files[entry], `${entry} ${block.id}`).toBe(source);
      expect(same.inverse).toEqual([]);
      totals.zeroDiff++;

      // (b) forced full rewrite
      seam.force = true;
      try {
        const full = run(ms, [{ op: "setInline", id: block.id, runs: r.runs }]);
        exact(ms, full, `${entry} ${block.id} full rewrite`);
        if (full.inverse.length > 0) {
          totals.forcedWithInverse++;
        }
        const again = parseInline(full.moduleSet, block.id);
        expect(again.ok).toBe(true);
        totals.forcedFull++;
      } finally {
        seam.force = false;
      }

      // (d) perturbations
      for (const p of perturbations(analyzeBlock(tree, block))) {
        const t = totals.perturb[p.kind] ?? newTally();
        totals.perturb[p.kind] = t;
        t.cases++;
        const before = seam.fallbacks;
        let res: ReturnType<typeof apply>;
        try {
          res = run(ms, [{ op: "setInline", id: block.id, runs: p.runs }]);
        } catch (err) {
          if (err instanceof Error && REFUSED_BY_DESIGN.test(err.message)) {
            t.refused++;
            continue;
          }
          throw new Error(`${entry} ${block.id} ${p.kind}: ${String(err)}`);
        }
        t.applied++;
        t.fallback += seam.fallbacks - before;
        const d = diffLines(source, res.moduleSet.files[entry] as string);
        t.maxDiffLines = Math.max(t.maxDiffLines, d.added + d.removed);
        exact(ms, res, `${entry} ${block.id} ${p.kind}`);
        // a bold or a link must still render: the first one of each kind per template
        if (
          (p.kind === "bold a word" || p.kind === "link a word") &&
          !renderedKinds.has(p.kind)
        ) {
          renderedKinds.add(p.kind);
          const out = await render(res.moduleSet);
          expect(out.issues, `${entry} ${block.id} ${p.kind}`).toEqual(
            baseline.issues
          );
          totals.renderedPerturbations++;
        }
      }
    }

    // (c) every representable block rewritten at once renders identically
    if (okBlocks.length) {
      const before = baseline;
      // in chunks: one apply re-parses the entry for every op, and a batch has a budget (LIMITS.applyParseBytes)
      seam.force = true;
      let cur = ms;
      let after: Awaited<ReturnType<typeof render>>;
      try {
        for (let i = 0; i < okBlocks.length; i += 6) {
          const res = run(
            cur,
            okBlocks
              .slice(i, i + 6)
              .map((b) => ({ op: "setInline", id: b.id, runs: b.runs }))
          );
          // the lists where an earlier setInline moves a later one's block
          exact(cur, res, `${entry} all-blocks list ${i}`);
          totals.allBlocksLists++;
          cur = res.moduleSet;
        }
        after = await render(cur);
      } finally {
        seam.force = false;
      }
      totals.renderChecked++;
      expect(after.issues).toEqual(before.issues);
      expect(stripComments(after.html)).toBe(stripComments(before.html));
      totals.renderIdentical++;
    }

    // (f) [setInline A, setText B] and the reverse
    const root = parse(ms).root;
    const walkText = (
      n: NonNullable<typeof root>,
      out: { id: string; value: string }[]
    ) => {
      if (n.kind === "element" || n.kind === "libraryComponent") {
        if (n.children.length === 1 && n.children[0]?.kind === "text") {
          out.push({ id: n.children[0].id, value: n.children[0].value });
        }
        for (const c of n.children) {
          walkText(c, out);
        }
      }
    };
    const plainTexts: { id: string; value: string }[] = [];
    if (root) {
      walkText(root, plainTexts);
    }
    const inline = okBlocks.find((b) => b.runs.some((r) => r.type === "text"));
    const inlinePath = inline ? `${inline.id.split("#")[0]}.` : null;
    // a text node outside the inline block (a path prefix must end at a dot: 0.1.2 is not 0.1.20)
    const other = plainTexts.find(
      (x) => !(inlinePath && x.id.startsWith(inlinePath))
    );
    if (inline && other) {
      const first = inline.runs.findIndex((r) => r.type === "text");
      const typed = inline.runs.map((r, i) =>
        i === first && r.type === "text" ? { ...r, text: `${r.text} more` } : r
      );
      const a = { op: "setInline", id: inline.id, runs: typed };
      const b = { op: "setText", id: other.id, text: `${other.value} edited` };
      for (const ops of [
        [a, b],
        [b, a],
      ]) {
        let res: ReturnType<typeof apply>;
        try {
          res = run(ms, ops);
        } catch (err) {
          // the text node may sit inside the inline block (a shared node): its id is dead after setInline
          if (
            err instanceof Error &&
            /removed by an earlier op|no single text child|merge/.test(
              err.message
            )
          ) {
            continue;
          }
          throw new Error(`${entry} two-op list: ${String(err)}`);
        }
        exact(ms, res, `${entry} two-op list`);
        totals.twoOpCases++;
      }
    }
  });

  it("a new link in a template that doesn't import Link adds it to the import, and undo removes it", () => {
    for (const entry of templates) {
      const src = files[entry] as string;
      if (
        /\bLink\b/.test(src) ||
        !/from "@react-email\/components"/.test(src)
      ) {
        continue;
      }
      const ms = msFor(entry);
      const tree = parseEntry(ms);
      for (const block of textBlocks(tree)) {
        const a = analyzeBlock(tree, block);
        const word = a.units.findIndex(
          (u, i) =>
            u.t === "c" &&
            /[A-Za-z]/.test(u.v) &&
            !u.m.length &&
            i + 2 < a.units.length
        );
        if (a.reason || a.plain || a.stringOnly || word < 0) {
          continue;
        }
        const units = a.units.map((u, i) =>
          i >= word && i < word + 2
            ? {
                ...u,
                m: [
                  ...u.m,
                  { type: "link" as const, href: "https://wraps.dev/x" },
                ],
              }
            : u
        );
        try {
          const res = run(ms, [
            { op: "setInline", id: block.id, runs: unitsToRuns(units) },
          ]);
          const out = res.moduleSet.files[entry] as string;
          if (
            !/import \{[^}]*\bLink\b[^}]*\} from "@react-email\/components"/.test(
              out
            )
          ) {
            continue;
          }
          exact(ms, res, `${entry} new Link`);
          totals.newLinkImportCases++;
          break;
        } catch (err) {
          if (!(err instanceof Error && REFUSED_BY_DESIGN.test(err.message))) {
            throw err;
          }
        }
      }
    }
    expect(totals.newLinkImportCases).toBeGreaterThan(0);
  });

  it("matches the spike's corpus counts (726 of 733)", () => {
    expect(totals.templates).toBe(46);
    expect(totals.blocks).toBeGreaterThanOrEqual(733);
    expect(totals.representable).toBeGreaterThanOrEqual(726);
    expect(totals.zeroDiff).toBe(totals.representable);
    expect(totals.forcedFull).toBe(totals.representable);
    expect(totals.renderIdentical).toBe(totals.renderChecked);
    // The planner seam intercepted (otherwise the forced rewrites above forced nothing), and each forced
    // rewrite of a block really changed it.
    expect(seam.plans).toBeGreaterThan(totals.representable * 5);
    expect(totals.forcedWithInverse).toBe(726);
    // Pinned: a loop that `continue`s on an error would drop cases silently. The 9 blocks that are a string-only
    // component (the buttons) take no bold or link, so bold and link a word run on 629, not the spike's 638.
    expect(totals.allBlocksLists).toBe(137);
    expect(totals.twoOpCases).toBe(92);
    expect(totals.newLinkImportCases).toBe(8);
    expect(totals.renderedPerturbations).toBe(92);
    expect(totals.inverseCases).toBe(4716);
    expect(
      Object.fromEntries(
        Object.entries(totals.perturb).map(([k, t]) => [k, t.cases])
      )
    ).toEqual({
      "type at start": 726,
      "type in middle": 726,
      "type at end": 726,
      "bold a word": 629,
      "link a word": 629,
      "unmark a mark": 159,
      "delete across a mark edge": 158,
    });
    for (const [kind, t] of Object.entries(totals.perturb)) {
      expect(t.applied + t.refused, kind).toBe(t.cases);
      expect(t.fallback, kind).toBe(0);
    }
  });
});

describe("a new mark copies the template's all-literal style", () => {
  it("a new bold in activation-first-api-key keeps the colour its other bolds have", () => {
    const entry = templates.find((e) =>
      e.endsWith("activation-first-api-key.tsx")
    ) as string;
    const ms = msFor(entry);
    const block = textBlocks(parseEntry(ms)).find((b) => {
      const r = parseInline(ms, b.id);
      return (
        r.ok &&
        r.runs.some(
          (x) =>
            x.type === "text" &&
            x.text === "Contacts" &&
            x.marks.some((m) => m.type === "bold")
        )
      );
    });
    expect(block).toBeDefined();
    const parsed = parseInline(ms, (block as { id: string }).id);
    if (!parsed.ok) {
      throw new Error(parsed.reason);
    }
    const runs = parsed.runs.flatMap((x): InlineRun[] =>
      x.type === "text" && !x.marks.length && x.text.startsWith("Create")
        ? [
            { ...x, text: "Create", marks: [{ type: "bold" }] },
            { ...x, text: x.text.slice("Create".length) },
          ]
        : [x]
    );
    const res = run(ms, [
      { op: "setInline", id: (block as { id: string }).id, runs },
    ]);
    const out = res.moduleSet.files[entry] as string;
    expect(out).toContain(
      `<strong style={{ color: "#fbbf24" }}>Create</strong>`
    );
    exact(ms, res, `${entry} new bold`);
  });
});
