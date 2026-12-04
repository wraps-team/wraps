// Ops over the 46-template corpus: a no-op apply produces zero diff, and every
// op's inverse restores the template byte for byte.
//
// By default each op kind runs on an even sample of at most SAMPLE nodes per
// template. CORPUS_FULL=1 (`pnpm test:corpus-full`) runs every node of every
// template; CORPUS_TABLE=1 writes the counts per op kind (see writeReport).
import { describe, expect, it } from "vitest";
import {
  apply,
  bundleHash,
  type DocNode,
  type ElementNode,
  type ModuleSet,
  parse,
} from "../src/index";
import { CORPUS, corpusTemplates, loadFiles, writeReport } from "./helpers";

const files = loadFiles(CORPUS);
const templates = corpusTemplates();
const SAMPLE = 25;
const FULL = Boolean(process.env.CORPUS_FULL);
const OP_PREFIX = /^op \d+ \(\w+\): /;

type Op = Record<string, unknown>;
type Tally = {
  applied: number;
  refused: number;
  refusals: Record<string, number>;
};
const tallies: Record<string, Tally> = {};

const isElement = (n: DocNode): n is ElementNode =>
  n.kind === "element" || n.kind === "libraryComponent";

/**
 * Apply one op; when it applies, its inverse must restore every file exactly.
 * Returns the refusal message when the engine refused the op (an OpError), or
 * null when it applied and round-tripped. Anything else throws.
 */
function roundTrip(ms: ModuleSet, op: Op): string | null {
  let result: ReturnType<typeof apply>;
  try {
    result = apply(ms, [op], { bundleHash: bundleHash(ms) });
  } catch (err) {
    if (err instanceof Error && err.name === "OpError") {
      return err.message.replace(OP_PREFIX, "");
    }
    throw new Error(`${JSON.stringify(op)} on ${ms.entry}: ${String(err)}`);
  }
  let back: ReturnType<typeof apply>;
  try {
    back = apply(result.moduleSet, result.inverse, {
      bundleHash: bundleHash(result.moduleSet),
      allowInternal: true,
    });
  } catch (err) {
    throw new Error(
      `inverse ${JSON.stringify(result.inverse)} of ${JSON.stringify(op)} on ${ms.entry}: ${String(err)}`
    );
  }
  for (const [path, text] of Object.entries(ms.files)) {
    if (back.moduleSet.files[path] !== text) {
      throw new Error(
        `inverse of ${JSON.stringify(op)} did not restore ${path} (from ${ms.entry})`
      );
    }
  }
  return null;
}

type Context = { node: DocNode; parent?: ElementNode; grand?: ElementNode };

/** The ops of one kind to try on one node. */
const OPS: Record<string, (c: Context) => Op[]> = {
  setText: ({ node: n }) =>
    n.kind === "text" || n.kind === "handlebars"
      ? [{ op: "setText", id: n.id, text: `${n.value} (edited) & more` }]
      : [],
  setProp: ({ node: n }) => {
    if (!(n.kind === "element" && n.origin !== "fragment")) {
      return [];
    }
    const lit = n.props.find(
      (p) =>
        p.kind === "literal" &&
        typeof p.value === "string" &&
        p.name !== "style"
    );
    return [
      {
        op: "setProp",
        id: n.id,
        name: lit?.name ?? "title",
        value: "changed value",
      },
    ];
  },
  setStyle: ({ node: n }) =>
    n.kind === "element" && n.origin !== "fragment"
      ? [
          {
            op: "setStyle",
            id: n.id,
            key: "backgroundColor",
            value: "#123456",
          },
          { op: "setStyle", id: n.id, key: "paddingTop", value: "4px" },
        ]
      : [],
  setComponentProp: ({ node: n }) =>
    n.kind === "libraryComponent"
      ? [{ op: "setComponentProp", id: n.id, name: "data-test", value: "x" }]
      : [],
  insert: ({ node: n, parent }) => {
    const ops: Op[] = [];
    if (isElement(n) && n.origin !== "fragment" && !n.selfClosing) {
      ops.push({
        op: "insert",
        parentId: n.id,
        index: 0,
        node: { palette: "Text" },
      });
      ops.push({
        op: "insert",
        parentId: n.id,
        index: n.children.length,
        node: { palette: "Image" },
      });
    }
    if (parent && isElement(n) && !n.selfClosing && n.children.length === 1) {
      ops.push({
        op: "insert",
        parentId: parent.id,
        index: 0,
        node: { cloneOf: n.id, text: "Cloned text" },
      });
    }
    return ops;
  },
  remove: ({ node: n, parent }) => (parent ? [{ op: "remove", id: n.id }] : []),
  move: ({ node: n, parent, grand }) => {
    const ops: Op[] = [];
    if (parent && grand) {
      ops.push({ op: "move", id: n.id, parentId: grand.id, index: 0 });
    }
    if (parent) {
      ops.push({
        op: "move",
        id: n.id,
        parentId: parent.id,
        index: parent.children.length - 1,
      });
    }
    return ops;
  },
};

function contexts(entry: string): {
  ms: ModuleSet;
  nodes: Context[];
  libraryImports: string[];
} {
  const ms = { entry, files };
  const doc = parse(ms);
  const all = [...doc.nodes.values()];
  const parentOf = new Map<string, ElementNode>();
  for (const n of all) {
    if (isElement(n)) {
      for (const c of n.children) {
        parentOf.set(c.id, n);
      }
    }
  }
  const stride = FULL ? 1 : Math.max(1, Math.ceil(all.length / SAMPLE));
  const nodes = all
    .filter((_x, i) => i % stride === 0)
    .map((node) => {
      const parent = parentOf.get(node.id);
      return {
        node,
        parent,
        grand: parent ? parentOf.get(parent.id) : undefined,
      };
    });
  return { ms, nodes, libraryImports: doc.libraryImports };
}

function record(kind: string, refusal: string | null) {
  tallies[kind] ??= { applied: 0, refused: 0, refusals: {} };
  const t = tallies[kind] as Tally;
  if (refusal === null) {
    t.applied += 1;
  } else {
    t.refused += 1;
    t.refusals[refusal] = (t.refusals[refusal] ?? 0) + 1;
  }
}

describe("corpus ops", () => {
  it.each(templates)(
    "%s: setText of every text node to itself is a zero diff",
    (entry) => {
      const ms = { entry, files };
      const doc = parse(ms);
      const ops = [...doc.nodes.values()]
        .filter((n) => n.kind === "text" || n.kind === "handlebars")
        .map((n) => ({
          op: "setText",
          id: n.id,
          text: (n as { value: string }).value,
        }));
      expect(ops.length).toBeGreaterThan(0);
      const r = apply(ms, ops, { bundleHash: bundleHash(ms) });
      expect(r.diffs).toEqual([]);
    }
  );

  describe.each(Object.keys(OPS))(
    "%s inverse round-trips byte for byte",
    (kind) => {
      it.each(templates)("%s", (entry) => {
        // roundTrip throws on anything but an exact restore or an OpError refusal.
        const { ms, nodes } = contexts(entry);
        for (const c of nodes) {
          for (const op of (OPS[kind] as (c: Context) => Op[])(c)) {
            record(kind, roundTrip(ms, op));
          }
        }
      });
    }
  );

  it.each(templates)(
    "replaceSource inverse round-trips for %s and its library files",
    (entry) => {
      const { ms, libraryImports } = contexts(entry);
      for (const path of [entry, ...libraryImports]) {
        record(
          "replaceSource",
          roundTrip(ms, {
            op: "replaceSource",
            path,
            text: `${files[path]}\n// edited\n`,
          })
        );
      }
      expect(tallies.replaceSource?.applied ?? 0).toBeGreaterThan(0);
    }
  );

  // One apply carrying several ops: input addressing for the batch, then the
  // sequential inverse. Built greedily: an op joins the batch only if the batch
  // still applies with it (a refusal, or a target an earlier op removed, drops it).
  const batchSizes: number[] = [];
  it.each(templates)(
    "%s: a multi-op batch's inverse round-trips byte for byte",
    (entry) => {
      const { ms, nodes } = contexts(entry);
      const kinds = [
        "setText",
        "setStyle",
        "setProp",
        "insert",
        "move",
        "remove",
        "setComponentProp",
      ];
      const batch: Op[] = [];
      const used = new Set<string>();
      for (const kind of kinds) {
        for (const c of nodes) {
          if (used.has(c.node.id)) {
            continue;
          }
          const op = (OPS[kind] as (c: Context) => Op[])(c)[0];
          if (!op) {
            continue;
          }
          try {
            apply(ms, [...batch, op], { bundleHash: bundleHash(ms) });
          } catch (err) {
            const name = err instanceof Error ? err.name : "";
            if (name === "OpError" || name === "StaleOpError") {
              continue;
            }
            throw err;
          }
          batch.push(op);
          used.add(c.node.id);
          break;
        }
      }
      batchSizes.push(batch.length);
      const r = apply(ms, batch, { bundleHash: bundleHash(ms) });
      const back = apply(r.moduleSet, r.inverse, {
        bundleHash: bundleHash(r.moduleSet),
        allowInternal: true,
      });
      expect(back.moduleSet.files).toEqual(ms.files);
    }
  );

  it("built real batches (at least three ops) for most templates", () => {
    const big = batchSizes.filter((n) => n >= 3).length;
    expect(big).toBeGreaterThanOrEqual(Math.ceil(templates.length * 0.9));
    writeReport("corpus-batches", batchSizes);
  });

  it("applied every op kind across the corpus", () => {
    for (const kind of [...Object.keys(OPS), "replaceSource"]) {
      expect(tallies[kind]?.applied ?? 0).toBeGreaterThan(0);
    }
    writeReport(FULL ? "corpus-ops-full" : "corpus-ops-sample", {
      full: FULL,
      tallies,
    });
  });
});
