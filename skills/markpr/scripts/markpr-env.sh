#!/usr/bin/env bash
set -euo pipefail

# Silently load GITEA_URL / GITEA_TOKEN / MARKPR_URL without printing secrets.
load_env_file() {
  local f="$1"
  if [ -f "$f" ]; then
    set -a
    # shellcheck disable=SC1090
    source "$f"
    set +a
    return 0
  fi
  return 1
}

if [ -z "${GITEA_TOKEN:-}" ] || [ -z "${GITEA_URL:-}" ]; then
  if [ -n "${MARKPR_ENV_FILE:-}" ]; then
    load_env_file "$MARKPR_ENV_FILE" || true
  fi
fi

if [ -z "${GITEA_TOKEN:-}" ] || [ -z "${GITEA_URL:-}" ]; then
  load_env_file "$HOME/.credentials/gitea/markpr.env" \
    || load_env_file "$HOME/.config/markpr/env" \
    || true
fi

if command -v markpr >/dev/null 2>&1; then
  BIN="$(command -v markpr)"
elif [ -x "$HOME/.local/bin/markpr" ]; then
  BIN="$HOME/.local/bin/markpr"
else
  echo "error: markpr binary not found in PATH or ~/.local/bin/markpr" >&2
  exit 127
fi

exec "$BIN" "$@"
