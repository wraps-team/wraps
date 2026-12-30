/**
 * Agent Enforcer Webhook — POST /v1/agents/webhook
 *
 * Machine callback from a customer's agent-enforcer Lambda when a send is
 * flagged (`pending_approval`) or refused (`blocked`). Unauthenticated by
 * API key: the enforcer proves itself in the `X-Wraps-Agent-Key` header.
 *
 * - **The agent's own callback secret.** Every policy sync writes a new one
 *   into the agent's CONFIG item and stores its sha256 on the agent row. A key
 *   matching it (the previous one, inside the grace window, or one recorded
 *   before a CONFIG write no later sync has settled) authenticates that agent
 *   alone, and the organization comes from the agent row.
 * - **The account webhook secret**, from enforcers deployed before the CLI
 *   read the CONFIG secret. It is compared in constant time against every
 *   registered account. Several accounts can hold the same secret, so the
 *   agent must run on one of the matched accounts and the organization comes
 *   from that account, never from the request body. Each use is logged as
 *   `agent_legacy_callback`. Once an agent has authenticated with its own
 *   secret, the account secret no longer authenticates that agent.
 *
 * Either way the agent must be ACTIVE, run on an AWS account (a matched one,
 * for the account secret), and the payload must come from its own address.
 *
 * Pattern: apps/api/src/routes/webhooks.ts:199-227 (timingSafeEqual gate).
 */

import { timingSafeEqual } from "node:crypto";
import { notifyOrg } from "@wraps/auth/notify";
import {
  type Agent,
  agent,
  awsAccount,
  db,
  findAgentForOrg,
  insertApprovalRequest,
  organization,
} from "@wraps/db";
import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import { Elysia, t } from "elysia";

import { log } from "../lib/logger";
import { isAgentCallbackSecret } from "../services/agent-enforcer";

const webhookBodySchema = t.Object({
  agentId: t.String({ maxLength: 255 }),
  event: t.Union([t.Literal("pending_approval"), t.Literal("blocked")]),
  payload: t.Object({
    from: t.String(),
    to: t.String(),
    subject: t.String(),
    html: t.Optional(t.String()),
    text: t.Optional(t.String()),
    replyTo: t.Optional(t.String()),
    inReplyTo: t.Optional(t.String()),
    references: t.Optional(t.String()),
  }),
  reason: t.Optional(t.String()),
});

type CallbackAuth =
  | { ok: true; agentRow: Agent }
  | { ok: false; status: 401 | 404; error: string };

const UNAUTHORIZED: CallbackAuth = {
  ok: false,
  status: 401,
  error: "Unauthorized",
};
const AGENT_NOT_FOUND: CallbackAuth = {
  ok: false,
  status: 404,
  error: "Agent not found",
};

/**
 * Resolve which agent a callback key authenticates: the agent's own callback
 * secret first, then the account webhook secret for agents that have never
 * used their own.
 */
async function authenticateCallback(
  key: string,
  agentId: string
): Promise<CallbackAuth> {
  // Not scoped by organization: it is not yet known. The agent's own secret
  // checked below is the identity proof, and the org then comes from this row.
  // biome-ignore lint/plugin: the organization isn't known yet; it comes from this row once the agent's own secret matches.
  const [claimed] = await db
    .select()
    .from(agent)
    .where(eq(agent.id, agentId))
    .limit(1);

  if (claimed && isAgentCallbackSecret(key, claimed)) {
    // A secret is only ever minted into the CONFIG item of a linked account.
    if (!claimed.awsAccountId) {
      return AGENT_NOT_FOUND;
    }
    if (!claimed.callbackSecretSeenAt) {
      await db
        .update(agent)
        .set({ callbackSecretSeenAt: new Date() })
        .where(
          and(
            eq(agent.id, claimed.id),
            eq(agent.organizationId, claimed.organizationId),
            isNull(agent.callbackSecretSeenAt)
          )
        );
    }
    return { ok: true, agentRow: claimed };
  }

  // Match the presented key against every account's webhookSecret in constant
  // time. account_id is not in the callback, so we cannot pre-narrow. Several
  // accounts can hold the same secret (CloudFormation-connected accounts share
  // their org's), so keep every match.
  // biome-ignore lint/plugin: organizationId is not yet known — this query IS the identity resolution step; the timing-safe secret match below picks the org.
  const candidates = await db
    .select({
      id: awsAccount.id,
      webhookSecret: awsAccount.webhookSecret,
      organizationId: awsAccount.organizationId,
    })
    .from(awsAccount)
    .where(isNotNull(awsAccount.webhookSecret))
    .orderBy(asc(awsAccount.id));

  const keyBuffer = Buffer.from(key);
  const matches = candidates.filter((candidate) => {
    if (!candidate.webhookSecret) {
      return false;
    }
    const secretBuffer = Buffer.from(candidate.webhookSecret);
    return (
      secretBuffer.length === keyBuffer.length &&
      timingSafeEqual(secretBuffer, keyBuffer)
    );
  });

  if (matches.length === 0) {
    log.warn("Agent webhook: authentication failed");
    return UNAUTHORIZED;
  }

  // The agent must run on one of the matched accounts, looked up in that
  // account's (secret-proven) org: an enforcer holds only its own account's
  // secret. A match in another org authorizes nothing of its own; it is one
  // more account the agent might run on.
  let agentRow: Agent | undefined;
  for (const match of matches) {
    const row = await findAgentForOrg(agentId, match.organizationId);
    if (row && row.awsAccountId === match.id) {
      agentRow = row;
      break;
    }
  }
  if (!agentRow) {
    return AGENT_NOT_FOUND;
  }

  // An agent that has authenticated with its own secret has an enforcer that
  // reads it, so the account secret no longer speaks for that agent.
  if (agentRow.callbackSecretSeenAt) {
    log.warn("Agent webhook: account secret refused for this agent", {
      agentId: agentRow.id,
    });
    return UNAUTHORIZED;
  }

  log.warn("agent_legacy_callback", {
    agentId: agentRow.id,
    organizationId: agentRow.organizationId,
  });
  return { ok: true, agentRow };
}

export const agentsWebhookRoutes = new Elysia({ prefix: "/v1/agents" }).post(
  "/webhook",
  async ({ body, headers, set }) => {
    const key = headers["x-wraps-agent-key"];
    if (!key) {
      set.status = 401;
      return { error: "Unauthorized" };
    }

    const authenticated = await authenticateCallback(key, body.agentId);
    if (!authenticated.ok) {
      set.status = authenticated.status;
      return { error: authenticated.error };
    }
    const { agentRow } = authenticated;
    const organizationId = agentRow.organizationId;

    if (agentRow.status !== "ACTIVE") {
      set.status = 403;
      return { error: "Agent is not active" };
    }

    // The enforcer sends only as the agent's own address (case-insensitive,
    // the same comparison it applies before calling here).
    if (
      body.payload.from.toLowerCase() !== agentRow.emailAddress.toLowerCase()
    ) {
      set.status = 400;
      return { error: "from must be the agent's own address" };
    }

    if (body.event === "blocked") {
      // Nothing to approve — record an operator notification for the audit trail.
      try {
        const [org] = await db
          .select({ slug: organization.slug })
          .from(organization)
          .where(eq(organization.id, organizationId))
          .limit(1);
        if (org?.slug) {
          await notifyOrg({
            organizationId,
            type: "agent.send_blocked",
            title: `Agent ${agentRow.name} blocked a send`,
            body: body.reason ?? "A send was blocked by policy.",
            href: `/${org.slug}/automations/agents/approvals`,
            data: { agentId: agentRow.id },
          });
        }
      } catch (error) {
        log.error("Agent webhook: blocked notify failed", error, {
          agentId: agentRow.id,
        });
      }
      return { approvalId: null };
    }

    // pending_approval → queue a PENDING row and notify the org.
    const approval = await insertApprovalRequest({
      organizationId,
      agentId: agentRow.id,
      payload: body.payload,
      reason: body.reason ?? null,
      status: "PENDING",
    });

    if (!approval) {
      set.status = 500;
      return { error: "Failed to queue approval" };
    }

    try {
      const [org] = await db
        .select({ slug: organization.slug })
        .from(organization)
        .where(eq(organization.id, organizationId))
        .limit(1);
      if (org?.slug) {
        await notifyOrg({
          organizationId,
          type: "agent.send_pending",
          title: `Agent ${agentRow.name} needs approval`,
          body: body.reason ?? "A send is awaiting your approval.",
          href: `/${org.slug}/automations/agents/approvals`,
          data: { agentId: agentRow.id, approvalId: approval.id },
        });
      }
    } catch (error) {
      log.error("Agent webhook: pending notify failed", error, {
        agentId: agentRow.id,
        approvalId: approval.id,
      });
    }

    return { approvalId: approval.id };
  },
  {
    body: webhookBodySchema,
    detail: { tags: ["agents"], summary: "Agent enforcer callback" },
  }
);
