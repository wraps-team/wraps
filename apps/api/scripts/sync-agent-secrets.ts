/**
 * Syncs every ACTIVE agent that has a linked AWS account, so each enforcer's
 * CONFIG carries the agent's own callback secret. Dry run unless `--apply`.
 *
 * Needs DATABASE_URL, plus AWS credentials in the Wraps platform account (the
 * account customer roles trust) and AWS_REGION, in the environment.
 *
 *   bun apps/api/scripts/sync-agent-secrets.ts [--apply] [--org <id>] [--agent <id>]
 */

import { closeDbConnection } from "@wraps/db";

import { runAgentSecretSync } from "../src/scripts/agent-secret-sync";

try {
  process.exitCode = await runAgentSecretSync(process.argv.slice(2));
} finally {
  await closeDbConnection();
}
