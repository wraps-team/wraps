/**
 * The ops API's writes that need more than the store (plan 089a): a commit,
 * direct or through keep, inserts its `template.updated` audit row in the
 * same transaction as the store's write. Staging, undo and discard write no
 * audit row.
 */
import { auditLog, db, eq, user } from "@wraps/db";
import {
  type ApplyTemplateOpsInput,
  type ApplyTemplateOpsResult,
  applyTemplateOps,
  type KeepDraftResult,
  keepDraft,
  type TemplateOrigin,
} from "@wraps/template-store";
import { templateStoreContext } from "../lib/template-compiler";
import type { AuthContext } from "../middleware/auth";

export type OpsActor = {
  auth: Pick<AuthContext, "organizationId" | "userId" | "apiKeyId">;
  ipAddress: string | null;
  userAgent: string | null;
};

/**
 * Where an ops write came from: "api" for an API key or an MCP client (even
 * over a CLI session), "dashboard" for any other session.
 */
export function opsOrigin(
  auth: Pick<AuthContext, "apiKeyId">,
  client?: string | null
): TemplateOrigin {
  if (auth.apiKeyId !== null || client?.startsWith("mcp")) {
    return "api";
  }
  return "dashboard";
}

/** `template_op.source`: the same value as the origin. */
export function opsSource(
  auth: Pick<AuthContext, "apiKeyId">,
  client?: string | null
): string {
  return opsOrigin(auth, client);
}

async function actorEmail(userId: string | null): Promise<string | null> {
  if (!userId) {
    return null;
  }
  const [row] = await db
    .select({ email: user.email })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  return row?.email ?? null;
}

/** The brand-kits audit shape, for a template. */
function auditValues(
  actor: OpsActor,
  email: string | null,
  entry: { templateId: string; metadata: Record<string, unknown> }
) {
  return {
    organizationId: actor.auth.organizationId,
    userId: actor.auth.userId,
    actorEmail: email,
    action: "template.updated",
    resource: "template",
    resourceId: entry.templateId,
    metadata: entry.metadata,
    ipAddress: actor.ipAddress,
    userAgent: actor.userAgent,
  };
}

/** Apply ops; a commit writes its audit row in the store's transaction. */
export async function applyOpsWithAudit(
  actor: OpsActor,
  input: ApplyTemplateOpsInput
): Promise<ApplyTemplateOpsResult> {
  // Read before the transaction: it holds the template row lock.
  const email = input.commit ? await actorEmail(actor.auth.userId) : null;
  return db.transaction(async (tx) => {
    const result = await applyTemplateOps(
      templateStoreContext(actor.auth, opsOrigin(actor.auth, input.client), tx),
      input
    );
    if (result.kind === "ok" && result.committed) {
      await tx.insert(auditLog).values(
        auditValues(actor, email, {
          templateId: input.id,
          metadata: {
            via: "ops",
            source: input.source,
            client: input.client ?? null,
            turnId: result.turnId,
            opCount: result.opCount,
          },
        })
      );
    }
    return result;
  });
}

/**
 * Keep a draft; the save and its audit row commit together. `via` names the
 * keeper in the audit row ("reaper" for the idle-draft job); `idleBefore`
 * passes through to the store.
 */
export async function keepDraftWithAudit(
  actor: OpsActor,
  input: {
    id: string;
    turnId: string;
    through?: number;
    idleBefore?: Date;
    via?: "ops" | "reaper";
  }
): Promise<KeepDraftResult> {
  const { via = "ops", ...keepInput } = input;
  const email = await actorEmail(actor.auth.userId);
  return db.transaction(async (tx) => {
    const result = await keepDraft(
      templateStoreContext(actor.auth, opsOrigin(actor.auth), tx),
      keepInput
    );
    if (result.kind === "ok") {
      await tx.insert(auditLog).values(
        auditValues(actor, email, {
          templateId: input.id,
          metadata: {
            via,
            // The keeper's source; the draft's own is on its op rows.
            source: opsSource(actor.auth),
            client: null,
            turnId: result.turnId,
            opCount: result.opCount,
          },
        })
      );
    }
    return result;
  });
}
