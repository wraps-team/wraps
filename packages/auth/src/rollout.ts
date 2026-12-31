/**
 * Per-org rollout gates, read from an org-ID allowlist in the environment.
 *
 * A rollout keeps unreleased work (the visual template editor, tenants) to
 * named orgs on production. It is not a plan entitlement: what a plan includes lives in
 * `apps/api/src/lib/plan-features.ts` / `org-features.ts` and
 * `apps/web/src/lib/plans.ts`.
 *
 * Each rollout has one variable holding comma-separated organization IDs.
 * Entries are trimmed and empty ones ignored. `*` as the only entry turns the
 * rollout on for every org (self-host, GA). Unset or empty means off.
 *
 * Pass the org ID from the auth context, never from a request body or URL.
 * Server-only: nothing reads these variables on the client.
 *
 * Keep this module free of imports so the dashboard and the API can both load
 * it without pulling in the rest of `@wraps/auth`.
 *
 * Adding or shipping a rollout: see `docs/agents/local-dev.md` (Rollouts).
 * Self-host gets no variable, so every rollout is off there. To ship
 * `template-editor`, add its variable to `SelfhostApi` and `SelfhostWeb` in
 * `infra/selfhost.config.ts`. `tenants` also has to wait until the self-host
 * upgrade runs `pnpm --filter @wraps/db db:migrate-indexes`.
 */

export type Rollout = "template-editor" | "tenants";

type Allowlist = { everyone: true } | { everyone: false; orgs: Set<string> };

// Literal `process.env.X` reads, one per rollout, so bundlers that inline env
// at build time see each name.
function rawAllowlist(rollout: Rollout): string | undefined {
  switch (rollout) {
    case "template-editor":
      return process.env.WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS;
    case "tenants":
      return process.env.WRAPS_ROLLOUT_TENANTS_ORGS;
    default: {
      const unknown: never = rollout;
      throw new Error(`Unknown rollout: ${unknown}`);
    }
  }
}

function parseAllowlist(raw: string | undefined): Allowlist {
  const entries = (raw ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (entries.length === 1 && entries[0] === "*") {
    return { everyone: true };
  }
  return { everyone: false, orgs: new Set(entries) };
}

const cache = new Map<Rollout, Allowlist>();

function allowlistFor(rollout: Rollout): Allowlist {
  let allowlist = cache.get(rollout);
  if (!allowlist) {
    allowlist = parseAllowlist(rawAllowlist(rollout));
    cache.set(rollout, allowlist);
  }
  return allowlist;
}

/**
 * True when `organizationId` is in `rollout`. The variable is parsed on first
 * use and kept for the life of the process, so a change needs a restart or a
 * redeploy.
 */
export function orgInRollout(
  organizationId: string,
  rollout: Rollout
): boolean {
  const allowlist = allowlistFor(rollout);
  return allowlist.everyone || allowlist.orgs.has(organizationId);
}

/** Drop the parsed allowlists so the next call rereads the environment. */
export function resetRolloutCacheForTests(): void {
  cache.clear();
}
