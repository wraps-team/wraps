/**
 * Operator tool: run the agent policy sync once for every ACTIVE agent that
 * has a linked AWS account, so each agent's enforcer CONFIG carries its own
 * callback secret without waiting for a policy edit or kill.
 *
 * Dry run by default: it lists the agents it would sync and writes nothing.
 * `--apply` syncs them one at a time; one agent's failure does not stop the
 * rest, and any failure makes the exit code non-zero.
 *
 * Output names org, agent and account ids only. It never prints a secret, a
 * hash, a credential or the database URL: a query error's message carries its
 * bound values, so failures print the error's class and a message without them.
 */

import { parseArgs } from "node:util";
import { type Agent, agent, db } from "@wraps/db";
import { and, asc, DrizzleQueryError, eq, isNotNull } from "drizzle-orm";

import { syncAgentPolicy } from "../services/agent-enforcer";

export const USAGE =
  "usage: sync-agent-secrets [--apply] [--org <organizationId>] [--agent <agentId>]";

export type AgentSecretSyncDeps = {
  /** Syncs one agent. Defaults to the API's own policy sync. */
  sync?: (agentRow: Agent) => Promise<void>;
  /** Receives each output line. Defaults to stdout. */
  out?: (line: string) => void;
  /** Receives usage errors. Defaults to stderr. */
  err?: (line: string) => void;
};

type Filters = { orgId?: string; agentId?: string };

/** Org ids that have at least one ACTIVE agent with a linked AWS account. */
async function orgIdsToSync(filters: Filters): Promise<string[]> {
  if (filters.orgId) {
    return [filters.orgId];
  }
  // The one cross-org read: it returns org ids only, and every agent read
  // below is scoped to one of them.
  const rows = await db
    .selectDistinct({ organizationId: agent.organizationId })
    .from(agent)
    .where(
      and(
        eq(agent.status, "ACTIVE"),
        isNotNull(agent.awsAccountId),
        filters.agentId ? eq(agent.id, filters.agentId) : undefined
      )
    )
    .orderBy(asc(agent.organizationId));
  return rows.map((row) => row.organizationId);
}

function agentsToSync(organizationId: string, filters: Filters) {
  return db
    .select()
    .from(agent)
    .where(
      and(
        eq(agent.organizationId, organizationId),
        eq(agent.status, "ACTIVE"),
        isNotNull(agent.awsAccountId),
        filters.agentId ? eq(agent.id, filters.agentId) : undefined
      )
    )
    .orderBy(asc(agent.id));
}

function className(error: Error): string {
  // DrizzleQueryError never sets `name`, so it reads "Error"; AWS SDK errors
  // set `name` to the service's error code, which is the more useful one.
  return error.name && error.name !== "Error"
    ? error.name
    : error.constructor.name;
}

function firstLine(text: string): string {
  return text.split("\n")[0]?.trim() ?? "";
}

/**
 * The error's class and a message that carries no query parameters. A
 * DrizzleQueryError's message ends with the bound values, so only its cause's
 * class and SQLSTATE code are printed.
 */
export function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) {
    return "UnknownError";
  }
  if (error instanceof DrizzleQueryError) {
    const cause = error.cause;
    if (cause instanceof Error) {
      const code = (cause as { code?: unknown }).code;
      const codeText = typeof code === "string" ? ` code ${code}` : "";
      return `DrizzleQueryError: query failed (${className(cause)}${codeText})`;
    }
    return "DrizzleQueryError: query failed";
  }
  const message = firstLine(error.message.split("params:")[0] ?? "");
  return message ? `${className(error)}: ${message}` : className(error);
}

/**
 * Runs the tool with the given command-line arguments.
 *
 * @returns The process exit code: 0 when every agent synced (or on a dry
 *   run), 1 when any agent failed, 2 on a usage error.
 */
export async function runAgentSecretSync(
  argv: string[],
  deps: AgentSecretSyncDeps = {}
): Promise<number> {
  const sync = deps.sync ?? syncAgentPolicy;
  const out = deps.out ?? ((line: string) => console.log(line));
  const err = deps.err ?? ((line: string) => console.error(line));

  let values: { apply?: boolean; org?: string; agent?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        apply: { type: "boolean" },
        org: { type: "string" },
        agent: { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    err(error instanceof Error ? error.message : String(error));
    err(USAGE);
    return 2;
  }
  const apply = values.apply === true;
  const filters: Filters = { orgId: values.org, agentId: values.agent };

  let candidates = 0;
  let synced = 0;
  let failed = 0;
  for (const organizationId of await orgIdsToSync(filters)) {
    for (const row of await agentsToSync(organizationId, filters)) {
      candidates++;
      if (!apply) {
        out(
          `${organizationId}  ${row.id}  account ${row.awsAccountId}  would sync`
        );
        continue;
      }
      try {
        await sync(row);
        synced++;
        out(`${organizationId}  ${row.id}  synced`);
      } catch (error) {
        failed++;
        out(`${organizationId}  ${row.id}  failed: ${describeFailure(error)}`);
      }
    }
  }

  if (!apply) {
    out(`Total: ${candidates} would sync (dry run; pass --apply to sync)`);
    return 0;
  }
  out(`Total: ${synced} synced, ${failed} failed`);
  return failed > 0 ? 1 : 0;
}
