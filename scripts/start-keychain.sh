#!/usr/bin/env bash
set -euo pipefail

project_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
service_name="${JOBNIMBUS_KEYCHAIN_SERVICE:-roofing-ops-mcp-jobnimbus}"
node_binary="${OPS_MCP_NODE_BIN:-node}"

# Resolve Keychain account without requiring USER (unset under some isolated launches).
# Prefer an explicit override, then USER, then LOGNAME, then id -un.
account_name="${JOBNIMBUS_KEYCHAIN_ACCOUNT-}"
if [[ -z "${account_name}" ]]; then
  account_name="${USER-}"
fi
if [[ -z "${account_name}" ]]; then
  account_name="${LOGNAME-}"
fi
if [[ -z "${account_name}" ]] && command -v id >/dev/null 2>&1; then
  account_name="$(id -un 2>/dev/null || true)"
fi
if [[ -z "${account_name}" ]]; then
  printf '%s\n' "Unable to determine Keychain account. Set JOBNIMBUS_KEYCHAIN_ACCOUNT." >&2
  exit 1
fi

# When HOME is isolated (sandbox / MCP launch), security's default search list
# may miss the real login keychain. Resolve the real user's home and pass the
# login keychain path explicitly.
resolve_real_home() {
  local candidate=""
  # Explicit override for tests / unusual layouts.
  if [[ -n "${JOBNIMBUS_KEYCHAIN_HOME-}" ]]; then
    printf '%s\n' "${JOBNIMBUS_KEYCHAIN_HOME}"
    return 0
  fi

  # id -P: name:passwd:uid:gid:class:change:expire:gecos:home:shell
  if command -v id >/dev/null 2>&1; then
    candidate="$(id -P "${account_name}" 2>/dev/null | awk -F: '{print $9}' || true)"
    if [[ -n "${candidate}" && -d "${candidate}" ]]; then
      printf '%s\n' "${candidate}"
      return 0
    fi
  fi

  if command -v dscl >/dev/null 2>&1; then
    candidate="$(dscl . -read "/Users/${account_name}" NFSHomeDirectory 2>/dev/null \
      | awk '{print $2}' || true)"
    if [[ -n "${candidate}" && -d "${candidate}" ]]; then
      printf '%s\n' "${candidate}"
      return 0
    fi
  fi

  # Fall back to current HOME only if it looks like a real user home.
  if [[ -n "${HOME-}" && -d "${HOME}/Library/Keychains" ]]; then
    printf '%s\n' "${HOME}"
    return 0
  fi

  return 1
}

real_home="$(resolve_real_home || true)"
if [[ -z "${real_home}" ]]; then
  printf '%s\n' "Unable to resolve real user home for Keychain. Set JOBNIMBUS_KEYCHAIN_HOME." >&2
  exit 1
fi

login_keychain=""
for candidate in \
  "${real_home}/Library/Keychains/login.keychain-db" \
  "${real_home}/Library/Keychains/login.keychain"
do
  if [[ -f "${candidate}" ]]; then
    login_keychain="${candidate}"
    break
  fi
done

if [[ -z "${login_keychain}" ]]; then
  printf '%s\n' "Login keychain not found under ${real_home}/Library/Keychains." >&2
  exit 1
fi

# Credential stays in Keychain + process env for this run only. Never print the secret.
# Pass the login keychain path explicitly so isolated HOME still resolves correctly.
api_key="$(security find-generic-password \
  -s "${service_name}" \
  -a "${account_name}" \
  -w \
  "${login_keychain}")"

export JOBNIMBUS_API_KEY="${api_key}"
unset api_key
exec "${node_binary}" "${project_dir}/dist/index.js"
