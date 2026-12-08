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
# Runs sync-agent-secrets.ts against production. Dry run unless --apply.
# Requires AWS_PROFILE=wraps (the platform account customer roles trust).
# Reads the database URL once, refuses anything but the production endpoint,
# and never prints it. Arguments pass through to the script.
# Usage: AWS_PROFILE=wraps apps/api/scripts/sync-agent-secrets-prod.sh [--apply] [--org <id>] [--agent <id>]
set -euo pipefail
if [[ "${AWS_PROFILE:-}" != "wraps" ]]; then
  echo "ERROR: set AWS_PROFILE=wraps (the Wraps platform account)" >&2
  exit 2
fi
URL="$(env -u OP_SERVICE_ACCOUNT_TOKEN op read op://Wraps/web-production/DATABASE_URL)"
case "$URL" in *ep-damp-heart*) ;; *) echo "ERROR: URL is not the production endpoint" >&2; exit 1 ;; esac
DIR="$(cd "$(dirname "$0")" && pwd)"
export DATABASE_URL="$URL" AWS_REGION=us-east-1
exec bun "$DIR/sync-agent-secrets.ts" "$@"
