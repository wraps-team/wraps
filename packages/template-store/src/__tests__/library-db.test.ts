/**
 * The library write path against the real DB (the worktree's wt-* branch):
 * `putLibraryFile`'s `ifMatch` modes, races, caps and version rows, the
 * org-scoped reads, and what a library write means for open drafts: none is
 * rewritten, and each stays keepable and undoable (store rule 7).
 */
import {
  and,
  db,
  eq,
  template,
  templateDraft,
  templateLibraryFile,
  templateLibraryFileVersion,
  templateOp,
} from "@wraps/db";
import {
  type ModuleSet,
  type Op,
  parse,
  sourceHash,
} from "@wraps/template-engine";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  applyTemplateOps,
  createTemplate,
  getLibraryFile,
  IF_MATCH_EMPTY,
  keepDraft,
  LIBRARY_MAX_BYTES,
  LIBRARY_MAX_FILES,
  listLibraryFiles,
  listOpenDrafts,
  loadTemplateModuleSet,
  putLibraryFile,
  saveTemplateSource,
  undoDraftChange,
} from "../index";
import {
  addLibraryFile,
  cleanup,
  ctxFor,
  FOOTER,
  FOOTER_PATH,
  fixtureIds,
  resetOrg,
  SYNTAX_ERROR,
  seed,
  WITH_FOOTER,
} from "./fixtures";

const ids = fixtureIds("tlib");
const ctx = () => ctxFor(ids, "api");
const otherCtx = () => ({ ...ctx(), organizationId: ids.otherOrg });

const FOOTER_V2 = FOOTER.replace("Sent by Acme", "Sent by Acme Inc");
const FOOTER_V3 = FOOTER.replace("Sent by Acme", "Sent by Acme Ltd");

async function versionsOf(organizationId: string, path: string) {
  const rows = await db
    .select({
      version: templateLibraryFileVersion.version,
      sourceHash: templateLibraryFileVersion.sourceHash,
    })
    .from(templateLibraryFileVersion)
    .innerJoin(
      templateLibraryFile,
      eq(templateLibraryFile.id, templateLibraryFileVersion.libraryFileId)
    )
    .where(
      and(
        eq(templateLibraryFile.organizationId, organizationId),
        eq(templateLibraryFile.path, path)
      )
    );
  return rows.sort((a, b) => a.version - b.version);
}

/** Insert `n` small files directly (bypassing the caps under test). */
async function fillLibrary(organizationId: string, n: number) {
  const rows = Array.from({ length: n }, (_, i) => {
    const source = `export const x${i} = ${i};\n`;
    return {
      organizationId,
      path: `fill/f${i}.ts`,
      source,
      sourceHash: sourceHash(source),
    };
  });
  await db.insert(templateLibraryFile).values(rows);
}

beforeAll(async () => {
  await seed(ids);
});

afterAll(async () => {
  await cleanup(ids);
});

beforeEach(async () => {
  await resetOrg(ids);
});

describe("putLibraryFile", () => {
  it("creates a file with version 1 and records the origin", async () => {
    const result = await putLibraryFile(ctxFor(ids, "cli"), {
      path: FOOTER_PATH,
      source: FOOTER,
    });
    expect(result).toEqual({
      kind: "ok",
      path: FOOTER_PATH,
      sourceHash: sourceHash(FOOTER),
      version: 1,
      created: true,
      unchanged: false,
    });
    const file = await getLibraryFile(ctx(), FOOTER_PATH);
    expect(file).toMatchObject({
      path: FOOTER_PATH,
      source: FOOTER,
      sourceHash: sourceHash(FOOTER),
      version: 1,
      lastEditedFrom: "cli",
    });
    expect(await versionsOf(ids.org, FOOTER_PATH)).toEqual([
      { version: 1, sourceHash: sourceHash(FOOTER) },
    ]);
  });

  it("updates with a matching ifMatch and increments the version", async () => {
    await putLibraryFile(ctx(), { path: FOOTER_PATH, source: FOOTER });
    const v2 = await putLibraryFile(ctx(), {
      path: FOOTER_PATH,
      source: FOOTER_V2,
      ifMatch: sourceHash(FOOTER),
    });
    expect(v2).toMatchObject({
      kind: "ok",
      version: 2,
      created: false,
      unchanged: false,
    });
    const v3 = await putLibraryFile(ctx(), {
      path: FOOTER_PATH,
      source: FOOTER_V3,
      ifMatch: sourceHash(FOOTER_V2),
    });
    expect(v3).toMatchObject({ kind: "ok", version: 3 });
    expect((await getLibraryFile(ctx(), FOOTER_PATH))?.source).toBe(FOOTER_V3);
    expect(
      (await versionsOf(ids.org, FOOTER_PATH)).map((v) => v.version)
    ).toEqual([1, 2, 3]);
  });

  it("answers conflict with the current state for a stale ifMatch, and writes nothing", async () => {
    await putLibraryFile(ctx(), { path: FOOTER_PATH, source: FOOTER });
    await putLibraryFile(ctx(), { path: FOOTER_PATH, source: FOOTER_V2 });
    const result = await putLibraryFile(ctx(), {
      path: FOOTER_PATH,
      source: FOOTER_V3,
      ifMatch: sourceHash(FOOTER),
    });
    expect(result).toEqual({
      kind: "conflict",
      current: { sourceHash: sourceHash(FOOTER_V2), version: 2 },
    });
    expect((await getLibraryFile(ctx(), FOOTER_PATH))?.source).toBe(FOOTER_V2);
  });

  it("a stale ifMatch is a conflict even when the source equals the stored one", async () => {
    await putLibraryFile(ctx(), { path: FOOTER_PATH, source: FOOTER_V2 });
    const result = await putLibraryFile(ctx(), {
      path: FOOTER_PATH,
      source: FOOTER_V2,
      ifMatch: sourceHash(FOOTER),
    });
    expect(result).toEqual({
      kind: "conflict",
      current: { sourceHash: sourceHash(FOOTER_V2), version: 1 },
    });
  });

  it('"empty" on an existing file is a conflict', async () => {
    await putLibraryFile(ctx(), { path: FOOTER_PATH, source: FOOTER });
    const result = await putLibraryFile(ctx(), {
      path: FOOTER_PATH,
      source: FOOTER_V2,
      ifMatch: IF_MATCH_EMPTY,
    });
    expect(result).toEqual({
      kind: "conflict",
      current: { sourceHash: sourceHash(FOOTER), version: 1 },
    });
  });

  it('"empty" creates a missing file', async () => {
    const result = await putLibraryFile(ctx(), {
      path: FOOTER_PATH,
      source: FOOTER,
      ifMatch: IF_MATCH_EMPTY,
    });
    expect(result).toMatchObject({ kind: "ok", version: 1, created: true });
  });

  it("a hash ifMatch on a missing path is a conflict with current: null, and creates nothing", async () => {
    const result = await putLibraryFile(ctx(), {
      path: FOOTER_PATH,
      source: FOOTER,
      ifMatch: sourceHash(FOOTER),
    });
    expect(result).toEqual({ kind: "conflict", current: null });
    expect(await getLibraryFile(ctx(), FOOTER_PATH)).toBeNull();
  });

  it("an identical source adds no version row and leaves updatedAt and lastEditedFrom", async () => {
    await putLibraryFile(ctxFor(ids, "cli"), {
      path: FOOTER_PATH,
      source: FOOTER,
    });
    const before = await getLibraryFile(ctx(), FOOTER_PATH);
    for (const ifMatch of [undefined, sourceHash(FOOTER)]) {
      const result = await putLibraryFile(ctxFor(ids, "dashboard"), {
        path: FOOTER_PATH,
        source: FOOTER,
        ifMatch,
      });
      expect(result).toEqual({
        kind: "ok",
        path: FOOTER_PATH,
        sourceHash: sourceHash(FOOTER),
        version: 1,
        created: false,
        unchanged: true,
      });
    }
    const after = await getLibraryFile(ctx(), FOOTER_PATH);
    expect(after?.updatedAt).toEqual(before?.updatedAt);
    expect(after?.lastEditedFrom).toBe("cli");
    expect(await versionsOf(ids.org, FOOTER_PATH)).toHaveLength(1);
  });

  it("two concurrent writes with no ifMatch both succeed with two versions", async () => {
    const [a, b] = await Promise.all([
      putLibraryFile(ctx(), { path: FOOTER_PATH, source: FOOTER }),
      putLibraryFile(ctx(), { path: FOOTER_PATH, source: FOOTER_V2 }),
    ]);
    expect(a.kind).toBe("ok");
    expect(b.kind).toBe("ok");
    expect(
      [a, b].map((r) => (r.kind === "ok" ? r.created : null)).sort()
    ).toEqual([false, true]);
    expect(
      (await versionsOf(ids.org, FOOTER_PATH)).map((v) => v.version)
    ).toEqual([1, 2]);
  });

  it('two concurrent "empty" creates: one wins, one conflicts', async () => {
    const results = await Promise.all([
      putLibraryFile(ctx(), {
        path: FOOTER_PATH,
        source: FOOTER,
        ifMatch: IF_MATCH_EMPTY,
      }),
      putLibraryFile(ctx(), {
        path: FOOTER_PATH,
        source: FOOTER_V2,
        ifMatch: IF_MATCH_EMPTY,
      }),
    ]);
    expect(results.map((r) => r.kind).sort()).toEqual(["conflict", "ok"]);
    const winner = results.find((r) => r.kind === "ok");
    const loser = results.find((r) => r.kind === "conflict");
    expect(loser).toEqual({
      kind: "conflict",
      current: {
        sourceHash: winner?.kind === "ok" ? winner.sourceHash : "",
        version: 1,
      },
    });
    expect(await versionsOf(ids.org, FOOTER_PATH)).toHaveLength(1);
  });

  it("two concurrent writes with the same ifMatch: one wins, one conflicts", async () => {
    await putLibraryFile(ctx(), { path: FOOTER_PATH, source: FOOTER });
    const results = await Promise.all([
      putLibraryFile(ctx(), {
        path: FOOTER_PATH,
        source: FOOTER_V2,
        ifMatch: sourceHash(FOOTER),
      }),
      putLibraryFile(ctx(), {
        path: FOOTER_PATH,
        source: FOOTER_V3,
        ifMatch: sourceHash(FOOTER),
      }),
    ]);
    expect(results.map((r) => r.kind).sort()).toEqual(["conflict", "ok"]);
  });

  it("another org's file is invisible and unwritable", async () => {
    await putLibraryFile(otherCtx(), { path: FOOTER_PATH, source: FOOTER });
    expect(await getLibraryFile(ctx(), FOOTER_PATH)).toBeNull();
    expect(await listLibraryFiles(ctx())).toEqual([]);
    // The other org's hash names nothing here.
    expect(
      await putLibraryFile(ctx(), {
        path: FOOTER_PATH,
        source: FOOTER_V2,
        ifMatch: sourceHash(FOOTER),
      })
    ).toEqual({ kind: "conflict", current: null });
    // The same path in this org is a separate file at version 1.
    expect(
      await putLibraryFile(ctx(), { path: FOOTER_PATH, source: FOOTER_V2 })
    ).toMatchObject({ kind: "ok", version: 1, created: true });
    expect((await getLibraryFile(otherCtx(), FOOTER_PATH))?.source).toBe(
      FOOTER
    );
    expect(await versionsOf(ids.otherOrg, FOOTER_PATH)).toHaveLength(1);
  });

  it("refuses an invalid path", async () => {
    const result = await putLibraryFile(ctx(), {
      path: "../escape.tsx",
      source: FOOTER,
    });
    expect(result).toMatchObject({ kind: "invalid_path" });
    expect(await listLibraryFiles(ctx())).toEqual([]);
  });

  it("refuses a create whose path differs from an existing one only in case", async () => {
    await putLibraryFile(ctx(), {
      path: "components/footer.tsx",
      source: FOOTER,
    });
    const result = await putLibraryFile(ctx(), {
      path: "components/Footer.tsx",
      source: FOOTER_V2,
    });
    expect(result).toEqual({
      kind: "path_case_collision",
      existingPath: "components/footer.tsx",
    });
    expect((await listLibraryFiles(ctx())).map((f) => f.path)).toEqual([
      "components/footer.tsx",
    ]);
  });

  it(`refuses file ${LIBRARY_MAX_FILES + 1} as library_full (files), but still updates an existing file`, async () => {
    await fillLibrary(ids.org, LIBRARY_MAX_FILES);
    expect(
      await putLibraryFile(ctx(), { path: FOOTER_PATH, source: FOOTER })
    ).toEqual({ kind: "library_full", reason: "files" });
    expect(
      await putLibraryFile(ctx(), {
        path: "fill/f0.ts",
        source: "export const x0 = 100;\n",
      })
    ).toMatchObject({ kind: "ok", created: false });
  });

  it(`two concurrent creates at ${LIBRARY_MAX_FILES - 1} files: exactly one succeeds`, async () => {
    await fillLibrary(ids.org, LIBRARY_MAX_FILES - 1);
    const results = await Promise.all([
      putLibraryFile(ctx(), { path: "a.tsx", source: FOOTER }),
      putLibraryFile(ctx(), { path: "b.tsx", source: FOOTER }),
    ]);
    expect(results.map((r) => r.kind).sort()).toEqual(["library_full", "ok"]);
    expect(await listLibraryFiles(ctx())).toHaveLength(LIBRARY_MAX_FILES);
  });

  it("refuses a write that takes the org past the byte cap as library_full (bytes)", async () => {
    const big = "x".repeat(LIBRARY_MAX_BYTES / 4);
    for (const n of [1, 2, 3, 4]) {
      await addLibraryFile(ids.org, `big/b${n}.ts`, big);
    }
    expect(
      await putLibraryFile(ctx(), { path: "one-more.ts", source: "x" })
    ).toEqual({ kind: "library_full", reason: "bytes" });
    // Replacing a file counts its new size instead of its old one.
    expect(
      await putLibraryFile(ctx(), {
        path: "big/b1.ts",
        source: "y".repeat(LIBRARY_MAX_BYTES / 4),
      })
    ).toMatchObject({ kind: "ok", created: false });
    expect(
      await putLibraryFile(ctx(), {
        path: "big/b1.ts",
        source: "y".repeat(LIBRARY_MAX_BYTES / 4 + 1),
      })
    ).toEqual({ kind: "library_full", reason: "bytes" });
  });

  it("refuses a source over the engine's per-file limit", async () => {
    const { LIMITS } = await import("@wraps/template-engine");
    const result = await putLibraryFile(ctx(), {
      path: "huge.ts",
      source: "x".repeat(LIMITS.sourceBytes + 1),
    });
    expect(result).toMatchObject({ kind: "source_too_large" });
    expect(await getLibraryFile(ctx(), "huge.ts")).toBeNull();
  });
});

describe("listLibraryFiles", () => {
  it("lists the org's files with the max version and how many templates import each", async () => {
    await putLibraryFile(ctx(), { path: FOOTER_PATH, source: FOOTER });
    await putLibraryFile(ctx(), { path: FOOTER_PATH, source: FOOTER_V2 });
    await putLibraryFile(ctx(), {
      path: "brand.ts",
      source: "export const c = 1;\n",
    });
    await putLibraryFile(otherCtx(), {
      path: "other.ts",
      source: "export {};\n",
    });
    for (const slug of ["a", "b"]) {
      await createTemplate(ctx(), {
        name: slug,
        slug: `${slug}-${crypto.randomUUID().slice(0, 8)}`,
        content: {},
        source: WITH_FOOTER,
      });
    }
    // Another org's importer doesn't count.
    await putLibraryFile(otherCtx(), { path: FOOTER_PATH, source: FOOTER });
    await createTemplate(otherCtx(), {
      name: "o",
      slug: `o-${crypto.randomUUID().slice(0, 8)}`,
      content: {},
      source: WITH_FOOTER,
    });

    const files = await listLibraryFiles(ctx());
    expect(files.map((f) => [f.path, f.version, f.usedBy])).toEqual([
      ["brand.ts", 1, 0],
      [FOOTER_PATH, 2, 2],
    ]);
    expect(files[1]).toMatchObject({
      sourceHash: sourceHash(FOOTER_V2),
      lastEditedFrom: "api",
    });
    expect(files[1]?.updatedAt).toBeInstanceOf(Date);
  });
});

// ── open drafts across library writes ─────────────────────────────────────

/** Imports the footer; two plain text lines to edit. */
const ENTRY = `import { Html, Text } from "@react-email/components";
import { Footer } from "./_components/footer";
export default function Welcome() {
  return (
    <Html>
      <Text>First line</Text>
      <Text>Second line</Text>
      <Footer />
    </Html>
  );
}
`;
/** The same template without the footer import. */
const NO_FOOTER = ENTRY.replace(
  'import { Footer } from "./_components/footer";\n',
  ""
).replace("      <Footer />\n", "");

async function createWith(
  c: ReturnType<typeof ctx>,
  source: string
): Promise<string> {
  const t = await createTemplate(c, {
    name: "T",
    slug: `t-${crypto.randomUUID().slice(0, 8)}`,
    content: {},
    source,
  });
  return t.id;
}

/** The template's module set and live hash, or its open draft's. */
async function state(
  id: string,
  turnId?: string,
  c: ReturnType<typeof ctx> = ctx()
) {
  let loaded = await loadTemplateModuleSet(c, id, { turnId });
  if (loaded.kind === "not_found" && turnId !== undefined) {
    loaded = await loadTemplateModuleSet(c, id);
  }
  if (loaded.kind !== "ok") {
    throw new Error(`load: ${loaded.kind}`);
  }
  return loaded;
}

function textId(ms: ModuleSet, value: string): string {
  for (const node of parse(ms).nodes.values()) {
    if (node.kind === "text" && node.value.trim() === value) {
      return node.id;
    }
  }
  throw new Error(`no text node "${value}"`);
}

/** Stage `ops(moduleSet, entryPath)` into the draft for `turnId`; returns its seq. */
async function stage(
  id: string,
  turnId: string,
  ops: (ms: ModuleSet, entryPath: string) => Op[],
  c: ReturnType<typeof ctx> = ctx()
): Promise<number> {
  const at = await state(id, turnId, c);
  const r = await applyTemplateOps(c, {
    id,
    ops: ops(at.moduleSet, at.entryPath),
    bundleHash: at.bundleHash,
    turnId,
    commit: false,
    source: "api",
  });
  if (r.kind !== "ok") {
    throw new Error(`stage: ${JSON.stringify(r)}`);
  }
  expect(r.stale).toBe(false);
  return r.seq;
}

const setText =
  (from: string, to: string) =>
  (ms: ModuleSet): Op[] => [{ op: "setText", id: textId(ms, from), text: to }];

const replaceEntry =
  (text: string) =>
  (_ms: ModuleSet, entryPath: string): Op[] => [
    { op: "replaceSource", path: entryPath, text },
  ];

async function draftRow(
  organizationId: string,
  templateId: string,
  turnId: string
) {
  const [row] = await db
    .select()
    .from(templateDraft)
    .where(
      and(
        eq(templateDraft.organizationId, organizationId),
        eq(templateDraft.templateId, templateId),
        eq(templateDraft.turnId, turnId)
      )
    );
  if (!row) {
    throw new Error("no draft");
  }
  return row;
}

async function opRows(organizationId: string, templateId: string) {
  return db
    .select()
    .from(templateOp)
    .where(
      and(
        eq(templateOp.organizationId, organizationId),
        eq(templateOp.templateId, templateId)
      )
    )
    .orderBy(templateOp.seq);
}

async function templateRow(organizationId: string, id: string) {
  const [row] = await db
    .select()
    .from(template)
    .where(
      and(eq(template.organizationId, organizationId), eq(template.id, id))
    );
  return row;
}

/** Change the footer through the store (still parseable). */
async function changeFooter(
  source = FOOTER_V2,
  c: ReturnType<typeof ctx> = ctx()
) {
  const r = await putLibraryFile(c, { path: FOOTER_PATH, source });
  expect(r).toMatchObject({ kind: "ok", unchanged: false });
}

async function undo(id: string, turnId: string, seq: number) {
  return undoDraftChange(ctx(), { id, turnId, seq });
}

describe("open drafts across library writes", () => {
  beforeEach(async () => {
    await putLibraryFile(ctx(), { path: FOOTER_PATH, source: FOOTER });
  });

  it("a draft on an importing template stays keepable, and not stale, after the footer changes", async () => {
    const id = await createWith(ctx(), ENTRY);
    await stage(id, "turn-a", setText("First line", "Edited"));
    await changeFooter();

    const listed = await listOpenDrafts(ctx(), { id });
    expect(listed.kind === "ok" && listed.drafts.map((d) => d.stale)).toEqual([
      false,
    ]);
    // The next edit, sent with the live hash, reports stale: false.
    await stage(id, "turn-a", setText("Second line", "Also edited"));

    const kept = await keepDraft(ctx(), { id, turnId: "turn-a" });
    expect(kept).toMatchObject({ kind: "ok", keptSeqs: [1, 2] });
    const row = await templateRow(ids.org, id);
    expect(row?.source).toContain("Edited");
    expect(row?.source).toContain("Also edited");
    expect(kept.kind === "ok" && kept.bundleHash).toBe(
      (await state(id)).bundleHash
    );
  });

  it("three staged changes undo in turn after a library change, and the returned hash applies", async () => {
    const id = await createWith(ctx(), ENTRY);
    await stage(id, "turn-u", setText("First line", "One"));
    await stage(id, "turn-u", setText("One", "Two"));
    await stage(id, "turn-u", setText("Second line", "Three"));
    await changeFooter();

    let last: Awaited<ReturnType<typeof undo>> | null = null;
    for (const seq of [3, 2, 1]) {
      last = await undo(id, "turn-u", seq);
      expect(last).toMatchObject({ kind: "ok", seq });
    }
    expect((await draftRow(ids.org, id, "turn-u")).entry).toBe(ENTRY);
    const at = await state(id, "turn-u");
    expect(last?.kind === "ok" && last.bundleHash).toBe(at.bundleHash);
    const next = await applyTemplateOps(ctx(), {
      id,
      ops: setText("First line", "Again")(at.moduleSet),
      bundleHash: last?.kind === "ok" ? last.bundleHash : "",
      turnId: "turn-u",
      commit: false,
      source: "api",
    });
    expect(next).toMatchObject({ kind: "ok", stale: false });
  });

  it("stage, stage, undo, stage, then a library change: both staged changes undo", async () => {
    const id = await createWith(ctx(), ENTRY);
    await stage(id, "turn-s", setText("First line", "A"));
    await stage(id, "turn-s", setText("Second line", "B"));
    expect(await undo(id, "turn-s", 2)).toMatchObject({ kind: "ok" });
    await stage(id, "turn-s", setText("A", "C"));
    await changeFooter();

    expect(await undo(id, "turn-s", 3)).toMatchObject({ kind: "ok" });
    expect(await undo(id, "turn-s", 1)).toMatchObject({
      kind: "ok",
      lastSeq: null,
    });
    expect((await draftRow(ids.org, id, "turn-s")).entry).toBe(ENTRY);
  });

  it.each([
    ["a no-op change (empty inverse)", setText("First line", "First line")],
    ["a replaceSource change", replaceEntry(ENTRY.replace("Second", "2nd"))],
    [
      "a setInline change (restore ops in the inverse)",
      (ms: ModuleSet): Op[] => {
        const node = [...parse(ms).nodes.values()].find(
          (n) =>
            n.kind === "element" &&
            n.tag === "Text" &&
            n.children.some(
              (ch) => ch.kind === "text" && ch.value.trim() === "First line"
            )
        );
        return [
          {
            op: "setInline",
            id: node?.id ?? "",
            runs: [
              { type: "text", text: "First ", marks: [] },
              {
                type: "text",
                text: "line",
                marks: [{ type: "link", href: "https://wraps.dev/x" }],
              },
            ],
          },
        ];
      },
    ],
  ])("%s undoes across a library change", async (_name, ops) => {
    const id = await createWith(ctx(), ENTRY);
    await stage(id, "turn-k", ops);
    await changeFooter();
    expect(await undo(id, "turn-k", 1)).toMatchObject({ kind: "ok" });
    expect((await draftRow(ids.org, id, "turn-k")).entry).toBe(ENTRY);
  });

  it("a draft whose stored hashes describe an older library still keeps and undoes", async () => {
    const id = await createWith(ctx(), ENTRY);
    await stage(id, "turn-o", setText("First line", "One"));
    await stage(id, "turn-o", setText("Second line", "Two"));
    await db
      .update(templateDraft)
      .set({ baseBundleHash: "old-library", bundleHash: "old-library" })
      .where(
        and(
          eq(templateDraft.organizationId, ids.org),
          eq(templateDraft.templateId, id)
        )
      );
    await db
      .update(templateOp)
      .set({ baseBundleHash: "old-library", resultBundleHash: "old-library" })
      .where(
        and(
          eq(templateOp.organizationId, ids.org),
          eq(templateOp.templateId, id)
        )
      );

    expect(await undo(id, "turn-o", 2)).toMatchObject({ kind: "ok" });
    expect(await keepDraft(ctx(), { id, turnId: "turn-o" })).toMatchObject({
      kind: "ok",
      keptSeqs: [1],
    });
    expect((await templateRow(ids.org, id))?.source).toContain("One");
  });

  it("undoes through an intermediate entry that imports the changed file when neither end does", async () => {
    const id = await createWith(ctx(), NO_FOOTER);
    await stage(id, "turn-i", replaceEntry(ENTRY));
    await stage(
      id,
      "turn-i",
      replaceEntry(NO_FOOTER.replace("Second line", "Final"))
    );
    await changeFooter();

    expect(await undo(id, "turn-i", 2)).toMatchObject({ kind: "ok" });
    expect((await draftRow(ids.org, id, "turn-i")).entry).toBe(ENTRY);
    expect(await undo(id, "turn-i", 1)).toMatchObject({ kind: "ok" });
    expect((await draftRow(ids.org, id, "turn-i")).entry).toBe(NO_FOOTER);
  });

  it("keep refuses a draft whose template's entry moved, with the template's hash; undo still works", async () => {
    const id = await createWith(ctx(), ENTRY);
    await stage(id, "turn-m", setText("First line", "Draft"));
    const saved = await saveTemplateSource(ctx(), {
      id,
      source: ENTRY.replace("Second line", "Saved elsewhere"),
    });
    expect(saved.kind).toBe("ok");
    await changeFooter();

    expect(await keepDraft(ctx(), { id, turnId: "turn-m" })).toEqual({
      kind: "conflict",
      reason: "bundleHash",
      opIndex: null,
      currentBundleHash: (await state(id)).bundleHash,
    });
    const listed = await listOpenDrafts(ctx(), { id });
    expect(listed.kind === "ok" && listed.drafts[0]?.stale).toBe(true);
    expect(await undo(id, "turn-m", 1)).toMatchObject({ kind: "ok" });
  });

  it("keep answers unparseable when a library file breaks the draft (and the template), changes nothing, and keeps once fixed", async () => {
    const id = await createWith(ctx(), ENTRY);
    await stage(id, "turn-b", setText("First line", "Kept later"));
    await changeFooter(SYNTAX_ERROR);
    const draftBefore = await draftRow(ids.org, id, "turn-b");
    const opsBefore = await opRows(ids.org, id);

    const refused = await keepDraft(ctx(), { id, turnId: "turn-b" });
    expect(refused).toMatchObject({ kind: "unparseable" });
    expect(await draftRow(ids.org, id, "turn-b")).toEqual(draftBefore);
    expect(await opRows(ids.org, id)).toEqual(opsBefore);
    expect(draftBefore.status).toBe("open");

    await changeFooter(FOOTER_V2);
    expect(await keepDraft(ctx(), { id, turnId: "turn-b" })).toMatchObject({
      kind: "ok",
    });
    expect((await templateRow(ids.org, id))?.source).toContain("Kept later");
  });

  it("keep answers unparseable when only the draft's entry imports the broken file", async () => {
    const id = await createWith(ctx(), NO_FOOTER);
    await stage(id, "turn-d", replaceEntry(ENTRY));
    await changeFooter(SYNTAX_ERROR);

    expect(await keepDraft(ctx(), { id, turnId: "turn-d" })).toMatchObject({
      kind: "unparseable",
    });
    expect((await draftRow(ids.org, id, "turn-d")).status).toBe("open");
    expect((await templateRow(ids.org, id))?.source).toBe(NO_FOOTER);
  });

  it("keep succeeds when the broken file breaks the template but the draft dropped its import", async () => {
    const id = await createWith(ctx(), ENTRY);
    await stage(id, "turn-r", replaceEntry(NO_FOOTER));
    await changeFooter(SYNTAX_ERROR);

    expect(await keepDraft(ctx(), { id, turnId: "turn-r" })).toMatchObject({
      kind: "ok",
    });
    expect((await templateRow(ids.org, id))?.source).toBe(NO_FOOTER);
  });

  it("another org's draft on a template importing the same path is untouched and still keeps and undoes", async () => {
    await putLibraryFile(otherCtx(), { path: FOOTER_PATH, source: FOOTER });
    const theirs = await createWith(otherCtx(), ENTRY);
    await stage(theirs, "turn-x", setText("First line", "Theirs"), otherCtx());
    await stage(theirs, "turn-x", setText("Second line", "Also"), otherCtx());
    const draftBefore = await draftRow(ids.otherOrg, theirs, "turn-x");
    const opsBefore = await opRows(ids.otherOrg, theirs);

    await changeFooter();

    expect(await draftRow(ids.otherOrg, theirs, "turn-x")).toEqual(draftBefore);
    expect(await opRows(ids.otherOrg, theirs)).toEqual(opsBefore);
    expect(
      await undoDraftChange(otherCtx(), {
        id: theirs,
        turnId: "turn-x",
        seq: 2,
      })
    ).toMatchObject({ kind: "ok" });
    expect(
      await keepDraft(otherCtx(), { id: theirs, turnId: "turn-x" })
    ).toMatchObject({ kind: "ok", keptSeqs: [1] });
  });

  it("a library write writes no template, draft or op row", async () => {
    const id = await createWith(ctx(), ENTRY);
    await stage(id, "turn-w", setText("First line", "Staged"));
    const before = {
      template: await templateRow(ids.org, id),
      draft: await draftRow(ids.org, id, "turn-w"),
      ops: await opRows(ids.org, id),
    };

    await changeFooter();
    await changeFooter(SYNTAX_ERROR);

    expect({
      template: await templateRow(ids.org, id),
      draft: await draftRow(ids.org, id, "turn-w"),
      ops: await opRows(ids.org, id),
    }).toEqual(before);
  });
});
