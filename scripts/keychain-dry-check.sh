#!/usr/bin/env bash
# Dry-check Keychain path / account resolution without reading any password.
# Never uses `security … -w` against the real JobNimbus service.
set -euo pipefail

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
  printf '%s\n' "FAIL: unable to determine Keychain account" >&2
  exit 1
fi

resolve_real_home() {
  local candidate=""
  if [[ -n "${JOBNIMBUS_KEYCHAIN_HOME-}" ]]; then
    printf '%s\n' "${JOBNIMBUS_KEYCHAIN_HOME}"
    return 0
  fi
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
  if [[ -n "${HOME-}" && -d "${HOME}/Library/Keychains" ]]; then
    printf '%s\n' "${HOME}"
    return 0
  fi
  return 1
}

real_home="$(resolve_real_home || true)"
if [[ -z "${real_home}" ]]; then
  printf '%s\n' "FAIL: unable to resolve real home" >&2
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
  printf '%s\n' "FAIL: login keychain missing under ${real_home}" >&2
  exit 1
fi

# Isolated HOME must still resolve the real login keychain via id/dscl.
sandbox_home="$(mktemp -d "${TMPDIR:-/tmp}/roofing-ops-mcp-kc-XXXXXX")"
cleanup() { rm -rf "${sandbox_home}"; }
trap cleanup EXIT

isolated_home="$(HOME="${sandbox_home}" resolve_real_home || true)"
if [[ "${isolated_home}" != "${real_home}" ]]; then
  printf '%s\n' "FAIL: isolated HOME resolved '${isolated_home}' want '${real_home}'" >&2
  exit 1
fi

# Fake service must fail cleanly without dumping secrets (no -w).
set +e
fake_out="$(security find-generic-password \
  -s "roofing-ops-mcp-dry-check-missing-service" \
  -a "${account_name}" \
  "${login_keychain}" 2>&1)"
fake_status=$?
set -e
if [[ "${fake_status}" -eq 0 ]]; then
  printf '%s\n' "FAIL: fake service unexpectedly found" >&2
  exit 1
fi
# Refuse any accidental password dump patterns (should not happen without -w).
if printf '%s' "${fake_out}" | grep -Eqi '(^|[^a-z])password:|password="|password='; then
  printf '%s\n' "FAIL: unexpected password-like output from dry security probe" >&2
  exit 1
fi

printf '%s\n' "Keychain dry-check passed:"
printf '  account=%s\n' "${account_name}"
printf '  real_home=%s\n' "${real_home}"
printf '  login_keychain=%s\n' "${login_keychain}"
printf '  isolated_HOME_resolves_same=yes\n'
printf '  fake_service_lookup=clean_failure\n'
