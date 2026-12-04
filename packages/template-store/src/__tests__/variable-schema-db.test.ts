/**
 * Plan 099a step 4: every write that stores compiled output stores the
 * compiler's variableSchema beside it (or null), on the template row and on
 * the version rows. The engine emits its own schema (step 7); these tests
 * compile through a wrapper that swaps in a fixed, name-only one, so each
 * assertion is about where the store writes it, not what the engine derives.
 */
import { createHash } from "node:crypto";
import {
  and,
  db,
  desc,
  eq,
  type TemplateVariableSchemaEntry,
  template,
  templateVersion,
} from "@wraps/db";
import { compile } from "@wraps/template-engine";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type CliPushBody,
  createTemplate,
  duplicateTemplate,
  patchTemplate,
  restoreTemplateVersion,
  saveTemplateSource,
  snapshotTemplateVersion,
  type TemplateCompiler,
  upsertTemplateFromCli,
} from "../index";
import {
  CLIENT_HTML,
  CODE_ONLY,
  cleanup,
  ctxFor,
  fixtureIds,
  resetOrg,
  seed,
} from "./fixtures";

const ids = fixtureIds("tstvs");
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

/** A template that renders `{{name}}`, so each source has its own schema. */
const uses = (name: string) =>
  `import { Html, Text } from "@react-email/components";\nexport default function T() {\n  return <Html><Text>Hi {"{{${name}}}"}</Text></Html>;\n}\n`;

const schemaOf = (names: string[]): TemplateVariableSchemaEntry[] =>
  names.map((name) => ({
    name,
    sesName: name,
    type: "string",
    required: true,
  }));

/** The in-process engine, with its schema replaced by a fixed one. */
const withSchema: TemplateCompiler = async (moduleSet) => {
  const result = await compile(moduleSet);
  return {
    ...result,
    variableSchema: schemaOf(result.variables.map((v) => v.name)),
  };
};

const rejecting: TemplateCompiler = () =>
  Promise.reject(new Error("renderer down"));

const ctx = (origin: "dashboard" | "api" | "cli" = "dashboard") =>
  ctxFor(ids, origin, { compile: withSchema });

async function rowOf(id: string) {
  const [row] = await db
    .select()
    .from(template)
    .where(and(eq(template.id, id), eq(template.organizationId, ids.org)));
  return row;
}

/** Version rows, newest first, read through the org-scoped template. */
async function versionsOf(templateId: string) {
  return db
    .select({ version: templateVersion })
    .from(templateVersion)
    .innerJoin(template, eq(template.id, templateVersion.templateId))
    .where(
      and(
        eq(templateVersion.templateId, templateId),
        eq(template.organizationId, ids.org)
      )
    )
    .orderBy(desc(templateVersion.version))
    .then((rows) => rows.map((r) => r.version));
}

async function create(source: string) {
  return createTemplate(ctx(), {
    name: "T",
    content: {},
    source,
    compiledHtml: CLIENT_HTML,
  });
}

beforeAll(() => seed(ids));
afterAll(() => cleanup(ids));
beforeEach(() => resetOrg(ids));

describe("compile-on-write stores the variable schema", () => {
  it("a compile writes it; a compile that fails or is rejected writes null", async () => {
    const t = await create(uses("a"));
    expect(t.variableSchema).toEqual(schemaOf(["a"]));

    const failed = await saveTemplateSource(ctx(), {
      id: t.id,
      source: CODE_ONLY,
      compiledHtml: CLIENT_HTML,
    });
    if (failed.kind !== "ok") throw new Error(failed.kind);
    expect(failed.template.compiledHtml).toBe(CLIENT_HTML);
    expect(failed.template.variableSchema).toBeNull();

    await saveTemplateSource(ctx(), { id: t.id, source: uses("b") });
    expect((await rowOf(t.id))?.variableSchema).toEqual(schemaOf(["b"]));
    const rejected = await saveTemplateSource(
      ctxFor(ids, "dashboard", { compile: rejecting }),
      { id: t.id, source: uses("c") }
    );
    if (rejected.kind !== "ok") throw new Error(rejected.kind);
    expect(rejected.template.variableSchema).toBeNull();
  });

  it("an older renderer that sends no schema stores null, never a stale one", async () => {
    const t = await create(uses("a"));
    const older: TemplateCompiler = async (moduleSet) => {
      const { variableSchema: _omitted, ...result } = await compile(moduleSet);
      return result;
    };
    const r = await saveTemplateSource(
      ctxFor(ids, "dashboard", { compile: older }),
      { id: t.id, source: uses("b") }
    );
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(r.template.visualEditable).toBe(true);
    expect(r.template.variableSchema).toBeNull();
  });

  it("a version row copies the row it was written beside", async () => {
    const t = await create(uses("a"));
    await saveTemplateSource(ctx(), { id: t.id, source: uses("b") });
    await patchTemplate(ctx("api"), {
      id: t.id,
      fields: {},
      source: uses("c"),
    });
    const [v2, v1] = await versionsOf(t.id);
    expect(v1?.variableSchema).toEqual(schemaOf(["b"]));
    expect(v2?.variableSchema).toEqual(schemaOf(["c"]));
  });

  it("restore: the backup copies the current row, the template recompiles, the restore row copies the template", async () => {
    const t = await create(uses("a"));
    await saveTemplateSource(ctx(), { id: t.id, source: uses("b") }); // v1
    await saveTemplateSource(ctx(), { id: t.id, source: uses("c") }); // v2
    const v1 = (await versionsOf(t.id)).find((v) => v.version === 1);
    const r = await restoreTemplateVersion(ctx(), {
      id: t.id,
      versionId: v1?.id as string,
    });
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(r.template.variableSchema).toEqual(schemaOf(["b"]));
    const [restored, backup] = await versionsOf(t.id);
    expect(backup?.changeNote).toBe("Backup before restoring to v1");
    expect(backup?.variableSchema).toEqual(schemaOf(["c"]));
    expect(restored?.changeNote).toBe("Restored from v1");
    expect(restored?.variableSchema).toEqual(schemaOf(["b"]));
  });

  it("restore with a rejected compile stores null on the template and the restore row", async () => {
    const t = await create(uses("a"));
    await saveTemplateSource(ctx(), { id: t.id, source: uses("b") }); // v1
    await saveTemplateSource(ctx(), { id: t.id, source: uses("c") }); // v2
    const v1 = (await versionsOf(t.id)).find((v) => v.version === 1);
    const r = await restoreTemplateVersion(
      ctxFor(ids, "dashboard", { compile: rejecting }),
      { id: t.id, versionId: v1?.id as string }
    );
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(r.template.variableSchema).toBeNull();
    const [restored, backup] = await versionsOf(t.id);
    expect(backup?.variableSchema).toEqual(schemaOf(["c"]));
    expect(restored?.variableSchema).toBeNull();
  });

  it("a snapshot copies the template's schema", async () => {
    const t = await create(uses("a"));
    const r = await snapshotTemplateVersion(ctx(), {
      id: t.id,
      changeNote: "manual",
    });
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(r.version.variableSchema).toEqual(schemaOf(["a"]));
  });

  it("a duplicate that doesn't compile copies the original's schema beside its HTML", async () => {
    const t = await create(uses("a"));
    const copy = (o: typeof t) => ({
      name: o.name,
      content: o.content,
      source: o.source,
    });
    const dup = await duplicateTemplate(
      ctxFor(ids, "dashboard", { compile: rejecting }),
      { id: t.id, copy }
    );
    expect(dup?.compiledHtml).toBe(t.compiledHtml);
    expect(dup?.variableSchema).toEqual(schemaOf(["a"]));
    const compiled = await duplicateTemplate(ctx(), { id: t.id, copy });
    expect(compiled?.variableSchema).toEqual(schemaOf(["a"]));
  });
});

describe("a CLI push stores the schema only when the engine's HTML is the CLI's", () => {
  const source = uses("orderId");
  const body = (compiledHtml: string): CliPushBody => ({
    slug: "order",
    source,
    compiledHtml,
    compiledText: "cli text",
    subject: "Order",
    emailType: "transactional",
    variables: [{ name: "orderId" }, { name: "cliOnly" }],
    sourceHash: sha(source),
    sesTemplateName: "wraps-order",
    cliProjectPath: "templates/order.tsx",
    force: true,
  });

  it("same HTML: stores the engine's schema, keeps the CLI's variables, and the version row copies it", async () => {
    const engine = await compile({
      entry: "templates/order.tsx",
      files: { "templates/order.tsx": source },
    });
    const r = await upsertTemplateFromCli(ctx("cli"), {
      body: body(engine.compiledHtml),
    });
    const row = await rowOf(r.id);
    expect(row?.visualEditable).toBe(true);
    expect(row?.variableSchema).toEqual(schemaOf(["orderId"]));
    expect(row?.variables).toEqual([{ name: "orderId" }, { name: "cliOnly" }]);
    const [v] = await versionsOf(r.id);
    expect(v?.variableSchema).toEqual(schemaOf(["orderId"]));
  });

  it("different HTML: stores null on the template and the version row", async () => {
    const r = await upsertTemplateFromCli(ctx("cli"), {
      body: body(CLIENT_HTML),
    });
    const row = await rowOf(r.id);
    expect(row?.visualEditable).toBe(false);
    expect(row?.variableSchema).toBeNull();
    const [v] = await versionsOf(r.id);
    expect(v?.variableSchema).toBeNull();
  });

  it("re-pushes of an existing template (the UPDATE path): same HTML, then different, then same", async () => {
    const engineHtml = async (src: string) =>
      (
        await compile({
          entry: "templates/order.tsx",
          files: { "templates/order.tsx": src },
        })
      ).compiledHtml;
    // Each push changes the source, so each writes a version row.
    const v1 = source;
    const v2 = `${source}// v2\n`;
    const v3 = `${source}// v3\n`;
    const push = (src: string, compiledHtml: string) =>
      upsertTemplateFromCli(ctx("cli"), {
        body: { ...body(compiledHtml), source: src, sourceHash: sha(src) },
      });

    const first = await push(v1, await engineHtml(v1));
    expect(first.created).toBe(true);
    expect((await rowOf(first.id))?.variableSchema).toEqual(
      schemaOf(["orderId"])
    );

    const second = await push(v2, CLIENT_HTML);
    expect(second.created).toBe(false);
    const mismatched = await rowOf(first.id);
    expect(mismatched?.variableSchema).toBeNull();
    // The bundle hash survives a mismatch, so the null schema is what keeps
    // 099b from checking sends against HTML SES doesn't hold.
    expect(mismatched?.bundleHash).not.toBeNull();

    const third = await push(v3, await engineHtml(v3));
    expect(third.created).toBe(false);
    expect((await rowOf(first.id))?.variableSchema).toEqual(
      schemaOf(["orderId"])
    );

    const versions = await versionsOf(first.id);
    expect(versions.map((v) => [v.version, v.variableSchema])).toEqual([
      [3, schemaOf(["orderId"])],
      [2, null],
      [1, schemaOf(["orderId"])],
    ]);
  });
});

describe("a source-less patch", () => {
  it("of compiledHtml alone clears the schema", async () => {
    const t = await create(uses("a"));
    const r = await patchTemplate(ctx("api"), {
      id: t.id,
      fields: { compiledHtml: "<p>by hand</p>" },
    });
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(r.template.variableSchema).toBeNull();
  });

  it("echoing the stored compiled output keeps it", async () => {
    const t = await create(uses("a"));
    const r = await patchTemplate(ctx("api"), {
      id: t.id,
      fields: {
        name: "Renamed",
        compiledHtml: t.compiledHtml,
        compiledText: t.compiledText,
        variables: t.variables as Record<string, unknown>[],
      },
    });
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(r.template.variableSchema).toEqual(schemaOf(["a"]));
  });

  it("of metadata only keeps it", async () => {
    const t = await create(uses("a"));
    const r = await patchTemplate(ctx("api"), {
      id: t.id,
      fields: { name: "Renamed" },
    });
    if (r.kind !== "ok") throw new Error(r.kind);
    expect(r.template.variableSchema).toEqual(schemaOf(["a"]));
  });
});

describe("org scoping", () => {
  it("another org can't read, copy or clear a template's schema", async () => {
    const t = await create(uses("a"));
    const other = ctxFor(ids, "api", {
      organizationId: ids.otherOrg,
      compile: withSchema,
    });
    expect(
      await snapshotTemplateVersion(other, { id: t.id, changeNote: null })
    ).toEqual({ kind: "not_found" });
    expect(
      await duplicateTemplate(other, {
        id: t.id,
        copy: (o) => ({ name: o.name, content: o.content, source: o.source }),
      })
    ).toBeNull();
    expect(
      await patchTemplate(other, {
        id: t.id,
        fields: { compiledHtml: "<p>by hand</p>" },
      })
    ).toEqual({ kind: "not_found" });
    expect((await rowOf(t.id))?.variableSchema).toEqual(schemaOf(["a"]));
    expect(await versionsOf(t.id)).toEqual([]);
    const [leaked] = await db
      .select({ id: template.id })
      .from(template)
      .where(eq(template.organizationId, ids.otherOrg));
    expect(leaked).toBeUndefined();
  });
});
