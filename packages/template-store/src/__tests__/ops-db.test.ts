/**
 * Plan 089a: the ops path against the real DB (the worktree's wt-* branch):
 * apply against a bundleHash, commit or stage into a draft, keep, undo,
 * discard, and the op log reads.
 */
import {
  and,
  db,
  eq,
  template,
  templateDraft,
  templateLibraryFile,
  templateOp,
  templateVersion,
} from "@wraps/db";
import {
  bundleHash,
  type ElementNode,
  internalOpSchema,
  type ModuleSet,
  type Op,
  opSchema,
  parse,
  sourceHash,
} from "@wraps/template-engine";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  applyTemplateOps,
  createTemplate,
  discardDraft,
  keepDraft,
  listOpenDrafts,
  listTemplateOps,
  loadTemplateModuleSet,
  MAX_OPEN_DRAFTS,
  putLibraryFile,
  saveTemplateSource,
  templateOpsHead,
  undoDraftChange,
} from "../index";
import {
  addLibraryFile,
  cleanup,
  ctxFor,
  FOOTER,
  FOOTER_PATH,
  fixtureIds,
  recordingLogger,
  resetOrg,
  SYNTAX_ERROR,
  seed,
  WITH_FOOTER,
} from "./fixtures";

const ids = fixtureIds("tops");
const ctx = () => ctxFor(ids, "api");
const otherCtx = () => ({ ...ctx(), organizationId: ids.otherOrg });

const TWO_LINES = `import { Html, Text } from "@react-email/components";
export default function T() {
  return (
    <Html>
      <Text>First line</Text>
      <Text>Second line</Text>
    </Html>
  );
}
`;

async function create(
  source: string | null,
  channel: "email" | "sms" = "email"
) {
  return createTemplate(ctx(), {
    name: "T",
    slug: `t-${crypto.randomUUID().slice(0, 8)}`,
    content: {},
    source,
    channel,
  });
}

/** The module set and hash the template (or its open draft) is at now. */
async function state(id: string, turnId?: string) {
  let loaded = await loadTemplateModuleSet(ctx(), id, { turnId });
  if (loaded.kind === "not_found" && turnId !== undefined) {
    // No open draft for this turn yet: the first stage applies to the template.
    loaded = await loadTemplateModuleSet(ctx(), id);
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

async function setText(
  id: string,
  from: string,
  to: string,
  extra: { turnId?: string; commit?: boolean } = {}
) {
  const at = await state(id, extra.turnId);
  return applyTemplateOps(ctx(), {
    id,
    ops: [{ op: "setText", id: textId(at.moduleSet, from), text: to }],
    bundleHash: at.bundleHash,
    turnId: extra.turnId,
    commit: extra.commit ?? false,
    source: "api",
    client: "test-client",
  });
}

/** Stage a setText as `c` (another org's context, say) on its own template. */
async function stageAs(
  c: ReturnType<typeof ctx>,
  id: string,
  from: string,
  to: string,
  turnId: string
) {
  const at = await loadTemplateModuleSet(c, id);
  if (at.kind !== "ok") {
    throw new Error(`load: ${at.kind}`);
  }
  return applyTemplateOps(c, {
    id,
    ops: [{ op: "setText", id: textId(at.moduleSet, from), text: to }],
    bundleHash: at.bundleHash,
    turnId,
    commit: false,
    source: "api",
  });
}

async function rowOf(id: string) {
  const [row] = await db
    .select()
    .from(template)
    .where(and(eq(template.id, id), eq(template.organizationId, ids.org)));
  if (!row) {
    throw new Error(`no template ${id}`);
  }
  return row;
}

async function draftOf(templateId: string, turnId: string) {
  const [row] = await db
    .select()
    .from(templateDraft)
    .where(
      and(
        eq(templateDraft.templateId, templateId),
        eq(templateDraft.turnId, turnId)
      )
    );
  return row;
}

async function opsOf(templateId: string) {
  return db
    .select()
    .from(templateOp)
    .where(eq(templateOp.templateId, templateId))
    .orderBy(templateOp.seq);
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

describe("applyTemplateOps: commit", () => {
  it("writes the entry, a version row and a committed op row", async () => {
    const t = await create(TWO_LINES);
    const r = await setText(t.id, "First line", "First edited", {
      commit: true,
    });
    expect(r).toMatchObject({
      kind: "ok",
      seq: 1,
      turnId: null,
      committed: true,
      stale: false,
    });
    const row = await rowOf(t.id);
    expect(row.source).toContain("First edited");
    expect(row.lastEditedFrom).toBe("api");
    if (r.kind === "ok") {
      expect(r.bundleHash).toBe((await state(t.id)).bundleHash);
      expect(r.diffs.map((d) => d.path)).toEqual([`templates/${t.slug}.tsx`]);
    }
    const ops = await opsOf(t.id);
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      seq: 1,
      status: "committed",
      draftId: null,
      source: "api",
      client: "test-client",
      userId: ids.user,
    });
    const versions = await db
      .select()
      .from(templateVersion)
      .where(eq(templateVersion.templateId, t.id));
    expect(versions.map((v) => v.source)).toEqual([row.source]);
  });

  it("refuses a stale bundleHash with the current one, and writes nothing", async () => {
    const t = await create(TWO_LINES);
    const at = await state(t.id);
    await setText(t.id, "First line", "Moved on", { commit: true });
    const r = await applyTemplateOps(ctx(), {
      id: t.id,
      ops: [
        { op: "setText", id: textId(at.moduleSet, "Second line"), text: "x" },
      ],
      bundleHash: at.bundleHash,
      commit: true,
      source: "api",
    });
    expect(r).toEqual({
      kind: "conflict",
      reason: "bundleHash",
      opIndex: null,
      currentBundleHash: (await state(t.id)).bundleHash,
    });
    expect((await rowOf(t.id)).source).not.toContain("x</Text>");
    expect(await opsOf(t.id)).toHaveLength(1);
  });

  it("lets exactly one of two concurrent commits on the same hash win", async () => {
    const t = await create(TWO_LINES);
    const at = await state(t.id);
    const id = textId(at.moduleSet, "First line");
    const send = (text: string) =>
      applyTemplateOps(ctx(), {
        id: t.id,
        ops: [{ op: "setText", id, text }],
        bundleHash: at.bundleHash,
        commit: true,
        source: "api",
      });
    const results = await Promise.all([send("From A"), send("From B")]);
    const kinds = results.map((r) => r.kind).sort();
    expect(kinds).toEqual(["conflict", "ok"]);
    const lost = results.find((r) => r.kind === "conflict");
    expect(lost).toMatchObject({ reason: "bundleHash" });
    const ops = await opsOf(t.id);
    expect(ops.map((o) => o.seq)).toEqual([1]);
    const winner = results.find((r) => r.kind === "ok");
    expect(winner).toBeDefined();
    const source = (await rowOf(t.id)).source as string;
    expect(source.includes("From A") !== source.includes("From B")).toBe(true);
  });

  it("refuses commit: true for a turnId that names an open draft", async () => {
    const t = await create(TWO_LINES);
    await setText(t.id, "First line", "Staged", { turnId: "turn-a" });
    const r = await setText(t.id, "Second line", "Direct", {
      turnId: "turn-a",
      commit: true,
    });
    expect(r).toEqual({ kind: "draft_open", turnId: "turn-a" });
  });

  it("commits a template whose bundle_hash column is null", async () => {
    const t = await create(TWO_LINES);
    await db
      .update(template)
      .set({ bundleHash: null })
      .where(eq(template.id, t.id));
    const r = await setText(t.id, "First line", "Edited", { commit: true });
    expect(r.kind).toBe("ok");
  });
});

describe("applyTemplateOps: stage, keep, undo, discard", () => {
  it("stages into a new draft without touching the template", async () => {
    const t = await create(TWO_LINES);
    const before = await rowOf(t.id);
    const r = await setText(t.id, "First line", "Staged");
    expect(r).toMatchObject({ kind: "ok", committed: false, stale: false });
    if (r.kind !== "ok") {
      return;
    }
    // No turnId sent: the server makes one.
    expect(r.turnId).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    const after = await rowOf(t.id);
    expect(after.source).toBe(before.source);
    const draft = await draftOf(t.id, r.turnId as string);
    expect(draft).toMatchObject({
      status: "open",
      baseEntry: before.source,
      baseBundleHash: (await state(t.id)).bundleHash,
      source: "api",
      client: "test-client",
      createdBy: ids.user,
    });
    expect(draft?.entry).toContain("Staged");
    expect(draft?.bundleHash).toBe(r.bundleHash);
    expect((await opsOf(t.id))[0]).toMatchObject({
      status: "staged",
      draftId: draft?.id,
    });
  });

  it("orders two concurrent stages on one turnId, and the loser sees the first's draft", async () => {
    const t = await create(TWO_LINES);
    const at = await state(t.id);
    const send = (from: string, text: string) =>
      applyTemplateOps(ctx(), {
        id: t.id,
        ops: [{ op: "setText", id: textId(at.moduleSet, from), text }],
        bundleHash: at.bundleHash,
        turnId: "turn-c",
        commit: false,
        source: "api",
      });
    const results = await Promise.all([
      send("First line", "A"),
      send("Second line", "B"),
    ]);
    // Both sent the template's hash; whichever ran second found the draft
    // the first opened, at a different hash.
    expect(results.map((r) => r.kind).sort()).toEqual(["conflict", "ok"]);
    const lost = results.find((r) => r.kind === "conflict");
    const draft = await draftOf(t.id, "turn-c");
    expect(lost).toMatchObject({
      reason: "bundleHash",
      currentBundleHash: draft?.bundleHash,
    });
    // Retried at the draft's hash, it lands with the next seq.
    const lostIndex = results.indexOf(lost as (typeof results)[number]);
    const [from, text] =
      lostIndex === 0 ? ["First line", "A"] : ["Second line", "B"];
    const retry = await setText(t.id, from, text, { turnId: "turn-c" });
    const third = await setText(t.id, text, `${text}2`, { turnId: "turn-c" });
    expect(retry).toMatchObject({ kind: "ok", seq: 2 });
    expect(third).toMatchObject({ kind: "ok", seq: 3 });
    expect((await opsOf(t.id)).map((o) => o.seq)).toEqual([1, 2, 3]);
  });

  it("stage then keep writes the draft entry and marks everything kept", async () => {
    const t = await create(TWO_LINES);
    await setText(t.id, "First line", "Kept one", { turnId: "turn-k" });
    await setText(t.id, "Second line", "Kept two", { turnId: "turn-k" });
    const draft = await draftOf(t.id, "turn-k");
    const r = await keepDraft(ctx(), { id: t.id, turnId: "turn-k" });
    expect(r).toMatchObject({
      kind: "ok",
      turnId: "turn-k",
      keptSeqs: [1, 2],
      opCount: 2,
    });
    expect((await rowOf(t.id)).source).toBe(draft?.entry);
    expect((await draftOf(t.id, "turn-k"))?.status).toBe("kept");
    expect((await opsOf(t.id)).map((o) => o.status)).toEqual(["kept", "kept"]);
    if (r.kind === "ok") {
      expect(r.bundleHash).toBe((await state(t.id)).bundleHash);
    }
    // The turnId is free again: the next stage opens a fresh draft.
    const again = await setText(t.id, "Kept one", "Next", {
      turnId: "turn-k",
    });
    expect(again).toMatchObject({ kind: "ok", seq: 3, stale: false });
    const drafts = await db
      .select()
      .from(templateDraft)
      .where(eq(templateDraft.templateId, t.id));
    expect(drafts.map((d) => d.status).sort()).toEqual(["kept", "open"]);
  });

  it("stages and keeps a template whose bundle_hash column is null", async () => {
    const t = await create(TWO_LINES);
    await db
      .update(template)
      .set({ bundleHash: null })
      .where(eq(template.id, t.id));
    expect(
      (await setText(t.id, "First line", "Null hash", { turnId: "turn-n" }))
        .kind
    ).toBe("ok");
    expect((await keepDraft(ctx(), { id: t.id, turnId: "turn-n" })).kind).toBe(
      "ok"
    );
    expect((await rowOf(t.id)).source).toContain("Null hash");
  });

  it("refuses to keep a stale draft, and reports stale on the next stage", async () => {
    const t = await create(TWO_LINES);
    await setText(t.id, "First line", "Staged", { turnId: "turn-s" });
    await setText(t.id, "Second line", "Someone else", { commit: true });
    const staged = await setText(t.id, "Staged", "Staged again", {
      turnId: "turn-s",
    });
    expect(staged).toMatchObject({ kind: "ok", stale: true });
    const before = (await rowOf(t.id)).source;
    const r = await keepDraft(ctx(), { id: t.id, turnId: "turn-s" });
    expect(r).toEqual({
      kind: "conflict",
      reason: "bundleHash",
      opIndex: null,
      currentBundleHash: (await state(t.id)).bundleHash,
    });
    expect((await rowOf(t.id)).source).toBe(before);
    expect((await draftOf(t.id, "turn-s"))?.status).toBe("open");
  });

  it("refuses keep's reserved through", async () => {
    const t = await create(TWO_LINES);
    await setText(t.id, "First line", "Staged", { turnId: "turn-t" });
    const r = await keepDraft(ctx(), {
      id: t.id,
      turnId: "turn-t",
      through: 1,
    });
    expect(r.kind).toBe("invalid");
    expect((await draftOf(t.id, "turn-t"))?.status).toBe("open");
  });

  it("refuses to keep a draft whose changes are all undone, writing nothing", async () => {
    const t = await create(TWO_LINES);
    await setText(t.id, "First line", "Undone", { turnId: "turn-e" });
    await undoDraftChange(ctx(), { id: t.id, turnId: "turn-e", seq: 1 });
    const before = await rowOf(t.id);
    const r = await keepDraft(ctx(), { id: t.id, turnId: "turn-e" });
    expect(r).toEqual({
      kind: "invalid",
      message: "draft has no staged changes; discard it instead",
      opIndex: null,
    });
    const after = await rowOf(t.id);
    expect(after.updatedAt).toEqual(before.updatedAt);
    expect(after.source).toBe(before.source);
    expect((await draftOf(t.id, "turn-e"))?.status).toBe("open");
    expect((await opsOf(t.id)).map((o) => o.status)).toEqual(["undone"]);
  });

  it("undoes the newest change, then the one before, back to the base bytes", async () => {
    const t = await create(TWO_LINES);
    await setText(t.id, "First line", "One", { turnId: "turn-u" });
    const afterFirst = (await draftOf(t.id, "turn-u"))?.entry;
    await setText(t.id, "Second line", "Two", { turnId: "turn-u" });

    const second = await undoDraftChange(ctx(), {
      id: t.id,
      turnId: "turn-u",
      seq: 2,
    });
    expect(second).toMatchObject({ kind: "ok", seq: 2, lastSeq: 1 });
    const d1 = await draftOf(t.id, "turn-u");
    expect(d1?.entry).toBe(afterFirst);
    expect(second.kind === "ok" && second.bundleHash).toBe(d1?.bundleHash);

    const first = await undoDraftChange(ctx(), {
      id: t.id,
      turnId: "turn-u",
      seq: 1,
    });
    expect(first).toMatchObject({ kind: "ok", seq: 1, lastSeq: null });
    const d0 = await draftOf(t.id, "turn-u");
    expect(d0?.entry).toBe(TWO_LINES);
    expect(d0?.bundleHash).toBe(d0?.baseBundleHash);
    expect((await opsOf(t.id)).map((o) => o.status)).toEqual([
      "undone",
      "undone",
    ]);
  });

  it("refuses to undo a change that is not the newest", async () => {
    const t = await create(TWO_LINES);
    await setText(t.id, "First line", "One", { turnId: "turn-o" });
    await setText(t.id, "Second line", "Two", { turnId: "turn-o" });
    const entry = (await draftOf(t.id, "turn-o"))?.entry;
    const r = await undoDraftChange(ctx(), {
      id: t.id,
      turnId: "turn-o",
      seq: 1,
    });
    expect(r).toEqual({ kind: "not_last", lastSeq: 2 });
    expect((await draftOf(t.id, "turn-o"))?.entry).toBe(entry);
    expect(
      await undoDraftChange(ctx(), { id: t.id, turnId: "turn-o", seq: 99 })
    ).toEqual({ kind: "not_found" });
  });

  it("discards a draft and its staged changes, leaving the template", async () => {
    const t = await create(TWO_LINES);
    await setText(t.id, "First line", "Gone", { turnId: "turn-d" });
    const r = await discardDraft(ctx(), { id: t.id, turnId: "turn-d" });
    expect(r).toEqual({ kind: "ok", turnId: "turn-d" });
    expect((await draftOf(t.id, "turn-d"))?.status).toBe("discarded");
    expect((await opsOf(t.id)).map((o) => o.status)).toEqual(["discarded"]);
    expect((await rowOf(t.id)).source).toBe(TWO_LINES);
    expect(await discardDraft(ctx(), { id: t.id, turnId: "turn-d" })).toEqual({
      kind: "not_found",
    });
  });

  it("caps open drafts per template", async () => {
    const t = await create(TWO_LINES);
    await db.insert(templateDraft).values(
      Array.from({ length: MAX_OPEN_DRAFTS }, (_, i) => ({
        organizationId: ids.org,
        templateId: t.id,
        turnId: `full-${i}`,
        source: "api",
        baseBundleHash: "x",
        baseEntry: TWO_LINES,
        entry: TWO_LINES,
        bundleHash: "x",
        status: "open" as const,
      }))
    );
    const r = await setText(t.id, "First line", "One more");
    expect(r.kind).toBe("draft_limit");
    expect(await opsOf(t.id)).toHaveLength(0);
  });
});

describe("refusals", () => {
  it("refuses a replaceSource of a library file and writes nothing", async () => {
    await addLibraryFile(ids.org, FOOTER_PATH, FOOTER);
    const t = await create(WITH_FOOTER);
    const at = await state(t.id);
    const r = await applyTemplateOps(ctx(), {
      id: t.id,
      ops: [
        {
          op: "replaceSource",
          path: FOOTER_PATH,
          text: FOOTER.replace("Acme", "Evil"),
        },
      ],
      bundleHash: at.bundleHash,
      commit: true,
      source: "api",
    });
    expect(r).toEqual({
      kind: "library_edit_unsupported",
      paths: [FOOTER_PATH],
    });
    expect(await opsOf(t.id)).toHaveLength(0);
    const [lib] = await db
      .select()
      .from(templateLibraryFile)
      .where(eq(templateLibraryFile.organizationId, ids.org));
    expect(lib?.source).toBe(FOOTER);
  });

  it("answers an unparseable entry as invalid, an SMS template as unsupported", async () => {
    const broken = await create(SYNTAX_ERROR);
    const r = await applyTemplateOps(ctx(), {
      id: broken.id,
      ops: [{ op: "replaceSource", path: "x", text: "y" }],
      bundleHash: "whatever",
      commit: false,
      source: "api",
    });
    expect(r).toMatchObject({ kind: "invalid", opIndex: null });
    expect((await loadTemplateModuleSet(ctx(), broken.id)).kind).toBe(
      "unparseable"
    );

    const sms = await create("Hi {{name}}", "sms");
    expect(
      await applyTemplateOps(ctx(), {
        id: sms.id,
        ops: [{ op: "replaceSource", path: "x", text: "y" }],
        bundleHash: "whatever",
        commit: true,
        source: "api",
      })
    ).toEqual({ kind: "unsupported" });
    expect(await listTemplateOps(ctx(), { id: sms.id })).toEqual({
      kind: "unsupported",
    });
  });

  it("a node id that isn't in the tree is an id conflict with its index", async () => {
    const t = await create(TWO_LINES);
    const at = await state(t.id);
    const r = await applyTemplateOps(ctx(), {
      id: t.id,
      ops: [{ op: "setText", id: "9.9#000000", text: "x" }],
      bundleHash: at.bundleHash,
      commit: true,
      source: "api",
    });
    // The engine reports a missing node id as stale (StaleOpError "id"),
    // never as OpError: a client re-reads the tree.
    expect(r).toEqual({
      kind: "conflict",
      reason: "id",
      opIndex: 0,
      currentBundleHash: at.bundleHash,
    });
    expect(await opsOf(t.id)).toHaveLength(0);
  });
});

describe("reads", () => {
  it("lists the op log without inverse, with replaceSource as its size", async () => {
    const t = await create(TWO_LINES);
    await setText(t.id, "First line", "One", { commit: true });
    const at = await state(t.id);
    const text = (at.moduleSet.files[at.entryPath] as string).replace(
      "Second line",
      "Rewritten"
    );
    await applyTemplateOps(ctx(), {
      id: t.id,
      ops: [{ op: "replaceSource", path: at.entryPath, text }],
      bundleHash: at.bundleHash,
      turnId: "turn-r",
      commit: false,
      source: "dashboard",
    });
    const r = await listTemplateOps(ctx(), { id: t.id });
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") {
      return;
    }
    expect(r.lastSeq).toBe(2);
    expect(r.currentBundleHash).toBe(at.bundleHash);
    expect(r.ops.map((o) => [o.seq, o.status, o.source])).toEqual([
      [1, "committed", "api"],
      [2, "staged", "dashboard"],
    ]);
    expect(r.ops[1]?.ops).toEqual([
      { op: "replaceSource", path: at.entryPath, chars: text.length },
    ]);
    expect(JSON.stringify(r)).not.toContain("inverse");
    expect(r.drafts).toEqual([
      expect.objectContaining({ turnId: "turn-r", status: "open" }),
    ]);

    const page = await listTemplateOps(ctx(), { id: t.id, after: 1, limit: 1 });
    expect(page.kind === "ok" && page.ops.map((o) => o.seq)).toEqual([2]);
  });

  it("lists open drafts with their changes, staleness and diff", async () => {
    const t = await create(TWO_LINES);
    await setText(t.id, "First line", "Draft text", { turnId: "turn-l" });
    const r = await listOpenDrafts(ctx(), { id: t.id });
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") {
      return;
    }
    expect(r.drafts).toHaveLength(1);
    const [d] = r.drafts;
    expect(d).toMatchObject({ turnId: "turn-l", stale: false });
    expect(d?.changes.map((c) => [c.seq, c.status])).toEqual([[1, "staged"]]);
    expect(d?.diffs?.[0]?.patch).toContain("+      <Text>Draft text</Text>");
    expect(JSON.stringify(r)).not.toContain("inverse");
  });

  it("survives an unparseable library file: no 500, null hash, stale drafts", async () => {
    await addLibraryFile(ids.org, FOOTER_PATH, FOOTER);
    const t = await create(WITH_FOOTER);
    const at = await state(t.id);
    const r = await applyTemplateOps(ctx(), {
      id: t.id,
      ops: [
        {
          op: "replaceSource",
          path: at.entryPath,
          text: WITH_FOOTER.replace("Hi", "Hello"),
        },
      ],
      bundleHash: at.bundleHash,
      turnId: "turn-b",
      commit: false,
      source: "api",
    });
    expect(r.kind).toBe("ok");
    await db
      .update(templateLibraryFile)
      .set({ source: SYNTAX_ERROR, sourceHash: sourceHash(SYNTAX_ERROR) })
      .where(eq(templateLibraryFile.organizationId, ids.org));

    const ops = await listTemplateOps(ctx(), { id: t.id });
    expect(ops).toMatchObject({ kind: "ok", currentBundleHash: null });
    const drafts = await listOpenDrafts(ctx(), { id: t.id });
    expect(drafts.kind).toBe("ok");
    expect(drafts.kind === "ok" && drafts.drafts[0]?.stale).toBe(true);
    expect(
      (await loadTemplateModuleSet(ctx(), t.id, { turnId: "turn-b" })).kind
    ).toBe("unparseable");
    expect((await keepDraft(ctx(), { id: t.id, turnId: "turn-b" })).kind).toBe(
      "unparseable"
    );
  });

  it("computes the current bundleHash rather than reading the column", async () => {
    const t = await create(TWO_LINES);
    await db
      .update(template)
      .set({ bundleHash: null })
      .where(eq(template.id, t.id));
    const at = await state(t.id);
    expect(at.bundleHash).toBe(bundleHash(at.moduleSet));
  });
});

describe("templateOpsHead", () => {
  async function head(id: string) {
    const r = await templateOpsHead(ctx(), id);
    if (r.kind !== "ok") {
      throw new Error(`head: ${r.kind}`);
    }
    return r;
  }
  const pause = () => new Promise((r) => setTimeout(r, 15));

  it("reports the same lastSeq, currentBundleHash and open drafts as the op log", async () => {
    const t = await create(TWO_LINES);
    await setText(t.id, "First line", "One", { commit: true });
    await setText(t.id, "Second line", "Two", { turnId: "turn-a" });
    await setText(t.id, "Second line", "Three", { turnId: "turn-b" });
    await discardDraft(ctx(), { id: t.id, turnId: "turn-b" });
    const log = await listTemplateOps(ctx(), { id: t.id });
    const h = await head(t.id);
    if (log.kind !== "ok") {
      throw new Error("log");
    }
    expect(h.lastSeq).toBe(log.lastSeq);
    expect(h.currentBundleHash).toBe(log.currentBundleHash);
    expect(h.drafts).toEqual(
      log.drafts
        .filter((d) => d.status === "open")
        .map(({ turnId, status, updatedAt }) => ({ turnId, status, updatedAt }))
    );
    expect(h.drafts.map((d) => d.turnId)).toEqual(["turn-a"]);
    expect(h.updatedAt).toEqual((await rowOf(t.id)).updatedAt);
  });

  it("moves draftsUpdatedAt on keep, undo and discard, without moving lastSeq", async () => {
    const t = await create(TWO_LINES);
    expect((await head(t.id)).draftsUpdatedAt).toBeNull();
    await setText(t.id, "First line", "One", { turnId: "turn-1" });
    await setText(t.id, "Second line", "Two", { turnId: "turn-2" });
    await setText(t.id, "Second line", "Three", { turnId: "turn-3" });
    let prev = await head(t.id);

    await pause();
    await undoDraftChange(ctx(), { id: t.id, turnId: "turn-1", seq: 1 });
    let now = await head(t.id);
    expect(now.lastSeq).toBe(prev.lastSeq);
    expect(now.draftsUpdatedAt?.getTime()).toBeGreaterThan(
      prev.draftsUpdatedAt?.getTime() ?? 0
    );
    prev = now;

    await pause();
    await discardDraft(ctx(), { id: t.id, turnId: "turn-3" });
    now = await head(t.id);
    expect(now.lastSeq).toBe(prev.lastSeq);
    expect(now.draftsUpdatedAt?.getTime()).toBeGreaterThan(
      prev.draftsUpdatedAt?.getTime() ?? 0
    );
    expect(now.drafts.map((d) => d.turnId)).toEqual(
      expect.not.arrayContaining(["turn-3"])
    );
    prev = now;

    await pause();
    await keepDraft(ctx(), { id: t.id, turnId: "turn-2" });
    now = await head(t.id);
    expect(now.lastSeq).toBe(prev.lastSeq);
    expect(now.draftsUpdatedAt?.getTime()).toBeGreaterThan(
      prev.draftsUpdatedAt?.getTime() ?? 0
    );
    // Kept and discarded drafts leave `drafts`, but draftsUpdatedAt still covers them.
    expect(now.drafts.map((d) => d.turnId)).toEqual(["turn-1"]);
  });

  it("changes currentBundleHash on a code-tab save, and moves updatedAt when the hash stays null", async () => {
    const t = await create(TWO_LINES);
    const before = await head(t.id);
    await pause();
    await saveTemplateSource(ctx(), {
      id: t.id,
      source: TWO_LINES.replace("Second line", "Saved in the code tab"),
    });
    const saved = await head(t.id);
    expect(saved.lastSeq).toBe(before.lastSeq);
    expect(saved.currentBundleHash).not.toBe(before.currentBundleHash);
    expect(saved.updatedAt.getTime()).toBeGreaterThan(
      before.updatedAt.getTime()
    );

    await pause();
    await saveTemplateSource(ctx(), { id: t.id, source: SYNTAX_ERROR });
    const broken = await head(t.id);
    await pause();
    await saveTemplateSource(ctx(), {
      id: t.id,
      source: `${SYNTAX_ERROR}\n// again`,
    });
    const brokenAgain = await head(t.id);
    expect(broken.currentBundleHash).toBeNull();
    expect(brokenAgain.currentBundleHash).toBeNull();
    expect(brokenAgain.updatedAt.getTime()).toBeGreaterThan(
      broken.updatedAt.getTime()
    );
  });

  it("answers unsupported for an SMS template and not_found for another org's", async () => {
    const sms = await create("Hi {{name}}", "sms");
    expect(await templateOpsHead(ctx(), sms.id)).toEqual({
      kind: "unsupported",
    });
    const t = await create(TWO_LINES);
    await setText(t.id, "First line", "Mine", { turnId: "turn-x" });
    expect(await templateOpsHead(otherCtx(), t.id)).toEqual({
      kind: "not_found",
    });
    expect(await templateOpsHead(ctx(), "no-such-template")).toEqual({
      kind: "not_found",
    });
  });

  it("lists open drafts past kept ones: the cap on rows doesn't hide an open draft", async () => {
    const t = await create(TWO_LINES);
    const old = new Date(Date.now() - 3_600_000);
    await db.insert(templateDraft).values(
      Array.from({ length: 100 }, (_, i) => ({
        organizationId: ids.org,
        templateId: t.id,
        turnId: `kept-${i}`,
        source: "api",
        baseBundleHash: "x",
        baseEntry: TWO_LINES,
        entry: TWO_LINES,
        bundleHash: "x",
        status: "kept" as const,
        updatedAt: new Date(old.getTime() + i * 1000),
      }))
    );
    await setText(t.id, "First line", "Open", { turnId: "turn-open" });
    await db
      .update(templateDraft)
      .set({ updatedAt: new Date(old.getTime() - 86_400_000) })
      .where(eq(templateDraft.turnId, "turn-open"));
    const h = await head(t.id);
    expect(h.drafts.map((d) => d.turnId)).toEqual(["turn-open"]);
    expect(h.draftsUpdatedAt?.getTime()).toBe(old.getTime() + 99 * 1000);
  });
});

describe("org scope", () => {
  it("answers not_found for another org's template, draft and seq", async () => {
    const t = await create(TWO_LINES);
    await setText(t.id, "First line", "Mine", { turnId: "turn-x" });
    const at = await state(t.id, "turn-x");
    const other = otherCtx();

    expect(
      await applyTemplateOps(other, {
        id: t.id,
        ops: [{ op: "setText", id: textId(at.moduleSet, "Mine"), text: "x" }],
        bundleHash: at.bundleHash,
        turnId: "turn-x",
        commit: false,
        source: "api",
      })
    ).toEqual({ kind: "not_found" });
    expect(await keepDraft(other, { id: t.id, turnId: "turn-x" })).toEqual({
      kind: "not_found",
    });
    expect(
      await undoDraftChange(other, { id: t.id, turnId: "turn-x", seq: 1 })
    ).toEqual({ kind: "not_found" });
    expect(await discardDraft(other, { id: t.id, turnId: "turn-x" })).toEqual({
      kind: "not_found",
    });
    expect(await listTemplateOps(other, { id: t.id })).toEqual({
      kind: "not_found",
    });
    expect(await listOpenDrafts(other, { id: t.id })).toEqual({
      kind: "not_found",
    });
    expect(
      (await loadTemplateModuleSet(other, t.id, { turnId: "turn-x" })).kind
    ).toBe("not_found");

    // A template of the other org, with its own open draft under the same
    // turnId: this org's calls can't reach it either.
    const theirs = await createTemplate(other, {
      name: "Theirs",
      slug: "theirs",
      content: {},
      source: TWO_LINES,
    });
    expect(
      await stageAs(other, theirs.id, "First line", "Theirs", "turn-x")
    ).toMatchObject({ kind: "ok", turnId: "turn-x", seq: 1 });
    const theirDraft = await draftOf(theirs.id, "turn-x");
    expect(theirDraft?.organizationId).toBe(ids.otherOrg);
    expect(await keepDraft(ctx(), { id: theirs.id, turnId: "turn-x" })).toEqual(
      { kind: "not_found" }
    );
    expect(
      await undoDraftChange(ctx(), { id: theirs.id, turnId: "turn-x", seq: 1 })
    ).toEqual({ kind: "not_found" });
    expect(
      await discardDraft(ctx(), { id: theirs.id, turnId: "turn-x" })
    ).toEqual({ kind: "not_found" });
    const theirsAfter = await draftOf(theirs.id, "turn-x");
    expect(theirsAfter?.status).toBe("open");
    expect(theirsAfter?.entry).toBe(theirDraft?.entry);
    expect((await opsOf(theirs.id)).map((o) => o.status)).toEqual(["staged"]);
    // Nothing changed for this org.
    expect((await draftOf(t.id, "turn-x"))?.status).toBe("open");
    expect((await opsOf(t.id)).map((o) => o.status)).toEqual(["staged"]);
  });

  it("answers not_found for a turnId that belongs to another template of the org", async () => {
    const a = await create(TWO_LINES);
    const b = await create(TWO_LINES);
    await setText(a.id, "First line", "On A", { turnId: "turn-y" });
    const draftA = await draftOf(a.id, "turn-y");

    expect(await keepDraft(ctx(), { id: b.id, turnId: "turn-y" })).toEqual({
      kind: "not_found",
    });
    expect(
      await undoDraftChange(ctx(), { id: b.id, turnId: "turn-y", seq: 1 })
    ).toEqual({ kind: "not_found" });
    expect(await discardDraft(ctx(), { id: b.id, turnId: "turn-y" })).toEqual({
      kind: "not_found",
    });
    expect(
      (await loadTemplateModuleSet(ctx(), b.id, { turnId: "turn-y" })).kind
    ).toBe("not_found");
    // B is untouched, and A's draft is still open with its entry.
    expect((await rowOf(b.id)).source).toBe(TWO_LINES);
    const after = await draftOf(a.id, "turn-y");
    expect(after?.status).toBe("open");
    expect(after?.entry).toBe(draftA?.entry);
  });
});

// ── undo round trip ─────────────────────────────────────────────────────
// Undo applies the stored inverse and nothing re-checks that it restored the
// previous entry (store rule 7), so this is the check: every public op kind,
// staged and undone through the store, gives back the entry byte for byte,
// with and without a library write in between.

const ROUND_TRIP = `import { Button, Column, Html, Row, Section, Text } from "@react-email/components";
import { Footer } from "./_components/footer";
export default function Welcome() {
  return (
    <Html>
      <Section>
        <Text>First line</Text>
        <Text>Second line</Text>
      </Section>
      <Section>
        <Text>Third line</Text>
      </Section>
      <Row>
        <Column style={{ width: "50%" }}>
          <Text>Left</Text>
        </Column>
        <Column style={{ width: "50%" }}>
          <Text>Right</Text>
        </Column>
      </Row>
      <Button href="https://x.test">Go</Button>
      <Footer />
    </Html>
  );
}
`;
const FOOTER_V2 = FOOTER.replace("Sent by Acme", "Sent by Acme Inc");

function elementOf(ms: ModuleSet, tag: string, nth = 0): ElementNode {
  const hits = [...parse(ms).nodes.values()].filter(
    (n): n is ElementNode =>
      (n.kind === "element" || n.kind === "libraryComponent") && n.tag === tag
  );
  const hit = hits[nth];
  if (!hit) {
    throw new Error(`no <${tag}> #${nth}`);
  }
  return hit;
}

type RoundTripCase = {
  name: string;
  ops: (ms: ModuleSet, entryPath: string) => Op[];
};

const linkRuns = (marks: Array<{ type: "link"; href: string }>) => [
  { type: "text" as const, text: "First ", marks: [] },
  { type: "text" as const, text: "line", marks },
];

/** One or more cases per public op kind; the key set is checked against `opSchema`. */
const ROUND_TRIP_CASES: Record<Op["op"], RoundTripCase[]> = {
  setText: [
    {
      name: "setText",
      ops: (ms) => [
        { op: "setText", id: textId(ms, "First line"), text: "Edited" },
      ],
    },
    {
      name: "a no-op setText",
      ops: (ms) => [
        { op: "setText", id: textId(ms, "First line"), text: "First line" },
      ],
    },
  ],
  setProp: [
    {
      name: "setProp",
      ops: (ms) => [
        {
          op: "setProp",
          id: elementOf(ms, "Button").id,
          name: "href",
          value: "https://y.test",
        },
      ],
    },
  ],
  setStyle: [
    {
      name: "setStyle",
      ops: (ms) => [
        {
          op: "setStyle",
          id: elementOf(ms, "Button").id,
          key: "color",
          value: "red",
        },
      ],
    },
  ],
  insert: [
    {
      name: "an insert that adds an import",
      ops: (ms) => [
        {
          op: "insert",
          parentId: elementOf(ms, "Section").id,
          index: 1,
          node: { palette: "Divider" },
        },
      ],
    },
    {
      name: "an insert that adds no import",
      ops: (ms) => [
        {
          op: "insert",
          parentId: elementOf(ms, "Section").id,
          index: 1,
          node: { palette: "Text" },
        },
      ],
    },
  ],
  remove: [
    {
      name: "remove",
      ops: (ms) => [{ op: "remove", id: textId(ms, "Second line") }],
    },
  ],
  setColumns: [
    {
      name: "setColumns",
      ops: (ms) => [
        { op: "setColumns", id: elementOf(ms, "Row").id, widths: [30, 70] },
      ],
    },
  ],
  move: [
    {
      name: "a same-parent move",
      ops: (ms) => [
        {
          op: "move",
          id: elementOf(ms, "Text", 1).id,
          parentId: elementOf(ms, "Section").id,
          index: 0,
        },
      ],
    },
    {
      name: "a cross-parent move",
      ops: (ms) => [
        {
          op: "move",
          id: elementOf(ms, "Text", 0).id,
          parentId: elementOf(ms, "Section", 1).id,
          index: 1,
        },
      ],
    },
  ],
  setComponentProp: [
    {
      name: "setComponentProp on the library footer",
      ops: (ms) => [
        {
          op: "setComponentProp",
          id: elementOf(ms, "Footer").id,
          name: "tone",
          value: "dark",
        },
      ],
    },
  ],
  setInline: [
    {
      name: "a setInline that adds a Link import",
      ops: (ms) => [
        {
          op: "setInline",
          id: elementOf(ms, "Text", 0).id,
          runs: linkRuns([{ type: "link", href: "https://wraps.dev/x" }]),
        },
      ],
    },
    {
      name: "a setInline that adds no import",
      ops: (ms) => [
        {
          op: "setInline",
          id: elementOf(ms, "Text", 0).id,
          runs: [
            { type: "text", text: "First ", marks: [] },
            { type: "text", text: "line", marks: [{ type: "bold" }] },
          ],
        },
      ],
    },
  ],
  replaceSource: [
    {
      name: "replaceSource of the entry",
      ops: (_ms, entryPath) => [
        {
          op: "replaceSource",
          path: entryPath,
          text: ROUND_TRIP.replace("Third line", "Replaced"),
        },
      ],
    },
  ],
};

const MULTI_OP_CASE: RoundTripCase = {
  name: "one change of insert, setText on a sibling and move",
  ops: (ms) => [
    {
      op: "insert",
      parentId: elementOf(ms, "Section").id,
      index: 2,
      node: { palette: "Text" },
    },
    { op: "setText", id: textId(ms, "Second line"), text: "Sibling edited" },
    {
      op: "move",
      id: elementOf(ms, "Text", 0).id,
      parentId: elementOf(ms, "Section", 1).id,
      index: 0,
    },
  ],
};

/** `inverse[].op` of every change the round-trip cases stored. */
const storedInverseKinds = new Set<string>();

describe("undo round trip: a stored inverse restores the entry byte for byte", () => {
  it("has a case for every public op kind", () => {
    expect(Object.keys(ROUND_TRIP_CASES).sort()).toEqual(
      opSchema.options.map((o) => o.shape.op.value).sort()
    );
  });

  const cases = [...Object.values(ROUND_TRIP_CASES).flat(), MULTI_OP_CASE];

  describe.each([
    { run: "as is", libraryWrite: false },
    { run: "with a library write between stage and undo", libraryWrite: true },
  ])("$run", ({ libraryWrite }) => {
    it.each(cases)("$name", async (c) => {
      expect(
        await putLibraryFile(ctx(), { path: FOOTER_PATH, source: FOOTER })
      ).toMatchObject({ kind: "ok" });
      const t = await create(ROUND_TRIP);
      const turnId = `rt-${crypto.randomUUID().slice(0, 8)}`;
      const at = await state(t.id);
      const staged = await applyTemplateOps(ctx(), {
        id: t.id,
        ops: c.ops(at.moduleSet, at.entryPath),
        bundleHash: at.bundleHash,
        turnId,
        commit: false,
        source: "api",
      });
      if (staged.kind !== "ok") {
        throw new Error(`stage: ${JSON.stringify(staged)}`);
      }
      const [stored] = await opsOf(t.id);
      for (const inv of (stored?.inverse ?? []) as Array<{ op: string }>) {
        storedInverseKinds.add(inv.op);
      }
      if (libraryWrite) {
        expect(
          await putLibraryFile(ctx(), {
            path: FOOTER_PATH,
            source: FOOTER_V2,
            ifMatch: sourceHash(FOOTER),
          })
        ).toMatchObject({ kind: "ok", unchanged: false });
      }

      const undone = await undoDraftChange(ctx(), {
        id: t.id,
        turnId,
        seq: staged.seq,
      });

      expect(undone).toMatchObject({ kind: "ok", lastSeq: null });
      expect((await draftOf(t.id, turnId))?.entry).toBe(ROUND_TRIP);
      // The hash of the pre-change entry under the library current at the undo.
      expect(undone.kind === "ok" && undone.bundleHash).toBe(
        (await state(t.id)).bundleHash
      );
    });
  });

  it("the stored inverses cover every internal op kind", () => {
    expect([...storedInverseKinds].sort()).toEqual(
      internalOpSchema.options.map((o) => o.shape.op.value).sort()
    );
  });
});

describe("undo canary: an undo that leaves no staged change checks the base entry", () => {
  async function stageOne() {
    const t = await create(TWO_LINES);
    const r = await setText(t.id, "First line", "Edited", { turnId: "turn-c" });
    if (r.kind !== "ok") {
      throw new Error(r.kind);
    }
    return { id: t.id, seq: r.seq };
  }

  it("logs one warning with ids only when the entry differs from the base, and still answers ok", async () => {
    const { id, seq } = await stageOne();
    const [stored] = await opsOf(id);
    const inverse = (stored?.inverse ?? []) as Array<Record<string, unknown>>;
    expect(inverse.map((i) => i.op)).toEqual(["setText"]);
    // Still applies, but restores the wrong bytes.
    await db
      .update(templateOp)
      .set({
        inverse: inverse.map((i) => ({
          ...i,
          text: "Corrupted",
          raw: "Corrupted",
        })),
      })
      .where(
        and(
          eq(templateOp.organizationId, ids.org),
          eq(templateOp.templateId, id)
        )
      );
    const { log, warns } = recordingLogger();

    const r = await undoDraftChange(ctxFor(ids, "api", { log }), {
      id,
      turnId: "turn-c",
      seq,
    });

    expect(r).toMatchObject({ kind: "ok", seq, lastSeq: null });
    expect((await draftOf(id, "turn-c"))?.entry).toContain("Corrupted");
    expect(warns).toHaveLength(1);
    const data = warns[0]?.data ?? {};
    expect(Object.keys(data).sort()).toEqual(
      ["draftId", "organizationId", "seq", "templateId", "turnId"].sort()
    );
    const logged = JSON.stringify(warns[0]);
    expect(logged).not.toContain("Corrupted");
    expect(logged).not.toContain("First line");
  });

  it("logs nothing when the inverse restores the base", async () => {
    const { id, seq } = await stageOne();
    const { log, warns } = recordingLogger();

    const r = await undoDraftChange(ctxFor(ids, "api", { log }), {
      id,
      turnId: "turn-c",
      seq,
    });

    expect(r).toMatchObject({ kind: "ok", lastSeq: null });
    expect((await draftOf(id, "turn-c"))?.entry).toBe(TWO_LINES);
    expect(warns).toEqual([]);
  });
});
