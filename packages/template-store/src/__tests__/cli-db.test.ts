/**
 * upsertTemplateFromCli on a real database. The conflict-rule and channel
 * cases moved here from the mocked apps/api/src/__tests__/templates-sync.test.ts
 * (plan 088 step 5), which now covers only the route mapping.
 */
import { createHash } from "node:crypto";
import { and, db, desc, eq, template, templateVersion } from "@wraps/db";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  type CliPushBody,
  DEFAULT_COMPILE_CONCURRENCY,
  IF_MATCH_EMPTY,
  patchTemplate,
  prepareCliPushes,
  type StoreContext,
  upsertTemplateFromCli,
} from "../index";
import {
  CODE_ONLY,
  cleanup,
  ctxFor,
  fixtureIds,
  inProcessCompiler,
  recordingLogger,
  resetOrg,
  SIMPLE,
  SIMPLE_V2,
  seed,
} from "./fixtures";

const ids = fixtureIds("tstcli");
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

function body(overrides: Partial<CliPushBody> = {}): CliPushBody {
  const source = overrides.source ?? SIMPLE;
  return {
    slug: "welcome",
    source,
    compiledHtml: "<p>cli html</p>",
    compiledText: "cli text",
    subject: "Welcome",
    emailType: "transactional",
    variables: [{ name: "firstName", fallback: "there" }],
    sourceHash: sha(source),
    sesTemplateName: "wraps-welcome",
    cliProjectPath: "templates/welcome.tsx",
    ...overrides,
  };
}

const cli = () => ctxFor(ids, "cli");

async function rowBySlug(slug: string, org = ids.org) {
  const [row] = await db
    .select()
    .from(template)
    .where(and(eq(template.organizationId, org), eq(template.slug, slug)));
  return row;
}

async function setLastEditedFrom(
  slug: string,
  value: "dashboard" | "api" | "cli" | null
) {
  await db
    .update(template)
    .set({ lastEditedFrom: value })
    .where(and(eq(template.organizationId, ids.org), eq(template.slug, slug)));
}

beforeAll(() => seed(ids));
afterAll(() => cleanup(ids));
beforeEach(() => resetOrg(ids));

describe("upsertTemplateFromCli: conflict rule (old clients, no ifMatch)", () => {
  for (const editedFrom of ["dashboard", "api"] as const) {
    it(`refuses when lastEditedFrom=${editedFrom} and force is false or absent, reporting the real lastEditedFrom`, async () => {
      await upsertTemplateFromCli(cli(), { body: body() });
      await setLastEditedFrom("welcome", editedFrom);
      for (const force of [false, undefined]) {
        const r = await upsertTemplateFromCli(cli(), {
          body: body({ source: SIMPLE_V2, force }),
        });
        expect(r.conflict).toBe(true);
        expect(r.lastEditedFrom).toBe(editedFrom);
      }
      expect((await rowBySlug("welcome"))?.source).toBe(SIMPLE);
    });
  }

  it("force=true overwrites a dashboard edit", async () => {
    await upsertTemplateFromCli(cli(), { body: body() });
    await setLastEditedFrom("welcome", "dashboard");
    const r = await upsertTemplateFromCli(cli(), {
      body: body({ source: SIMPLE_V2, force: true }),
    });
    expect(r.conflict).toBeUndefined();
    expect((await rowBySlug("welcome"))?.source).toBe(SIMPLE_V2);
  });

  for (const editedFrom of ["cli", null] as const) {
    it(`succeeds when lastEditedFrom=${editedFrom}`, async () => {
      await upsertTemplateFromCli(cli(), { body: body() });
      await setLastEditedFrom("welcome", editedFrom);
      const r = await upsertTemplateFromCli(cli(), {
        body: body({ source: SIMPLE_V2 }),
      });
      expect(r.conflict).toBeUndefined();
      expect(r.created).toBe(false);
    });
  }

  it("ifMatch: conflicts on a moved hash, passes on the current one", async () => {
    await upsertTemplateFromCli(cli(), { body: body() });
    await setLastEditedFrom("welcome", "dashboard");
    const stale = await upsertTemplateFromCli(cli(), {
      body: body({ source: SIMPLE_V2 }),
      ifMatch: "old",
    });
    expect(stale.conflict).toBe(true);
    const ok = await upsertTemplateFromCli(cli(), {
      body: body({ source: SIMPLE_V2 }),
      ifMatch: sha(SIMPLE),
    });
    expect(ok.conflict).toBeUndefined();
  });

  it("ifMatch IF_MATCH_EMPTY: passes while the template has no source, conflicts once it has one", async () => {
    await upsertTemplateFromCli(cli(), { body: body() });
    await db
      .update(template)
      .set({ source: null, sourceHash: null, lastEditedFrom: "dashboard" })
      .where(
        and(eq(template.organizationId, ids.org), eq(template.slug, "welcome"))
      );
    const first = await upsertTemplateFromCli(cli(), {
      body: body({ source: SIMPLE_V2 }),
      ifMatch: IF_MATCH_EMPTY,
    });
    expect(first.conflict).toBeUndefined();
    expect((await rowBySlug("welcome"))?.source).toBe(SIMPLE_V2);
    const again = await upsertTemplateFromCli(cli(), {
      body: body({ source: SIMPLE }),
      ifMatch: IF_MATCH_EMPTY,
    });
    expect(again.conflict).toBe(true);
    expect((await rowBySlug("welcome"))?.source).toBe(SIMPLE_V2);
  });

  it("another org's template with the same slug is not touched: the push creates its own", async () => {
    await upsertTemplateFromCli(
      ctxFor(ids, "cli", { organizationId: ids.otherOrg }),
      { body: body() }
    );
    await setLastEditedFrom("welcome", "dashboard");
    const r = await upsertTemplateFromCli(cli(), { body: body() });
    expect(r.created).toBe(true);
    expect((await rowBySlug("welcome", ids.otherOrg))?.organizationId).toBe(
      ids.otherOrg
    );
  });
});

describe("upsertTemplateFromCli: what a push writes", () => {
  it("insert: PUBLISHED, publishedAt, server hash, pushedFromCli, the CLI's own output, a version row", async () => {
    const r = await upsertTemplateFromCli(cli(), { body: body() });
    expect(r.created).toBe(true);
    const row = await rowBySlug("welcome");
    expect(row?.status).toBe("PUBLISHED");
    expect(row?.publishedAt).toBeInstanceOf(Date);
    expect(row?.pushedFromCli).toBe(true);
    expect(row?.lastEditedFrom).toBe("cli");
    expect(row?.compiledHtml).toBe("<p>cli html</p>");
    expect(row?.compiledText).toBe("cli text");
    expect(row?.subject).toBe("Welcome");
    expect(row?.variables).toEqual([{ name: "firstName", fallback: "there" }]);
    expect(row?.sourceHash).toBe(sha(SIMPLE));
    expect(row?.channel).toBe("email");
    const versions = await db
      .select()
      .from(templateVersion)
      .where(eq(templateVersion.templateId, row?.id as string))
      .orderBy(desc(templateVersion.version));
    expect(versions).toHaveLength(1);
    expect(versions[0]?.sourceHash).toBe(sha(SIMPLE));
    expect(versions[0]?.lastEditedFrom).toBe("cli");
    expect(versions[0]?.compiledHtml).toBe("<p>cli html</p>");
  });

  it("update: pushedFromCli, publishedAt, a second version row only when the source changed", async () => {
    await upsertTemplateFromCli(cli(), { body: body() });
    await upsertTemplateFromCli(cli(), { body: body() });
    await upsertTemplateFromCli(cli(), { body: body({ source: SIMPLE_V2 }) });
    const row = await rowBySlug("welcome");
    expect(row?.pushedFromCli).toBe(true);
    expect(row?.publishedAt).toBeInstanceOf(Date);
    const versions = await db
      .select({ version: templateVersion.version })
      .from(templateVersion)
      .where(eq(templateVersion.templateId, row?.id as string));
    expect(versions).toHaveLength(2);
  });

  it("CLI HTML different from the engine's: stored as sent, not visual-editable, cli_html_mismatch", async () => {
    await upsertTemplateFromCli(cli(), { body: body() });
    const row = await rowBySlug("welcome");
    expect(row?.compiledHtml).toBe("<p>cli html</p>");
    expect(row?.visualEditable).toBe(false);
    expect(row?.engineIssues).toEqual([
      expect.objectContaining({ code: "cli_html_mismatch" }),
    ]);
    expect(row?.bundleHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.publishedBundleHash).toBe(row?.bundleHash);
  });

  it("CLI HTML equal to the engine's: visual-editable, no issues", async () => {
    const [prepared] = await prepareCliPushes(cli(), [body()]);
    const outcome = prepared?.outcome;
    const html =
      outcome?.ran && outcome.result ? outcome.result.compiledHtml : "";
    await upsertTemplateFromCli(cli(), { body: body({ compiledHtml: html }) });
    const row = await rowBySlug("welcome");
    expect(row?.visualEditable).toBe(true);
    expect(row?.engineIssues).toEqual([]);
  });

  it("code-only source: the engine's issues, null bundle hashes", async () => {
    await upsertTemplateFromCli(cli(), { body: body({ source: CODE_ONLY }) });
    const row = await rowBySlug("welcome");
    expect(row?.visualEditable).toBe(false);
    expect(row?.bundleHash).toBeNull();
    expect(row?.publishedBundleHash).toBeNull();
    expect(row?.engineIssues.length).toBeGreaterThan(0);
  });

  it("a CLI-sent sourceHash that differs is replaced by the server's and logged at warn", async () => {
    const { log, warns } = recordingLogger();
    await upsertTemplateFromCli(ctxFor(ids, "cli", { log }), {
      body: body({ sourceHash: "bogus" }),
    });
    expect((await rowBySlug("welcome"))?.sourceHash).toBe(sha(SIMPLE));
    expect(warns).toHaveLength(1);
  });

  it("channel: sms on insert and update; email by default on both", async () => {
    await upsertTemplateFromCli(cli(), {
      body: body({ slug: "s", channel: "sms" }),
    });
    expect((await rowBySlug("s"))?.channel).toBe("sms");
    await upsertTemplateFromCli(cli(), { body: body({ slug: "s" }) });
    expect((await rowBySlug("s"))?.channel).toBe("email");
    await upsertTemplateFromCli(cli(), { body: body({ slug: "e" }) });
    expect((await rowBySlug("e"))?.channel).toBe("email");
    await upsertTemplateFromCli(cli(), {
      body: body({ slug: "e", channel: "sms" }),
    });
    expect((await rowBySlug("e"))?.channel).toBe("sms");
  });

  it("prepared pushes compile once, outside the write", async () => {
    const prepared = await prepareCliPushes(cli(), [
      body({ slug: "a" }),
      body({ slug: "b" }),
    ]);
    await db.transaction(async (tx) => {
      for (const p of prepared) {
        await upsertTemplateFromCli(ctxFor(ids, "cli", { db: tx }), {
          body: p.body,
          prepared: p,
        });
      }
    });
    expect((await rowBySlug("a"))?.bundleHash).toMatch(/^[0-9a-f]{64}$/);
    expect((await rowBySlug("b"))?.status).toBe("PUBLISHED");
  });

  it("compiles a batch at most compileConcurrency at a time, keeping its order", async () => {
    let inFlight = 0;
    let peak = 0;
    const compile: StoreContext["compile"] = async (moduleSet, opts) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      // Later entries finish first, so order comes from the index, not timing.
      await new Promise((r) => setTimeout(r, 30 - moduleSet.entry.length));
      try {
        return await inProcessCompiler(moduleSet, opts);
      } finally {
        inFlight -= 1;
      }
    };
    const slugs = ["a", "bb", "ccc", "dddd", "eeeee", "ffffff", "ggggggg"];
    for (const [width, expected] of [
      [undefined, DEFAULT_COMPILE_CONCURRENCY],
      [2, 2],
    ] as const) {
      peak = 0;
      const prepared = await prepareCliPushes(
        ctxFor(ids, "cli", { compile, compileConcurrency: width }),
        slugs.map((slug) => body({ slug }))
      );
      expect(peak).toBe(expected);
      expect(prepared.map((p) => p.body.slug)).toEqual(slugs);
      expect(prepared.every((p) => p.outcome.ran && p.outcome.compiled)).toBe(
        true
      );
    }
  });
});

describe("upsertTemplateFromCli: ifMatch in the UPDATE's WHERE", () => {
  it("a stale ifMatch is a conflict that reports the stored source's hash, and writes nothing", async () => {
    await upsertTemplateFromCli(cli(), { body: body() });
    const r = await upsertTemplateFromCli(cli(), {
      body: body({ source: SIMPLE_V2 }),
      ifMatch: sha(SIMPLE_V2),
    });
    expect(r).toMatchObject({
      conflict: true,
      lastEditedFrom: "cli",
      currentSourceHash: sha(SIMPLE),
    });
    expect((await rowBySlug("welcome"))?.source).toBe(SIMPLE);
  });

  it("a hash ifMatch with no row creates the template (a dashboard delete is re-pushed)", async () => {
    const r = await upsertTemplateFromCli(cli(), {
      body: body(),
      ifMatch: sha(SIMPLE_V2),
    });
    expect(r).toMatchObject({ created: true });
    expect(r.conflict).toBeUndefined();
    expect((await rowBySlug("welcome"))?.source).toBe(SIMPLE);
  });

  it("two concurrent pushes with the same ifMatch: one wins, one conflicts", async () => {
    await upsertTemplateFromCli(cli(), { body: body() });
    const third = SIMPLE.replace("Hello", "Hey");
    const results = await Promise.all([
      upsertTemplateFromCli(cli(), {
        body: body({ source: SIMPLE_V2 }),
        ifMatch: sha(SIMPLE),
      }),
      upsertTemplateFromCli(cli(), {
        body: body({ source: third }),
        ifMatch: sha(SIMPLE),
      }),
    ]);
    expect(results.map((r) => r.conflict === true).sort()).toEqual([
      false,
      true,
    ]);
    const winner = results.find((r) => !r.conflict);
    const loser = results.find((r) => r.conflict);
    const stored = (await rowBySlug("welcome"))?.source;
    expect(loser?.currentSourceHash).toBe(sha(stored as string));
    expect(winner?.created).toBe(false);
  });

  it("two concurrent first pushes of one slug, no ifMatch: both succeed, one creates", async () => {
    const results = await Promise.all([
      upsertTemplateFromCli(cli(), { body: body() }),
      upsertTemplateFromCli(cli(), { body: body({ source: SIMPLE_V2 }) }),
    ]);
    expect(results.map((r) => r.conflict ?? false)).toEqual([false, false]);
    expect(results.map((r) => r.created).sort()).toEqual([false, true]);
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
  });

  it('two concurrent first pushes of one slug with ifMatch "empty": one creates, one conflicts', async () => {
    const results = await Promise.all([
      upsertTemplateFromCli(cli(), { body: body(), ifMatch: IF_MATCH_EMPTY }),
      upsertTemplateFromCli(cli(), {
        body: body({ source: SIMPLE_V2 }),
        ifMatch: IF_MATCH_EMPTY,
      }),
    ]);
    expect(results.map((r) => r.conflict === true).sort()).toEqual([
      false,
      true,
    ]);
    expect(results.find((r) => !r.conflict)?.created).toBe(true);
  });

  it("two concurrent forced first pushes with an ifMatch: neither conflicts", async () => {
    const results = await Promise.all([
      upsertTemplateFromCli(cli(), {
        body: body({ force: true }),
        ifMatch: IF_MATCH_EMPTY,
      }),
      upsertTemplateFromCli(cli(), {
        body: body({ source: SIMPLE_V2, force: true }),
        ifMatch: IF_MATCH_EMPTY,
      }),
    ]);
    expect(results.map((r) => r.conflict ?? false)).toEqual([false, false]);
    expect(results.map((r) => r.created).sort()).toEqual([false, true]);
    expect(new Set(results.map((r) => r.id)).size).toBe(1);
  });
});

describe("upsertTemplateFromCli: ifUpdatedAt guards what the source hash can't see", () => {
  /** A first push, returning what the CLI would record. */
  async function synced() {
    await upsertTemplateFromCli(cli(), { body: body() });
    const row = await rowBySlug("welcome");
    return {
      id: row?.id as string,
      ifMatch: sha(SIMPLE),
      ifUpdatedAt: row?.updatedAt.toISOString() as string,
    };
  }
  const retitle = (id: string, origin: "dashboard" | "api") =>
    patchTemplate(ctxFor(ids, origin), {
      id,
      fields: { subject: "Retitled" },
    });
  const push = (guard: { ifMatch: string; ifUpdatedAt: string }) =>
    upsertTemplateFromCli(cli(), {
      body: body({ source: SIMPLE_V2 }),
      ...guard,
    });

  for (const origin of ["dashboard", "api"] as const) {
    it(`refuses a push over a subject edited from the ${origin} since the last sync`, async () => {
      const { id, ...guard } = await synced();
      await retitle(id, origin);

      const r = await push(guard);

      expect(r).toMatchObject({
        conflict: true,
        lastEditedFrom: origin,
        currentSourceHash: sha(SIMPLE),
      });
      expect(await rowBySlug("welcome")).toMatchObject({
        subject: "Retitled",
        source: SIMPLE,
      });
    });
  }

  it("accepts a push that has seen the dashboard edit", async () => {
    const { id, ifMatch } = await synced();
    await retitle(id, "dashboard");
    const seen = (await rowBySlug("welcome"))?.updatedAt.toISOString();

    const r = await push({ ifMatch, ifUpdatedAt: seen as string });

    expect(r.conflict).toBeUndefined();
    expect((await rowBySlug("welcome"))?.source).toBe(SIMPLE_V2);
  });

  it("compares at millisecond precision", async () => {
    const { ifMatch } = await synced();
    await db
      .update(template)
      .set({
        lastEditedFrom: "dashboard",
        updatedAt: sql`timestamp '2026-03-04 05:06:07.123987'`,
      })
      .where(
        and(eq(template.organizationId, ids.org), eq(template.slug, "welcome"))
      );

    const r = await push({
      ifMatch,
      ifUpdatedAt: "2026-03-04T05:06:07.123Z",
    });

    expect(r.conflict).toBeUndefined();
  });

  it("accepts a row a push wrote last, whatever time was recorded", async () => {
    const { ifMatch } = await synced();

    const r = await push({ ifMatch, ifUpdatedAt: "2000-01-01T00:00:00.000Z" });

    expect(r.conflict).toBeUndefined();
  });

  it("still refuses a moved source when the time matches", async () => {
    const { ifUpdatedAt } = await synced();

    const r = await push({ ifMatch: sha(SIMPLE_V2), ifUpdatedAt });

    expect(r).toMatchObject({ conflict: true });
  });

  it("force overwrites a dashboard edit", async () => {
    const { id, ...guard } = await synced();
    await retitle(id, "dashboard");

    const r = await upsertTemplateFromCli(cli(), {
      body: body({ source: SIMPLE_V2, force: true }),
      ...guard,
    });

    expect(r.conflict).toBeUndefined();
    expect((await rowBySlug("welcome"))?.subject).toBe("Welcome");
  });

  it("answers a create with the time it stored", async () => {
    const r = await upsertTemplateFromCli(cli(), { body: body() });

    expect(r.updatedAt).toBe(
      (await rowBySlug("welcome"))?.updatedAt.toISOString()
    );
  });
});
