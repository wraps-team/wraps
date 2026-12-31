# Local dev

## Dev URLs

`pnpm dev` serves every app through `portless` (a global CLI) on HTTPS hostnames, not
ports, so `localhost:3000` is not listening:

| App | Local dev URL | Production |
|---|---|---|
| Dashboard (`apps/web`) | `https://web.wraps.localhost` | `https://app.wraps.dev` |
| Marketing site (`apps/website`) | `https://website.wraps.localhost` | `https://wraps.dev` |
| API (`apps/api`) | `https://api.wraps.localhost` | `https://api.wraps.dev` |

Run the CLI against them with `pnpm cli:dev`. Plain `pnpm cli` uses the CLI's own
defaults (`http://localhost:3001` / `:3000`), which portless leaves unserved.

## Worktrees and review checkouts

`scripts/setup-worktree.sh <branch>` starts a new branch from freshly fetched `origin/main`.
For stacked work, set `WORKTREE_BASE=<parent-branch>`.

To read or review current `main`, run `scripts/review-checkout.sh` and read the files under
the path it prints last. The shared checkout's local `main` is often stale.

## Running the dashboard locally

`apps/web/.env.local` (gitignored; `scripts/setup-worktree.sh` symlinks it into each
worktree) is the dashboard's local config:

- `DATABASE_URL` is the long-lived `dev` branch of the test-only Neon project `wraps-test`:
  test data, not production. Tests don't read it (see `test-database.md`).
- `NEXT_PUBLIC_APP_URL` and `BETTER_AUTH_URL` are `https://web.wraps.localhost`. The auth
  client sends sign-up and sign-in there, so a plain `next dev -p <port>` renders the pages
  but every auth request 404s. Run auth flows through `pnpm --filter @wraps/web dev`.
- The Turnstile keys are Cloudflare's always-pass test pair, so local sign-up needs no real
  challenge. The real keys live in Vercel.
- Browser checks of the template editor canvas run against these servers' config: `apps/e2e/canvas/README.md`.

## Rollouts: per-org gates for unreleased work

`orgInRollout(orgId, rollout)` in `packages/auth/src/rollout.ts` (`@wraps/auth/rollout`)
reads one env var per rollout, holding a comma-separated list of organization IDs:

| Rollout | Variable |
|---|---|
| `template-editor` | `WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS` |
| `tenants` | `WRAPS_ROLLOUT_TENANTS_ORGS` (only the API reads it) |

- Entries are trimmed and empty ones skipped. `*` as the only entry lets every org in.
  Unset or empty means off for everyone.
- Gate with `requireRollout`:
  - `apps/web/src/lib/rollout.server.ts` calls `notFound()`, which a `try/catch` swallows,
    so call it outside one. Inside an `orgAction` handler, check `orgInRollout` and return
    a failure instead.
  - `apps/api/src/lib/require-rollout.ts` returns a 404 byte-identical to an unknown
    route's. Call it before `requirePermission`. Validation (422) and auth (401) still run
    first, so the route stays hidden only from authenticated callers with valid input.
- Take the org ID from the auth context, never the request. Client components get a
  boolean such as `hasTemplateEditor` from `useProductsStore`, which
  `[orgSlug]/layout.tsx` fills in. Nothing reads the variable client-side, so it has no
  `NEXT_PUBLIC_` twin.
- Rollouts are not plan features. What a plan includes is `apps/api/src/lib/plan-features.ts`
  / `org-features.ts` and `apps/web/src/lib/plans.ts`; a rollout gates by org ID alone.
- **Locally**: add the line to `apps/web/.env.local`, e.g.
  `WRAPS_ROLLOUT_TEMPLATE_EDITOR_ORGS=<your org id>` or `=*`. `apps/api`'s `dev` script
  loads the same file (`--env-file=../web/.env.local`), so one line covers both. In a
  worktree that file is a symlink into the main checkout, so the change reaches every
  checkout. The value is parsed once per process: restart `pnpm dev` after editing it.
- **Production**: set it in two places, then redeploy both, because a running process
  keeps the old value:
  - the Vercel project env of `apps/web` (Production), then redeploy the web app (not for
    `tenants`);
  - the GitHub Actions **variable** (not a secret) of the same name, which
    `.github/workflows/deploy-api.yml` passes to `infra/api.ts`'s ApiHandler, then run the
    API deploy.
- Self-host does not pass it yet: `infra/selfhost.config.ts` lists each function's
  environment explicitly, so a gated feature stays off there until its variable is added
  to `SelfhostApi` and `SelfhostWeb`. Don't add the `tenants` one before the self-host
  upgrade runs `pnpm --filter @wraps/db db:migrate-indexes`.

## Stopping a server you started

Note its PID when you start it, stop it with `kill <pid>`, then check the port is free with
`ss -ltn | grep ':<port> '`. Never `pkill -f <pattern>`: the pattern matches the shell
running the command, which kills itself (exit 144), and `next dev` or `next-server` also
matches your own `pnpm dev` and other sessions' servers.

## Test environment: `apps/web/.env.test`

Every vitest config (`apps/web`, `apps/api`, `packages/auth`, `packages/db`) loads
`apps/web/.env.test` and hands it to the test workers. It is gitignored, so a fresh
checkout has none, and `pnpm test` then fails in ways that look unrelated (the auth
Stripe-config tests want `STRIPE_*` keys). Create it from the template:

```bash
cp apps/web/.env.test.example apps/web/.env.test
```

The template's non-secret values mirror what `.github/workflows/test.yml` sets, so that
alone makes auth, web and the CLI pass. `DATABASE_URL` is the one secret (CI's
`TEST_DATABASE_URL`); until you add it, the database-backed tests in `apps/api` and
`packages/db` fail with `SASL: client password must be a string`. Leave it **unset**
rather than empty: several auth tests skip when it is undefined but try to connect when it
is `""`. See `docs/agents/test-database.md` for how it becomes a per-checkout branch.

If you keep the keys in `.env.local` instead, `vitest` does not read that file for tests.

Observed on local Node 24.21 and 26: Node's experimental webstorage global shadows
jsdom's `localStorage`, so component tests failed with `Cannot read properties of
undefined (reading 'clear')`. CI's Node 24.22 passes either way.
`apps/web/vitest.config.ts` starts its workers with `--no-experimental-webstorage`, only
when the running Node knows the flag; nothing to do locally. A `pnpm --filter <name>` that matches no package now
exits non-zero (`failIfNoMatch` in `pnpm-workspace.yaml`); pass `--no-fail-if-no-match`
where an empty match is legitimate.

## `pnpm check:changed`: the diff-only gate

Use it while iterating; keep `pnpm check:all` for the final pre-merge run. It diffs
against the merge-base with `origin/main` (committed, staged, unstaged and untracked
files) and runs only what that diff can have affected, under `nice`, at half the cores:

- **lint**: biome on the changed files only.
- **typecheck**: `turbo --affected`, so the changed packages plus their dependents.
  Cached, with `tsconfig.base.json` in the inputs.
- **test**: the directly changed packages only. Dependents' tests, such as the real-DB
  suites in `apps/api` and `apps/web` (~7 min), are left to `check:all`;
  `CHECK_TEST_DEPENDENTS=1` runs them too. Tests are never cached.
- **design, migrations, infra, scripts**: only when their paths changed.
- **Skipped**: build and knip. `check:all` still runs them.

A change to `turbo.json`, root `package.json` or the lockfile makes turbo treat every
package as affected, so expect a full run then. `CHECK_BASE=<ref>` overrides the base.

`VITEST_MAX_WORKERS` reaches vitest only through `passThroughEnv` on the `test` task.
Turbo's strict env mode otherwise strips it, which is why the old `pnpm test` cap of 4
never applied.

## `pnpm check:all` in a fresh checkout

`check:all` no longer needs a manual SST step in a tree nobody has built in: a fresh clone,
a CI runner, or an isolated git worktree (tests still need `apps/web/.env.test`, above). Its
`typecheck:infra` step
(`scripts/typecheck-infra.sh`) runs the root `tsc` over `sst.config.ts` and
`infra/selfhost.config.ts`, and both files open with
`/// <reference path="./.sst/platform/config.d.ts" />`. That file is *generated*, never
built, so no amount of `turbo run build` produces it. The script checks for both
directories first and, when one is missing, runs the two `sst install` commands itself
(about 20 seconds, no AWS credentials, but it needs network access to download the
providers). It prints the commands and exits 1 if either fails or a file is still missing
afterwards. To bootstrap by hand, for example to run `tsc` directly:

```bash
pnpm install
node_modules/.bin/sst install                        # root .sst/platform
cd infra && ../node_modules/.bin/sst install \        # infra/.sst
  --config selfhost.config.ts --stage production
```

The `infra` form is the one CI uses (`.github/workflows/test.yml`, "SST config builds
from zero"). Generate the directories this way rather than copying them from another
checkout: `.sst/platform` is ~460MB and `infra/.sst` ~1.3GB, and both are version-pinned,
so a copy goes stale the moment a branch changes the SST version.

CI runs neither `check:all` nor `typecheck:infra`, so this gate is exercised only
locally — which is why the gap stayed invisible until a fresh worktree hit it.
`pnpm typecheck` itself works anywhere: turbo declares `typecheck: dependsOn ["^build"]`.
