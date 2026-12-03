import { createHash } from "node:crypto";
import { and, db, desc, eq, template, templateVersion } from "@wraps/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createTemplate,
  duplicateTemplate,
  markPublished,
  markUnpublished,
  patchTemplate,
  restoreTemplateVersion,
  runEngine,
  saveTemplateSource,
  snapshotTemplateVersion,
} from "../index";
import {
  addLibraryFile,
  CLIENT_HTML,
  CODE_ONLY,
  cleanup,
  ctxFor,
  FOOTER,
  FOOTER_PATH,
  fixtureIds,
  inProcessCompiler,
  recordingLogger,
  resetOrg,
  SIMPLE,
  SIMPLE_V2,
  SYNTAX_ERROR,
  seed,
  WITH_FOOTER,
} from "./fixtures";

const ids = fixtureIds("tstore");
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

async function versionsOf(templateId: string) {
  return db
    .select()
    .from(templateVersion)
    .where(eq(templateVersion.templateId, templateId))
    .orderBy(desc(templateVersion.version));
}

async function rowOf(id: string) {
  const [row] = await db
    .select()
    .from(template)
    .where(and(eq(template.id, id), eq(template.organizationId, ids.org)));
  return row;
}

async function create(
  source: string | null,
  extra: Record<string, unknown> = {}
) {
  return createTemplate(ctxFor(ids, "dashboard"), {
    name: "T",
    content: {},
    source,
    compiledHtml: CLIENT_HTML,
    ...extra,
  });
}

beforeAll(() => seed(ids));
afterAll(() => cleanup(ids));
beforeEach(() => resetOrg(ids));

describe("engine", () => {
  it("a closure path absent from the module set is code-only, never compiled (plan 088 STOP check)", async () => {
    const outcome = await runEngine({
      source: WITH_FOOTER,
      channel: "email",
      sourceFormat: "react-email",
      entry: "templates/x.tsx",
      library: {},
      compile: inProcessCompiler,
    });
    expect(outcome.ran).toBe(true);
    if (!outcome.ran) return;
    expect(outcome.result?.codeOnly).toBe(true);
    expect(outcome.compiled).toBe(false);
    expect(outcome.bundleHash).toBeNull();
  });

  it("a syntax error is an issue, not an engine failure", async () => {
    const { log, errors } = recordingLogger();
    const outcome = await runEngine({
      source: SYNTAX_ERROR,
      channel: "email",
      sourceFormat: "react-email",
      entry: "templates/x.tsx",
      library: {},
      compile: inProcessCompiler,
      log,
    });
    expect(outcome.ran && outcome.compiled).toBe(false);
    expect(outcome.ran && outcome.issues.length).toBe(1);
    expect(errors).toEqual([]);
  });

  it("a compiler that rejects or times out is 'not compiled', logged, and never throws", async () => {
    const { log, warns, errors } = recordingLogger();
    const base = {
      source: SIMPLE,
      channel: "email" as const,
      sourceFormat: "react-email" as const,
      entry: "templates/x.tsx",
      library: {},
      log,
    };
    const failed = await runEngine({
      ...base,
      compile: () => Promise.reject(new Error("renderer down")),
    });
    expect(failed.ran && failed.compiled).toBe(false);
    expect(errors).toHaveLength(1);
    const slow = await runEngine({
      ...base,
      timeoutMs: 20,
      compile: (ms) =>
        new Promise((resolve) =>
          setTimeout(
            () => resolve(inProcessCompiler(ms, { timeoutMs: 0 })),
            500
          )
        ),
    });
    expect(slow.ran && slow.compiled).toBe(false);
    expect(warns).toHaveLength(1);
  });

  it("a failing compiler still lets the write succeed with the client's fallback", async () => {
    const row = await createTemplate(
      ctxFor(ids, "dashboard", {
        compile: () => Promise.reject(new Error("down")),
        log: recordingLogger().log,
      }),
      { name: "T", content: {}, source: SIMPLE, compiledHtml: CLIENT_HTML }
    );
    expect(row.compiledHtml).toBe(CLIENT_HTML);
    expect(row.visualEditable).toBe(false);
    expect(row.sourceHash).toBe(sha(SIMPLE));
  });

  it("partial output from a compile with issues is never stored (engine rule 3)", async () => {
    const real = await inProcessCompiler(
      { entry: "templates/x.tsx", files: { "templates/x.tsx": SIMPLE } },
      { timeoutMs: 5000 }
    );
    const row = await createTemplate(
      ctxFor(ids, "dashboard", {
        compile: async () => ({
          ...real,
          compiledHtml: "<p>partial</p>",
          compiledText: "partial",
          issues: [{ at: "x", message: "refused" }],
        }),
      }),
      { name: "T", content: {}, source: SIMPLE, compiledHtml: CLIENT_HTML }
    );
    expect(row.compiledHtml).toBe(CLIENT_HTML);
    expect(row.compiledText).toBeNull();
    expect(row.visualEditable).toBe(false);
    expect(row.bundleHash).toBeNull();
    expect(row.engineIssues).toEqual([{ at: "x", message: "refused" }]);
  });
});

describe("createTemplate", () => {
  it("compiles on the server: engine HTML, text and variables; hashes; visualEditable", async () => {
    const row = await create(SIMPLE);
    expect(row.organizationId).toBe(ids.org);
    expect(row.sourceHash).toBe(sha(SIMPLE));
    expect(row.compiledHtml).not.toBe(CLIENT_HTML);
    expect(row.compiledHtml).toContain("{{#if firstName}}");
    expect(row.compiledText).toContain("Hello");
    expect(row.variables).toEqual([{ name: "firstName", fallback: "there" }]);
    expect(row.visualEditable).toBe(true);
    expect(row.engineIssues).toEqual([]);
    expect(row.libraryImports).toEqual([]);
    expect(row.bundleHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.lastEditedFrom).toBe("dashboard");
    expect(row.lastEditedBy).toBe(ids.user);
    expect(row.createdBy).toBe(ids.user);
    expect(await versionsOf(row.id)).toEqual([]);
  });

  it("resolves library imports from the org's library files", async () => {
    await addLibraryFile(ids.org, FOOTER_PATH, FOOTER);
    const row = await create(WITH_FOOTER, { slug: "with-footer" });
    expect(row.visualEditable).toBe(true);
    expect(row.libraryImports).toEqual([FOOTER_PATH]);
    expect(row.compiledHtml).toContain("Sent by Acme");
  });

  it("another org's library file is not in the module set", async () => {
    await addLibraryFile(ids.otherOrg, FOOTER_PATH, FOOTER);
    const row = await create(WITH_FOOTER);
    expect(row.visualEditable).toBe(false);
    expect(row.compiledHtml).toBe(CLIENT_HTML);
    expect(row.bundleHash).toBeNull();
  });

  it("falls back to the client's HTML for a code-only template and records the issues", async () => {
    const row = await create(CODE_ONLY);
    expect(row.compiledHtml).toBe(CLIENT_HTML);
    expect(row.visualEditable).toBe(false);
    expect(row.engineIssues.length).toBeGreaterThan(0);
    expect(row.bundleHash).toBeNull();
    expect(row.sourceHash).toBe(sha(CODE_ONLY));
  });

  it("skips the engine for SMS and for no source", async () => {
    const sms = await create("Hi {{name}}", {
      channel: "sms",
      compiledText: "Hi {{name}}",
    });
    expect(sms.visualEditable).toBe(false);
    expect(sms.engineIssues).toEqual([]);
    expect(sms.libraryImports).toBeNull();
    expect(sms.compiledText).toBe("Hi {{name}}");
    expect(sms.sourceHash).toBe(sha("Hi {{name}}"));
    const empty = await create(null);
    expect(empty.sourceHash).toBeNull();
    expect(empty.compiledHtml).toBe(CLIENT_HTML);
  });
});

describe("saveTemplateSource", () => {
  it("stores engine output, a fresh hash and a version row with sourceHash, libraryHashes and lastEditedFrom", async () => {
    await addLibraryFile(ids.org, FOOTER_PATH, FOOTER);
    const t = await create(SIMPLE);
    const r = await saveTemplateSource(ctxFor(ids, "dashboard"), {
      id: t.id,
      source: WITH_FOOTER,
      compiledHtml: CLIENT_HTML,
      testData: { name: "Ada" },
    });
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    expect(r.template.sourceHash).toBe(sha(WITH_FOOTER));
    expect(r.template.compiledHtml).toContain("Sent by Acme");
    expect(r.template.testData).toEqual({ name: "Ada" });
    const [v] = await versionsOf(t.id);
    expect(v?.sourceHash).toBe(sha(WITH_FOOTER));
    expect(v?.libraryHashes).toEqual({ [FOOTER_PATH]: sha(FOOTER) });
    expect(v?.lastEditedFrom).toBe("dashboard");
    expect(v?.version).toBe(1);
  });

  it("keeps the client's fields when the engine can't compile", async () => {
    const t = await create(SIMPLE);
    const r = await saveTemplateSource(ctxFor(ids, "dashboard"), {
      id: t.id,
      source: CODE_ONLY,
      compiledHtml: CLIENT_HTML,
      compiledText: "client text",
      variables: [{ name: "x" }],
    });
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(r.template.compiledHtml).toBe(CLIENT_HTML);
    expect(r.template.compiledText).toBe("client text");
    expect(r.template.variables).toEqual([{ name: "x" }]);
    expect(r.template.visualEditable).toBe(false);
  });

  it("writes no second version row when the source is unchanged", async () => {
    const t = await create(SIMPLE);
    const ctx = ctxFor(ids, "dashboard");
    await saveTemplateSource(ctx, { id: t.id, source: SIMPLE_V2 });
    await saveTemplateSource(ctx, { id: t.id, source: SIMPLE_V2 });
    expect(await versionsOf(t.id)).toHaveLength(1);
  });

  it("ifMatch: a stale hash is a conflict carrying the row's state; the row is unchanged", async () => {
    const t = await create(SIMPLE);
    const r = await saveTemplateSource(ctxFor(ids, "dashboard"), {
      id: t.id,
      source: SIMPLE_V2,
      ifMatch: sha("something else"),
    });
    expect(r.kind).toBe("conflict");
    if (r.kind !== "conflict") return;
    expect(r.current.sourceHash).toBe(sha(SIMPLE));
    expect(r.current.lastEditedFrom).toBe("dashboard");
    expect((await rowOf(t.id))?.source).toBe(SIMPLE);
    expect(await versionsOf(t.id)).toEqual([]);
  });

  it("ifMatch: the current hash wins; null keeps last-write-wins", async () => {
    const t = await create(SIMPLE);
    const ctx = ctxFor(ids, "dashboard");
    const a = await saveTemplateSource(ctx, {
      id: t.id,
      source: SIMPLE_V2,
      ifMatch: sha(SIMPLE),
    });
    expect(a.kind).toBe("ok");
    const b = await saveTemplateSource(ctx, {
      id: t.id,
      source: SIMPLE,
      ifMatch: null,
    });
    expect(b.kind).toBe("ok");
  });

  it("ifMatch: of two concurrent saves from the same hash, exactly one wins", async () => {
    const t = await create(SIMPLE);
    const save = (source: string) =>
      db.transaction((tx) =>
        saveTemplateSource(ctxFor(ids, "dashboard", { db: tx }), {
          id: t.id,
          source,
          ifMatch: sha(SIMPLE),
        })
      );
    const results = await Promise.all([save(SIMPLE_V2), save(CODE_ONLY)]);
    const kinds = results.map((r) => r.kind).sort();
    expect(kinds).toEqual(["conflict", "ok"]);
    expect(await versionsOf(t.id)).toHaveLength(1);
  });

  it("another org's template is not found", async () => {
    const t = await create(SIMPLE);
    const r = await saveTemplateSource(
      ctxFor(ids, "dashboard", { organizationId: ids.otherOrg }),
      {
        id: t.id,
        source: SIMPLE_V2,
      }
    );
    expect(r.kind).toBe("not_found");
    expect((await rowOf(t.id))?.source).toBe(SIMPLE);
  });
});

describe("patchTemplate", () => {
  it("metadata only: no compile, no version row, lastEditedFrom = origin", async () => {
    const t = await create(CODE_ONLY);
    const r = await patchTemplate(ctxFor(ids, "api"), {
      id: t.id,
      fields: { name: "Renamed" },
    });
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(r.template.name).toBe("Renamed");
    expect(r.template.lastEditedFrom).toBe("api");
    expect(r.template.compiledHtml).toBe(CLIENT_HTML);
    expect(await versionsOf(t.id)).toEqual([]);
  });

  it("with source: engine output when it compiles, a version row, hash", async () => {
    const t = await create(CODE_ONLY);
    const r = await patchTemplate(ctxFor(ids, "api"), {
      id: t.id,
      fields: { compiledHtml: "<p>client</p>" },
      source: SIMPLE,
    });
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(r.template.compiledHtml).toContain("{{#if firstName}}");
    expect(r.template.sourceHash).toBe(sha(SIMPLE));
    expect(r.template.visualEditable).toBe(true);
    const [v] = await versionsOf(t.id);
    expect(v?.lastEditedFrom).toBe("api");
    expect(v?.sourceHash).toBe(sha(SIMPLE));
  });

  it("with source that doesn't compile: absent compiled fields keep their stored values", async () => {
    const t = await create(SIMPLE);
    const before = await rowOf(t.id);
    const r = await patchTemplate(ctxFor(ids, "api"), {
      id: t.id,
      fields: {},
      source: CODE_ONLY,
    });
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(r.template.compiledHtml).toBe(before?.compiledHtml);
    expect(r.template.compiledText).toBe(before?.compiledText);
    expect(r.template.visualEditable).toBe(false);
  });

  it("ifMatch mismatch is a conflict, also on a metadata-only patch", async () => {
    const t = await create(SIMPLE);
    const r = await patchTemplate(ctxFor(ids, "api"), {
      id: t.id,
      fields: { name: "x" },
      ifMatch: "nope",
    });
    expect(r.kind).toBe("conflict");
  });

  it("another org's template is not found", async () => {
    const t = await create(SIMPLE);
    const ctx = ctxFor(ids, "api", { organizationId: ids.otherOrg });
    expect(
      (await patchTemplate(ctx, { id: t.id, fields: { name: "x" } })).kind
    ).toBe("not_found");
    expect(
      (await patchTemplate(ctx, { id: t.id, fields: {}, source: SIMPLE_V2 }))
        .kind
    ).toBe("not_found");
  });
});

describe("duplicateTemplate", () => {
  it("sets a hash and engine output; never copies slug or publish state", async () => {
    const t = await create(SIMPLE, { slug: "orig" });
    await markPublished(ctxFor(ids, "dashboard"), {
      ids: [t.id],
      fields: {
        status: "PUBLISHED",
        publishedAt: new Date(),
        sesTemplateName: "x",
      },
    });
    const dup = await duplicateTemplate(ctxFor(ids, "api"), {
      id: t.id,
      copy: (o) => ({
        name: `${o.name} (Copy)`,
        content: o.content,
        source: o.source,
      }),
    });
    expect(dup?.sourceHash).toBe(sha(SIMPLE));
    expect(dup?.slug).toBeNull();
    expect(dup?.status).toBe("DRAFT");
    expect(dup?.publishedBundleHash).toBeNull();
    expect(dup?.sesTemplateName).toBeNull();
    expect(dup?.visualEditable).toBe(true);
    expect(dup?.lastEditedFrom).toBe("api");
  });

  it("copies compiled output and engine state from the original when the engine can't compile", async () => {
    const t = await create(CODE_ONLY);
    const dup = await duplicateTemplate(ctxFor(ids, "dashboard"), {
      id: t.id,
      copy: (o) => ({ name: o.name, content: o.content, source: o.source }),
    });
    expect(dup?.compiledHtml).toBe(CLIENT_HTML);
    expect(dup?.engineIssues).toEqual(t.engineIssues);
    expect(dup?.libraryImports).toEqual(t.libraryImports);
  });

  it("another org's template is not found", async () => {
    const t = await create(SIMPLE);
    const dup = await duplicateTemplate(
      ctxFor(ids, "api", { organizationId: ids.otherOrg }),
      {
        id: t.id,
        copy: (o) => ({ name: o.name, content: o.content }),
      }
    );
    expect(dup).toBeNull();
  });
});

describe("restoreTemplateVersion", () => {
  it("writes the backup and restore rows, refreshes sourceHash and compiledText", async () => {
    const t = await create(SIMPLE);
    const ctx = ctxFor(ids, "dashboard");
    await saveTemplateSource(ctx, { id: t.id, source: SIMPLE_V2 }); // v1
    await saveTemplateSource(ctx, {
      id: t.id,
      source: CODE_ONLY,
      compiledHtml: CLIENT_HTML,
    }); // v2
    const [, v1] = await versionsOf(t.id);
    const r = await restoreTemplateVersion(ctx, {
      id: t.id,
      versionId: v1?.id as string,
    });
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(r.restoredFromVersion).toBe(1);
    expect(r.template.source).toBe(SIMPLE_V2);
    expect(r.template.sourceHash).toBe(sha(SIMPLE_V2));
    expect(r.template.compiledText).toContain("Hi there");
    expect(r.template.visualEditable).toBe(true);
    const versions = await versionsOf(t.id);
    expect(versions.map((v) => [v.version, v.changeNote])).toEqual([
      [4, "Restored from v1"],
      [3, "Backup before restoring to v1"],
      [2, null],
      [1, null],
    ]);
    expect(versions[0]?.sourceHash).toBe(sha(SIMPLE_V2));
    expect(versions[1]?.sourceHash).toBe(sha(CODE_ONLY));
  });

  it("fallback: the version's HTML with text recomputed from it", async () => {
    const t = await create(CODE_ONLY);
    const ctx = ctxFor(ids, "dashboard");
    await saveTemplateSource(ctx, {
      id: t.id,
      source: `${CODE_ONLY}\n// v1`,
      compiledHtml: "<p>Version one</p>",
    });
    await saveTemplateSource(ctx, { id: t.id, source: `${CODE_ONLY}\n// v2` });
    const v1 = (await versionsOf(t.id)).find((v) => v.version === 1);
    const r = await restoreTemplateVersion(ctx, {
      id: t.id,
      versionId: v1?.id as string,
    });
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(r.template.compiledHtml).toBe("<p>Version one</p>");
    expect(r.template.compiledText).toBe("Version one");
  });

  it("another org cannot restore, nor read a version through a template it doesn't own", async () => {
    const t = await create(SIMPLE);
    await saveTemplateSource(ctxFor(ids, "dashboard"), {
      id: t.id,
      source: SIMPLE_V2,
    });
    const [v] = await versionsOf(t.id);
    const other = ctxFor(ids, "dashboard", { organizationId: ids.otherOrg });
    expect(
      (
        await restoreTemplateVersion(other, {
          id: t.id,
          versionId: v?.id as string,
        })
      ).kind
    ).toBe("template_not_found");
    const mine = await create(SIMPLE);
    const r = await restoreTemplateVersion(ctxFor(ids, "dashboard"), {
      id: mine.id,
      versionId: v?.id as string,
    });
    expect(r.kind).toBe("version_not_found");
  });
});

describe("snapshotTemplateVersion", () => {
  it("records sourceHash, libraryHashes and lastEditedFrom", async () => {
    await addLibraryFile(ids.org, FOOTER_PATH, FOOTER);
    const t = await create(WITH_FOOTER);
    const r = await snapshotTemplateVersion(ctxFor(ids, "dashboard"), {
      id: t.id,
      changeNote: "manual",
    });
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(r.version.sourceHash).toBe(sha(WITH_FOOTER));
    expect(r.version.libraryHashes).toEqual({ [FOOTER_PATH]: sha(FOOTER) });
    expect(r.version.lastEditedFrom).toBe("dashboard");
    expect(r.version.changeNote).toBe("manual");
  });

  it("another org's template is not found", async () => {
    const t = await create(SIMPLE);
    const r = await snapshotTemplateVersion(
      ctxFor(ids, "dashboard", { organizationId: ids.otherOrg }),
      {
        id: t.id,
        changeNote: null,
      }
    );
    expect(r.kind).toBe("not_found");
  });
});

describe("markPublished / markUnpublished", () => {
  it("set publishedBundleHash to the bundleHash, then clear it; neither touches lastEditedFrom", async () => {
    const t = await create(SIMPLE);
    const ctx = ctxFor(ids, "api");
    const n = await markPublished(ctx, {
      ids: [t.id],
      fields: { status: "PUBLISHED", publishedAt: new Date() },
    });
    expect(n).toBe(1);
    let row = await rowOf(t.id);
    expect(row?.publishedBundleHash).toBe(t.bundleHash);
    expect(row?.lastEditedFrom).toBe("dashboard");
    await markUnpublished(ctx, {
      ids: [t.id],
      fields: { status: "DRAFT", publishedAt: null, sesTemplateName: null },
    });
    row = await rowOf(t.id);
    expect(row?.publishedBundleHash).toBeNull();
    expect(row?.status).toBe("DRAFT");
  });

  it("a null bundleHash publishes as null (unknown)", async () => {
    const t = await create(CODE_ONLY);
    await markPublished(ctxFor(ids, "api"), {
      ids: [t.id],
      fields: { publishedAt: new Date() },
    });
    expect((await rowOf(t.id))?.publishedBundleHash).toBeNull();
  });

  it("another org's ids are not updated", async () => {
    const t = await create(SIMPLE);
    const n = await markPublished(
      ctxFor(ids, "api", { organizationId: ids.otherOrg }),
      {
        ids: [t.id],
        fields: { status: "PUBLISHED" },
      }
    );
    expect(n).toBe(0);
    expect((await rowOf(t.id))?.status).toBe("DRAFT");
  });
});
