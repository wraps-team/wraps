#!/usr/bin/env bash
# A checkout of current origin/main to read, for reviewers. The shared checkout's
# local main is often stale.
#
# Usage: ./scripts/review-checkout.sh
#
# Fetches, then creates or moves the detached worktree wraps.review-main beside
# the main tree to origin/main. The last line of stdout is its path. A non-zero
# exit means there is no fresh checkout, and no path is printed.
#
# It refuses a checkout with uncommitted changes or with a branch checked out,
# and never creates or moves a branch. No env files, database branch or install:
# it is for reading code, not running it.

set -euo pipefail

# The main tree is the first entry of the worktree list, as setup-worktree.sh finds it.
worktrees="$(git worktree list --porcelain)"
MAIN_TREE="$(sed -n '1s/^worktree //p' <<<"$worktrees")"
DIR="$(dirname "$MAIN_TREE")/wraps.review-main"

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

git fetch --quiet origin || fail "git fetch origin failed, so origin/main may be stale."

if [[ ! -e "$DIR" ]]; then
  git worktree add --quiet --detach "$DIR" origin/main >&2
else
  grep -qxF "worktree $DIR" <<<"$worktrees" ||
    fail "$DIR exists but is not a worktree of this repo."
  if branch="$(git -C "$DIR" symbolic-ref --quiet --short HEAD)"; then
    fail "$DIR has branch $branch checked out; it must stay detached."
  fi
  dirty="$(git -C "$DIR" status --porcelain --untracked-files=normal)"
  [[ -z "$dirty" ]] || fail "$DIR has uncommitted changes:
$dirty"
  git -C "$DIR" checkout --quiet --detach origin/main >&2
fi

echo "origin/main is at $(git -C "$DIR" rev-parse --short HEAD)"
echo "$DIR"
