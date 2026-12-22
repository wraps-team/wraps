#!/bin/sh
# Runs under zsh when it is installed, otherwise bash; the body is written for
# both. Re-exec happens before `set -euo pipefail`, which plain sh lacks.
if [ -z "${ZSH_VERSION:-}" ]; then
  if command -v zsh >/dev/null 2>&1; then exec zsh "$0" "$@"; fi
  # Not bash at all: re-exec into bash. Bash run as sh: just turn posix off.
  case "${BASH_VERSION:-}" in
    "") exec bash "$0" "$@" ;;
    *) set +o posix ;;
  esac
fi
# Setup a git worktree with env files, .claude context, and ai-notes.
# Uses symlinks so updates in any worktree are reflected everywhere.
#
# Usage: ./scripts/setup-worktree.sh <branch> [path]
#   branch: branch name to checkout (created if doesn't exist)
#   path:   worktree directory (default: ../wraps.<branch>)
#
# A branch that does not exist yet starts from origin/main, fetched first: the
# main tree's local main is often stale. It gets no upstream. An existing branch
# or worktree is used as it is, with no fetch.
#
# Idempotent, and safe to point at a directory that is ALREADY a worktree —
# agent skills (loom, sdlc, improve) create the worktree themselves and then
# call this to provision it. Nothing here deletes anything it did not create.
#
# Env:
#   WORKTREE_BASE=<ref>     start point for a new branch (default: origin/main),
#                           e.g. the parent branch of stacked work. If the fetch
#                           fails, only a local branch or tag is accepted.
#   WORKTREE_KEEP_CLAUDE=1  do not symlink .claude into the main tree. Agent
#                           skills set this because they own .claude/<ns>/<feature>
#                           inside the worktree; replacing .claude with a symlink
#                           would redirect their artifact writes into the main
#                           checkout and destroy the isolation they exist for.

set -euo pipefail

MAIN_TREE="$(git worktree list --porcelain | head -1 | sed 's/^worktree //')"
BRANCH="${1:?Usage: setup-worktree.sh <branch> [path]}"
WORKTREE="${2:-$(dirname "$MAIN_TREE")/wraps.${BRANCH}}"

# --- Create worktree ---
if [[ -d "$WORKTREE" ]]; then
  echo "Worktree already exists at $WORKTREE — provisioning it in place"
else
  if git show-ref --verify --quiet "refs/heads/$BRANCH" 2>/dev/null; then
    git worktree add "$WORKTREE" "$BRANCH"
  else
    BASE="${WORKTREE_BASE:-origin/main}"
    if ! git fetch --quiet origin; then
      full="$(git rev-parse --symbolic-full-name "$BASE" 2>/dev/null || true)"
      case "$full" in
        refs/heads/* | refs/tags/*)
          echo "WARNING: git fetch origin failed; using local $BASE" >&2
          ;;
        *)
          echo "ERROR: git fetch origin failed, so $BASE may be stale. Nothing was created." >&2
          echo "  Fix the fetch, or set WORKTREE_BASE to a local branch or tag." >&2
          exit 1
          ;;
      esac
    fi
    if ! base_sha="$(git rev-parse --verify --quiet "${BASE}^{commit}")"; then
      echo "ERROR: start point $BASE is not a commit. Nothing was created." >&2
      exit 1
    fi
    echo "Starting $BRANCH from $BASE ($(git rev-parse --short "$base_sha"))"
    # A SHA, not the ref name: the new branch must not track origin/main.
    git worktree add --no-track -b "$BRANCH" "$WORKTREE" "$base_sha"
  fi
  echo "Created worktree at $WORKTREE"
fi

# --- Symlink env files ---
# .env.test is the load-bearing one: scripts/test-db/resolve-branch.mjs reads
# NEON_API_KEY/NEON_PROJECT_ID from it to cut this worktree its own Neon test
# branch. Without it the resolver takes its silent fallback and the worktree
# runs tests against the SHARED test database, colliding with every other run.
ENV_FILES=(
  "apps/web/.env.local"
  "apps/web/.env.test"
  "apps/website/.env"
  "apps/website/.env.local"
)

linked=0
missing=()
for f in "${ENV_FILES[@]}"; do
  src="$MAIN_TREE/$f"
  dst="$WORKTREE/$f"
  if [[ ! -f "$src" ]]; then
    missing+=("$f")
    continue
  fi
  if [[ -e "$dst" ]]; then
    continue
  fi
  mkdir -p "$(dirname "$dst")"
  ln -s "$src" "$dst"
  linked=$(( linked + 1 ))
done
echo "Linked $linked env file(s)"

if (( ${#missing[@]} )); then
  echo "WARNING — absent from the main checkout, so NOT linked:"
  printf '  %s\n' "${missing[@]}"
fi

# apps/web/.env.test is not optional for anyone who will run tests here.
if [[ ! -e "$WORKTREE/apps/web/.env.test" ]]; then
  echo "WARNING — no apps/web/.env.test in this worktree."
  echo "  Tests will fall back to the SHARED Neon test database and can collide"
  echo "  with other worktrees on the fixed-ID fixtures (test-org-123 et al.)."
fi

# --- Symlink shared directories (.claude, ai-notes, notes) ---
SHARED_DIRS=(ai-notes notes)
if [[ "${WORKTREE_KEEP_CLAUDE:-0}" == "1" ]]; then
  echo "Keeping the worktree's own .claude (WORKTREE_KEEP_CLAUDE=1)"
else
  SHARED_DIRS=(.claude "${SHARED_DIRS[@]}")
fi

shared_linked=0
for d in "${SHARED_DIRS[@]}"; do
  src="$MAIN_TREE/$d"
  dst="$WORKTREE/$d"
  [[ -d "$src" ]] || continue
  [[ -L "$dst" ]] && continue   # already symlinked
  # Remove the git-created directory if present (worktree copies tracked files)
  [[ -d "$dst" ]] && rm -rf "$dst"
  ln -s "$src" "$dst"
  shared_linked=$(( shared_linked + 1 ))
done
echo "Linked $shared_linked shared dir(s)"

# --- Install dependencies ---
echo "Installing dependencies..."
(cd "$WORKTREE" && pnpm install --frozen-lockfile)

# --- Declare what this repo needs beyond install, and what it owes on teardown ---
# Agent skills read these two lines from stdout instead of rediscovering them.
# Keep the key= prefixes; they are the contract.
echo ""
echo "bootstrap=node_modules/.bin/sst install && (cd infra && ../node_modules/.bin/sst install --config selfhost.config.ts --stage production)"
echo "reclaim=node scripts/test-db/reap-branches.mjs"

echo ""
echo "Ready: $WORKTREE"
echo "  cd $WORKTREE"
echo ""
echo "  The bootstrap above is for running it by hand: pnpm typecheck:infra"
echo "  (and so pnpm check:all) runs it itself when the generated .sst/platform"
echo "  config.d.ts files are missing, so a fresh worktree needs no manual SST step."
echo ""
echo "  To tear this worktree down in one command (unlinks the shared dirs, restores"
echo "  .claude, removes the worktree, then runs the reclaim above):"
echo "    scripts/remove-worktree.sh $WORKTREE"
echo "  Before a rebase here, run it with --restore-only first; it prints the relink commands."
echo ""
echo "  If you remove the worktree some other way, run the reclaim above AFTER: it"
echo "  deletes the wt-* Neon branch this checkout owns. It finds orphans by the"
echo "  ABSENCE of the checkout, so running it first finds nothing and leaks the branch."
