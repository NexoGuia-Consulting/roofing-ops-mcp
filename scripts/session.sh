#!/usr/bin/env bash
# Prepare a checkout and optionally run a pnpm command in the same shell.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

# Codex Cloud restores these caches outside the checkout. Other machines
# can use their existing Corepack and pnpm settings.
if [[ -d /workspace/.cache/corepack ]]; then
  export COREPACK_HOME="${COREPACK_HOME:-/workspace/.cache/corepack}"
  export PATH="/workspace/.local/bin:$PATH"
  export NODE_USE_ENV_PROXY="${NODE_USE_ENV_PROXY:-1}"
  export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-/workspace/.config}"
fi
if [[ -d /workspace/.cache/pnpm-store ]]; then
  export npm_config_store_dir="${npm_config_store_dir:-/workspace/.cache/pnpm-store}"
fi
export WRANGLER_SEND_METRICS=false
export CLOUDFLARE_CF_FETCH_ENABLED=false

# Nested scripts such as "check" also call pnpm by name.
version=$(node -p 'require("./package.json").packageManager.split("@")[1]')
if [[ "$(pnpm --version 2>/dev/null || true)" != "$version" ]]; then
  if ! command -v corepack >/dev/null; then
    echo "This checkout needs pnpm $version or Corepack." >&2
    exit 1
  fi
  shims="${COREPACK_HOME:-$HOME/.cache/node/corepack}/bin"
  mkdir -p "$shims"
  if [[ ! -x "$shims/pnpm" ]]; then
    corepack enable --install-directory "$shims" pnpm
  fi
  export PATH="$shims:$PATH"
  if [[ "$(pnpm --version)" != "$version" ]]; then
    echo "Corepack did not select pnpm $version." >&2
    exit 1
  fi
fi

# Let pnpm skip installation on a matching checkout. A changed lockfile
# must take the full frozen path even if restored file timestamps are old.
options=(--frozen-lockfile --prefer-offline)
if [[ -x node_modules/.bin/vitest && -x node_modules/.bin/tsc ]] &&
   cmp -s pnpm-lock.yaml node_modules/.pnpm/lock.yaml; then
  options+=(--optimistic-repeat-install)
fi
pnpm install "${options[@]}" >&2
if (( $# )); then
  exec pnpm "$@"
fi
