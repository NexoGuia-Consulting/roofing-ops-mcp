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

pnpm_install_tmp=""
cleanup_pnpm_tmp() {
  if [[ -n "${pnpm_install_tmp}" ]]; then
    rm -rf "$pnpm_install_tmp"
    pnpm_install_tmp=""
  fi
}
trap cleanup_pnpm_tmp EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Nested scripts such as "check" also call pnpm by name.
version=$(node -p 'require("./package.json").packageManager.split("@")[1]')

pnpm_version() {
  pnpm --version 2>/dev/null || true
}

cached_pnpm_ready() {
  local dest="$1"
  [[ -x "$dest/node_modules/.bin/pnpm" ]] &&
    [[ "$("$dest/node_modules/.bin/pnpm" --version 2>/dev/null || true)" == "$version" ]]
}

install_pnpm_with_npm() {
  local cache_root dest tmp nested
  cache_root="$HOME/.cache/roofing-ops-mcp"
  dest="$cache_root/pnpm-$version"
  if [[ -e "$dest" ]]; then
    if cached_pnpm_ready "$dest"; then
      export PATH="$dest/node_modules/.bin:$PATH"
      return 0
    fi
    echo "The pnpm in $dest does not run. Delete that folder and run this again." >&2
    return 1
  fi
  mkdir -p "$cache_root"
  tmp=$(mktemp -d "$cache_root/pnpm-$version.XXXXXX")
  pnpm_install_tmp="$tmp"
  if ! command -v npm >/dev/null ||
     ! npm install --prefix "$tmp" --no-save --ignore-scripts --no-audit --no-fund "pnpm@$version" >/dev/null 2>&1 ||
     ! cached_pnpm_ready "$tmp"; then
    echo "Could not install pnpm $version with npm. Check that npm can reach its registry." >&2
    return 1
  fi
  if cached_pnpm_ready "$dest"; then
    rm -rf "$tmp"
  else
    mv "$tmp" "$dest" 2>/dev/null || true
    nested="$dest/${tmp##*/}"
    if [[ -e "$nested" ]]; then
      rm -rf "$nested"
    fi
    if [[ -e "$tmp" ]]; then
      rm -rf "$tmp"
    fi
  fi
  pnpm_install_tmp=""
  if ! cached_pnpm_ready "$dest"; then
    echo "Could not install pnpm $version with npm. Check that npm can reach its registry." >&2
    return 1
  fi
  export PATH="$dest/node_modules/.bin:$PATH"
}

if [[ "$(pnpm_version)" != "$version" ]]; then
  if command -v corepack >/dev/null; then
    shims="${COREPACK_HOME:-$HOME/.cache/node/corepack}/bin"
    if mkdir -p "$shims" 2>/dev/null; then
      if [[ ! -x "$shims/pnpm" ]]; then
        corepack enable --install-directory "$shims" pnpm >/dev/null 2>&1 || true
      fi
      export PATH="$shims:$PATH"
    fi
  fi
  if [[ "$(pnpm_version)" != "$version" ]]; then
    install_pnpm_with_npm
  fi
  if [[ "$(pnpm_version)" != "$version" ]]; then
    echo "This checkout needs pnpm $version." >&2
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
