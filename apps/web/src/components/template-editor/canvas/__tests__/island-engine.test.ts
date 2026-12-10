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

/** Every text block of a module set, with the runs the engine reads for it. */
function blocks(ms: ModuleSet): { id: string; runs: InlineRun[] }[] {
  const seen = new Map<string, InlineRun[]>();
  for (const id of parse(ms).nodes.keys()) {
    const b = inlineBlockFor(ms, id);
    if (b.ok && !seen.has(b.blockId)) {
      seen.set(b.blockId, b.runs);
    }
  }
  return [...seen].map(([id, runs]) => ({ id, runs }));
}

/** The island's runs for a doc built from `runs` and then changed by `change`. */
function island(runs: InlineRun[], change?: (r: InlineRun[]) => InlineRun[]) {
  const schema = makeSchema();
  const doc = runsToDoc(schema, change ? change(runs) : runs);
  return docToRuns(doc, depthHints(runs));
}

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
    const all = files(CORPUS);
    const entries = Object.keys(all).filter((p) =>
      /^templates\/[^_/][^/]*\.tsx$/.test(p)
    );
    let count = 0;
    const off: string[] = [];
    for (const entry of entries) {
      const ms = { entry, files: all };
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
