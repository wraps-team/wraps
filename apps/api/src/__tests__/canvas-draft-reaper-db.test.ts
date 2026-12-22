/**
 * The canvas draft reaper against the real DB (the worktree's wt-* branch):
 * drafts are staged through the ops service as a session would, backdated,
 * and reaped. The renderer is unset and NODE_ENV is "test", so keeps compile
 * in process.
 *
 * The reaper's select is cross-org and oldest first, so a run can also reap
 * rows other tests left behind: tests assert their own rows, never totals.
 *
 * File suffix `-db.test.ts` = real Neon test branch (no `@wraps/db` mocks).
 */
import { createHash, randomBytes } from "node:crypto";
import {
  and,
  apiKey,
  auditLog,
  db,
  eq,
  member,
  template,
  templateDraft,
  templateLibraryFile,
  templateOp,
  user,
} from "@wraps/db";
import { sourceHash } from "@wraps/template-engine";
import { loadTemplateModuleSet, putLibraryFile } from "@wraps/template-store";
import { inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  cleanupBaseOrg,
  seedBaseOrg,
} from "../(ee)/__tests__/fixtures/real-db";
import { templateStoreContext } from "../lib/template-compiler";
import { FULL_ACCESS_PERMISSIONS } from "../services/api-keys";
import {
  findIdleCanvasDrafts,
  IDLE_WINDOW_MS,
  MAX_DRAFTS_PER_RUN,
  reapDraft,
  reapIdleCanvasDrafts,
} from "../services/canvas-draft-reaper";
import {
  applyOpsWithAudit,
  keepDraftWithAudit,
  type OpsActor,
  opsSource,
} from "../services/template-ops";

// The real keep, wrapped so one test can stand between the keep and the
// discard.
vi.mock("../services/template-ops", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../services/template-ops")>();
  return { ...actual, keepDraftWithAudit: vi.fn(actual.keepDraftWithAudit) };
});

const PREFIX = `cdr-${crypto.randomUUID().slice(0, 8)}`;

let ids: Awaited<ReturnType<typeof seedBaseOrg>>["ids"];
const extraUsers: string[] = [];
const extraMembers: string[] = [];
const keyIds: string[] = [];

const BASE = `import { Html, Text } from "@react-email/components";
export default function T() {
  return (
    <Html>
      <Text>Base</Text>
    </Html>
  );
}
`;
const sourceSaying = (text: string) => BASE.replace("Base", text);

const FOOTER_PATH = "templates/_components/footer.tsx";
const FOOTER = `import { Text } from "@react-email/components";
export function Footer() {
  return <Text>Sent by Acme</Text>;
}
`;
/** A template entry that imports the org's library footer. */
const WITH_FOOTER = `import { Html, Text } from "@react-email/components";
import { Footer } from "./_components/footer";
export default function T() {
  return (
    <Html>
      <Text>Base</Text>
      <Footer />
    </Html>
  );
}
`;
const footerSaying = (text: string) => WITH_FOOTER.replace("Base", text);

/** Write the org's footer straight to the table, as a broken or fixed file. */
async function setFooter(organizationId: string, source: string) {
  await db
    .insert(templateLibraryFile)
    .values({
      organizationId,
      path: FOOTER_PATH,
      source,
      sourceHash: sourceHash(source),
    })
    .onConflictDoUpdate({
      target: [templateLibraryFile.organizationId, templateLibraryFile.path],
      set: { source, sourceHash: sourceHash(source) },
    });
}

async function dropLibrary(organizationId: string) {
  await db
    .delete(templateLibraryFile)
    .where(eq(templateLibraryFile.organizationId, organizationId));
}

async function dropTemplates(organizationId: string, templateIds: string[]) {
  await db
    .delete(template)
    .where(
      and(
        eq(template.organizationId, organizationId),
        inArray(template.id, templateIds)
      )
    );
}

const HOUR = 60 * 60 * 1000;

let templateSeq = 0;
async function seedTemplate(
  organizationId: string,
  source = BASE
): Promise<string> {
  templateSeq += 1;
  const id = `${PREFIX}-t${templateSeq}`;
  await db.insert(template).values({
    id,
    organizationId,
    name: `Template ${templateSeq}`,
    slug: id,
    content: {},
    source,
    sourceFormat: "react-email",
    channel: "email",
  } as typeof template.$inferInsert);
  return id;
}

async function addUser(name: string): Promise<string> {
  const id = `${PREFIX}-u-${name}`;
  await db.insert(user).values({
    id,
    email: `${id}@example.com`,
    name,
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as typeof user.$inferInsert);
  extraUsers.push(id);
  return id;
}

async function addMember(
  organizationId: string,
  userId: string,
  role: string
): Promise<string> {
  const id = `${PREFIX}-m-${extraMembers.length}`;
  await db.insert(member).values({
    id,
    organizationId,
    userId,
    role,
    createdAt: new Date(),
  } as typeof member.$inferInsert);
  extraMembers.push(id);
  return id;
}

async function addKey(organizationId: string): Promise<string> {
  const secret = `wraps_live_${randomBytes(20).toString("hex")}`;
  const id = `${PREFIX}-key-${keyIds.length}`;
  await db.insert(apiKey).values({
    id,
    organizationId,
    name: id,
    keyHash: createHash("sha256").update(secret).digest("hex"),
    prefix: secret.slice(0, 14),
    permissions: [...FULL_ACCESS_PERMISSIONS],
    createdBy: ids.user,
  });
  keyIds.push(id);
  return id;
}

function actor(
  organizationId: string,
  userId: string | null,
  apiKeyId: string | null = null
): OpsActor {
  return {
    auth: { organizationId, userId, apiKeyId },
    ipAddress: null,
    userAgent: null,
  };
}

/** Stage `text` (or a whole `entry`) as the template's entry into a new draft. */
async function stage(
  templateId: string,
  by: OpsActor,
  opts: { client: string | null; text: string; source?: string; entry?: string }
): Promise<string> {
  const loaded = await loadTemplateModuleSet(
    templateStoreContext(by.auth, "dashboard"),
    templateId
  );
  if (loaded.kind !== "ok") {
    throw new Error(`template ${templateId} did not load: ${loaded.kind}`);
  }
  const turnId = `${PREFIX}-turn-${crypto.randomUUID().slice(0, 8)}`;
  const r = await applyOpsWithAudit(by, {
    id: templateId,
    bundleHash: loaded.bundleHash,
    ops: [
      {
        op: "replaceSource",
        path: loaded.entryPath,
        text: opts.entry ?? sourceSaying(opts.text),
      },
    ],
    commit: false,
    turnId,
    source: opts.source ?? opsSource(by.auth, opts.client),
    client: opts.client,
  });
  expect(r).toMatchObject({ kind: "ok", committed: false, turnId });
  return turnId;
}

/** Stage a dashboard canvas draft as `userId` and make it `ageMs` old. */
async function canvasDraft(
  organizationId: string,
  userId: string,
  ageMs: number
): Promise<{ templateId: string; turnId: string }> {
  const templateId = await seedTemplate(organizationId);
  const turnId = await stage(templateId, actor(organizationId, userId), {
    client: "canvas",
    text: "Staged",
  });
  await age(organizationId, templateId, ageMs);
  return { templateId, turnId };
}

async function age(organizationId: string, templateId: string, ageMs: number) {
  await db
    .update(templateDraft)
    .set({ updatedAt: new Date(Date.now() - ageMs) })
    .where(
      and(
        eq(templateDraft.organizationId, organizationId),
        eq(templateDraft.templateId, templateId)
      )
    );
}

async function draftOf(organizationId: string, templateId: string) {
  const [row] = await db
    .select()
    .from(templateDraft)
    .where(
      and(
        eq(templateDraft.organizationId, organizationId),
        eq(templateDraft.templateId, templateId)
      )
    );
  return row;
}

async function sourceOf(organizationId: string, templateId: string) {
  const [row] = await db
    .select({ source: template.source })
    .from(template)
    .where(
      and(
        eq(template.organizationId, organizationId),
        eq(template.id, templateId)
      )
    );
  return row?.source;
}

async function opStatuses(organizationId: string, templateId: string) {
  const rows = await db
    .select({ status: templateOp.status })
    .from(templateOp)
    .where(
      and(
        eq(templateOp.organizationId, organizationId),
        eq(templateOp.templateId, templateId)
      )
    );
  return rows.map((r) => r.status);
}

async function auditOf(organizationId: string, templateId: string) {
  return db
    .select()
    .from(auditLog)
    .where(
      and(
        eq(auditLog.organizationId, organizationId),
        eq(auditLog.resourceId, templateId)
      )
    );
}

const reap = () =>
  reapIdleCanvasDrafts({
    now: new Date(),
    deadline: Number.POSITIVE_INFINITY,
  });

beforeAll(async () => {
  const fixture = await seedBaseOrg(PREFIX);
  ids = fixture.ids;
});

afterAll(async () => {
  const orgs = [ids.org, ids.otherOrg];
  await db.delete(auditLog).where(inArray(auditLog.organizationId, orgs));
  await db.delete(template).where(inArray(template.organizationId, orgs));
  if (keyIds.length > 0) {
    await db.delete(apiKey).where(inArray(apiKey.id, keyIds));
  }
  if (extraMembers.length > 0) {
    await db
      .delete(member)
      .where(
        and(
          inArray(member.organizationId, orgs),
          inArray(member.id, extraMembers)
        )
      );
  }
  if (extraUsers.length > 0) {
    await db.delete(user).where(inArray(user.id, extraUsers));
  }
  await cleanupBaseOrg(PREFIX);
});

describe("the canvas draft reaper", () => {
  it("keeps an idle canvas draft as its creator, audited as the reaper", async () => {
    const { templateId } = await canvasDraft(ids.org, ids.user, 2 * HOUR);

    await reap();

    expect((await draftOf(ids.org, templateId))?.status).toBe("kept");
    expect(await sourceOf(ids.org, templateId)).toBe(sourceSaying("Staged"));
    const audit = await auditOf(ids.org, templateId);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      userId: ids.user,
      action: "template.updated",
      metadata: expect.objectContaining({ via: "reaper", source: "dashboard" }),
    });
  });

  it("discards an idle draft whose template was saved since, leaving the save", async () => {
    const templateId = await seedTemplate(ids.org);
    const by = actor(ids.org, ids.user);
    await stage(templateId, by, { client: "canvas", text: "Staged" });
    // A later save: the draft's base is no longer the template's.
    const loaded = await loadTemplateModuleSet(
      templateStoreContext(by.auth, "dashboard"),
      templateId
    );
    if (loaded.kind !== "ok") {
      throw new Error(loaded.kind);
    }
    const saved = await applyOpsWithAudit(by, {
      id: templateId,
      bundleHash: loaded.bundleHash,
      ops: [
        {
          op: "replaceSource",
          path: loaded.entryPath,
          text: sourceSaying("Saved later"),
        },
      ],
      commit: true,
      source: "dashboard",
    });
    expect(saved).toMatchObject({ kind: "ok", committed: true });
    await age(ids.org, templateId, 2 * HOUR);

    await reap();

    expect((await draftOf(ids.org, templateId))?.status).toBe("discarded");
    expect(await sourceOf(ids.org, templateId)).toBe(
      sourceSaying("Saved later")
    );
  });

  it("leaves a draft updated 10 minutes ago alone", async () => {
    const { templateId } = await canvasDraft(ids.org, ids.user, 10 * 60_000);

    await reap();

    expect((await draftOf(ids.org, templateId))?.status).toBe("open");
    expect(await sourceOf(ids.org, templateId)).toBe(BASE);
  });

  it("skips a draft edited after it was selected", async () => {
    const { templateId, turnId } = await canvasDraft(
      ids.org,
      ids.user,
      10 * 60_000
    );

    const outcome = await reapDraft(
      { organizationId: ids.org, templateId, turnId, createdBy: ids.user },
      new Date(Date.now() - IDLE_WINDOW_MS)
    );

    expect(outcome).toBe("skipped");
    expect((await draftOf(ids.org, templateId))?.status).toBe("open");
    expect(await sourceOf(ids.org, templateId)).toBe(BASE);
  });

  it("never touches an API-key draft or a session draft from an MCP client", async () => {
    const keyId = await addKey(ids.org);
    const keyTemplate = await seedTemplate(ids.org);
    await stage(keyTemplate, actor(ids.org, ids.user, keyId), {
      client: "canvas",
      text: "Agent",
    });
    // The shape an MCP client on a login session wrote before its drafts
    // were recorded as "api": only `client` tells it from the canvas.
    const mcpTemplate = await seedTemplate(ids.org);
    await stage(mcpTemplate, actor(ids.org, ids.user), {
      client: "mcp:claude-code",
      text: "Agent",
      source: "dashboard",
    });
    await age(ids.org, keyTemplate, 2 * HOUR);
    await age(ids.org, mcpTemplate, 2 * HOUR);

    await reap();

    for (const id of [keyTemplate, mcpTemplate]) {
      expect((await draftOf(ids.org, id))?.status).toBe("open");
      expect(await sourceOf(ids.org, id)).toBe(BASE);
    }
  });

  it("keeps two orgs' drafts each under its own org", async () => {
    await addMember(ids.otherOrg, ids.user, "owner");
    const mine = await canvasDraft(ids.org, ids.user, 2 * HOUR);
    const theirs = await canvasDraft(ids.otherOrg, ids.user, 2 * HOUR);

    await reap();

    for (const [org, d] of [
      [ids.org, mine],
      [ids.otherOrg, theirs],
    ] as const) {
      expect((await draftOf(org, d.templateId))?.status).toBe("kept");
      expect(await sourceOf(org, d.templateId)).toBe(sourceSaying("Staged"));
      expect(await auditOf(org, d.templateId)).toHaveLength(1);
    }
  });

  it("leaves a draft edited between the keep's conflict and the discard open, its changes staged", async () => {
    const { templateId, turnId } = await canvasDraft(
      ids.org,
      ids.user,
      2 * HOUR
    );
    const idleBefore = new Date(Date.now() - IDLE_WINDOW_MS);
    vi.mocked(keepDraftWithAudit).mockImplementationOnce(async () => {
      // The person comes back and edits after the keep is refused.
      await age(ids.org, templateId, 0);
      return {
        kind: "conflict",
        reason: "bundleHash",
        opIndex: null,
        currentBundleHash: null,
      };
    });

    const outcome = await reapDraft(
      {
        organizationId: ids.org,
        templateId,
        turnId,
        createdBy: ids.user,
      },
      idleBefore
    );

    expect(outcome).toBe("skipped");
    expect((await draftOf(ids.org, templateId))?.status).toBe("open");
    expect(await opStatuses(ids.org, templateId)).toEqual(["staged"]);
  });

  it("discards a draft whose creator left the org, even as a writer in another org", async () => {
    const leaver = await addUser("leaver");
    const memberId = await addMember(ids.org, leaver, "member");
    // Still a templates writer elsewhere: only the draft's own org counts.
    await addMember(ids.otherOrg, leaver, "owner");
    const { templateId } = await canvasDraft(ids.org, leaver, 2 * HOUR);
    await db
      .delete(member)
      .where(and(eq(member.organizationId, ids.org), eq(member.id, memberId)));

    await reap();

    expect((await draftOf(ids.org, templateId))?.status).toBe("discarded");
    expect(await sourceOf(ids.org, templateId)).toBe(BASE);
  });

  it("discards a draft whose creator may no longer write templates", async () => {
    const reader = await addUser("reader");
    const memberId = await addMember(ids.org, reader, "member");
    const { templateId } = await canvasDraft(ids.org, reader, 2 * HOUR);
    await db
      .update(member)
      .set({ role: "read-only" })
      .where(and(eq(member.organizationId, ids.org), eq(member.id, memberId)));

    await reap();

    expect((await draftOf(ids.org, templateId))?.status).toBe("discarded");
    expect(await sourceOf(ids.org, templateId)).toBe(BASE);
  });

  it("discards a draft whose creator was deleted", async () => {
    const { templateId } = await canvasDraft(ids.org, ids.user, 2 * HOUR);
    await db
      .update(templateDraft)
      .set({ createdBy: null })
      .where(
        and(
          eq(templateDraft.organizationId, ids.org),
          eq(templateDraft.templateId, templateId)
        )
      );

    await reap();

    expect((await draftOf(ids.org, templateId))?.status).toBe("discarded");
    expect(await sourceOf(ids.org, templateId)).toBe(BASE);
  });
});

describe("the canvas draft reaper and the template library", () => {
  it("leaves an idle draft whose keep is unparseable, counts it, and keeps it once the file is fixed", async () => {
    await setFooter(ids.org, FOOTER);
    const templateId = await seedTemplate(ids.org, WITH_FOOTER);
    await stage(templateId, actor(ids.org, ids.user), {
      client: "canvas",
      text: "",
      entry: footerSaying("Staged"),
    });
    await age(ids.org, templateId, 2 * HOUR);
    await setFooter(ids.org, "export function Footer( {");

    const counts = await reap();

    expect(counts.left).toBe(1);
    expect((await draftOf(ids.org, templateId))?.status).toBe("open");
    expect(await opStatuses(ids.org, templateId)).toEqual(["staged"]);
    expect(await sourceOf(ids.org, templateId)).toBe(WITH_FOOTER);

    await setFooter(ids.org, FOOTER);
    await reap();

    expect((await draftOf(ids.org, templateId))?.status).toBe("kept");
    expect(await sourceOf(ids.org, templateId)).toBe(footerSaying("Staged"));
    await dropLibrary(ids.org);
  });

  it("keeps an idle draft staged before a library write", async () => {
    const ctx = templateStoreContext(
      { organizationId: ids.org, userId: ids.user, apiKeyId: null },
      "dashboard"
    );
    await putLibraryFile(ctx, { path: FOOTER_PATH, source: FOOTER });
    const templateId = await seedTemplate(ids.org, WITH_FOOTER);
    await stage(templateId, actor(ids.org, ids.user), {
      client: "canvas",
      text: "",
      entry: footerSaying("Staged"),
    });
    expect(
      await putLibraryFile(ctx, {
        path: FOOTER_PATH,
        source: FOOTER.replace("Acme", "Acme Inc"),
      })
    ).toMatchObject({ kind: "ok", unchanged: false });
    await age(ids.org, templateId, 2 * HOUR);

    await reap();

    expect((await draftOf(ids.org, templateId))?.status).toBe("kept");
    expect(await sourceOf(ids.org, templateId)).toBe(footerSaying("Staged"));
    await dropLibrary(ids.org);
  });

  it(
    `pages past ${MAX_DRAFTS_PER_RUN + 1} left drafts to keep a younger healthy one`,
    { timeout: 180_000 },
    async () => {
      await setFooter(ids.org, FOOTER);
      const by = actor(ids.org, ids.user);
      const stuck: string[] = [];
      // At most 20 open drafts per template.
      for (let i = 0; i < MAX_DRAFTS_PER_RUN + 1; i += 1) {
        if (i % 17 === 0) {
          stuck.push(await seedTemplate(ids.org, WITH_FOOTER));
        }
        await stage(stuck.at(-1) as string, by, {
          client: "canvas",
          text: "",
          entry: footerSaying(`Stuck ${i}`),
        });
      }
      for (const id of stuck) {
        await age(ids.org, id, 3 * HOUR);
      }
      const healthy = await canvasDraft(ids.org, ids.user, 2 * HOUR);
      await setFooter(ids.org, "export function Footer( {");

      const counts = await reap();

      expect((await draftOf(ids.org, healthy.templateId))?.status).toBe("kept");
      expect(counts.left).toBeGreaterThanOrEqual(MAX_DRAFTS_PER_RUN + 1);
      const statuses = await db
        .select({ status: templateDraft.status })
        .from(templateDraft)
        .where(
          and(
            eq(templateDraft.organizationId, ids.org),
            inArray(templateDraft.templateId, stuck)
          )
        );
      expect(statuses).toHaveLength(MAX_DRAFTS_PER_RUN + 1);
      expect(new Set(statuses.map((r) => r.status))).toEqual(new Set(["open"]));
      await dropTemplates(ids.org, stuck);
      await dropLibrary(ids.org);
    }
  );

  it("pages through equal updatedAt values, one with sub-millisecond digits, without repeating or skipping", async () => {
    const templateId = await seedTemplate(ids.org);
    const by = actor(ids.org, ids.user);
    const turns: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      turns.push(
        await stage(templateId, by, { client: "canvas", text: `Tie ${i}` })
      );
    }
    // Older than anything else in the table: these four come first.
    const at = [
      "2000-01-01 00:00:00.123+00",
      "2000-01-01 00:00:00.123456+00",
      "2000-01-01 00:00:00.123456+00",
      "2000-01-01 00:00:00.123456+00",
    ];
    for (const [i, turnId] of turns.entries()) {
      await db.execute(
        sql`update template_draft set updated_at = ${at[i]}::timestamptz
            where organization_id = ${ids.org} and template_id = ${templateId}
              and turn_id = ${turnId}`
      );
    }
    const idleBefore = new Date("2000-01-02T00:00:00Z");

    const seen: string[] = [];
    let after: { updatedAt: string; id: string } | undefined;
    for (let page = 0; page < 10; page += 1) {
      const rows = await findIdleCanvasDrafts(idleBefore, 2, after);
      seen.push(...rows.map((r) => r.turnId));
      const last = rows.at(-1);
      if (rows.length < 2 || !last) {
        break;
      }
      after = { updatedAt: last.updatedAt, id: last.id };
    }

    expect(seen).toHaveLength(4);
    expect(new Set(seen)).toEqual(new Set(turns));
    expect(seen[0]).toBe(turns[0]);
    await dropTemplates(ids.org, [templateId]);
  });
});
