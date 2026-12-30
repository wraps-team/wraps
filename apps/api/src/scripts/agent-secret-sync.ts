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

const USAGE =
  "usage: sync-agent-secrets [--apply] [--org <organizationId>] [--agent <agentId>]";

type AgentSecretSyncDeps = {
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
  // biome-ignore lint/plugin: an operator script for all organizations; it returns organization ids only, and agentsToSync is scoped to one of them.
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
function describeFailure(error: unknown): string {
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

type Options = { apply: boolean; filters: Filters };

/**
 * A filter flag, when given, must name something: an empty value would
 * otherwise read as "no filter" and widen the run to every agent.
 */
function filterValue(flag: string, value: string | undefined) {
  if (value !== undefined && value.trim() === "") {
    throw new Error(`${flag} needs a non-empty value`);
  }
  return value;
}

function parseOptions(argv: string[]): Options {
  const { values } = parseArgs({
    args: argv,
    options: {
      apply: { type: "boolean" },
      org: { type: "string" },
      agent: { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
  return {
    apply: values.apply === true,
    filters: {
      orgId: filterValue("--org", values.org),
      agentId: filterValue("--agent", values.agent),
    },
  };
}

type Tally = { candidates: number; synced: number; failed: number };

/** Lists, or with `apply` syncs, each selected agent, one at a time. */
async function visitAgents(
  { apply, filters }: Options,
  sync: (agentRow: Agent) => Promise<void>,
  out: (line: string) => void,
  tally: Tally
): Promise<void> {
  for (const organizationId of await orgIdsToSync(filters)) {
    for (const row of await agentsToSync(organizationId, filters)) {
      tally.candidates += 1;
      if (!apply) {
        out(
          `${organizationId}  ${row.id}  account ${row.awsAccountId}  would sync`
        );
        continue;
      }
      try {
        await sync(row);
        tally.synced += 1;
        out(`${organizationId}  ${row.id}  synced`);
      } catch (error) {
        tally.failed += 1;
        out(`${organizationId}  ${row.id}  failed: ${describeFailure(error)}`);
      }
    }
  }
}

/**
 * Runs the tool with the given command-line arguments.
 *
 * @returns The process exit code: 0 when every agent synced (or on a dry
 *   run), 1 when any agent failed, the agents could not be listed or
 *   `--agent` matched nothing, 2 on a usage error.
 */
export async function runAgentSecretSync(
  argv: string[],
  deps: AgentSecretSyncDeps = {}
): Promise<number> {
  const sync = deps.sync ?? syncAgentPolicy;
  const out = deps.out ?? ((line: string) => console.log(line));
  const err = deps.err ?? ((line: string) => console.error(line));

  let options: Options;
  try {
    options = parseOptions(argv);
  } catch (error) {
    err(error instanceof Error ? error.message : String(error));
    err(USAGE);
    return 2;
  }

  const tally: Tally = { candidates: 0, synced: 0, failed: 0 };
  try {
    await visitAgents(options, sync, out, tally);
  } catch (error) {
    // Listing the agents failed: stop, and print it the same param-free way.
    err(`Could not list agents: ${describeFailure(error)}`);
    out(
      `Stopped: ${tally.candidates} listed, ${tally.synced} synced, ${tally.failed} failed`
    );
    return 1;
  }

  if (options.filters.agentId && tally.candidates === 0) {
    err(
      `No ACTIVE agent with a linked AWS account matches --agent ${options.filters.agentId}`
    );
    return 1;
  }
  if (!options.apply) {
    out(
      `Total: ${tally.candidates} would sync (dry run; pass --apply to sync)`
    );
    return 0;
  }
  out(`Total: ${tally.synced} synced, ${tally.failed} failed`);
  return tally.failed > 0 ? 1 : 0;
}
