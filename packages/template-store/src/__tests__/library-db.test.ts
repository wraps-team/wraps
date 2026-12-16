/**
 * The library write path against the real DB (the worktree's wt-* branch):
 * `putLibraryFile`'s `ifMatch` modes, races, caps and version rows, and the
 * org-scoped reads.
 */
import {
  and,
  db,
  eq,
  templateLibraryFile,
  templateLibraryFileVersion,
} from "@wraps/db";
import { sourceHash } from "@wraps/template-engine";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createTemplate,
  getLibraryFile,
  IF_MATCH_EMPTY,
  LIBRARY_MAX_BYTES,
  LIBRARY_MAX_FILES,
  listLibraryFiles,
  putLibraryFile,
} from "../index";
import {
  addLibraryFile,
  cleanup,
  ctxFor,
  FOOTER,
  FOOTER_PATH,
  fixtureIds,
  resetOrg,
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
