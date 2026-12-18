#!/usr/bin/env bash
# Test stand-in for scripts/start-keychain.sh (tests/evals-live.test.ts): starts
# the stdio server from source with a mock key and the caller's environment
# (the tier L settings), so the test lists what that server registers.
set -euo pipefail
project_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export JOBNIMBUS_API_KEY="mock-live-eval-key-never-used"
cd "${project_dir}"
exec node --import tsx src/index.ts
