#!/usr/bin/env bash
# One entry point for every test of the tools in this directory.
#
#   tools/openclaw-patch-check/run-tests.sh
#
# Runs both suites, always both, and exits non-zero when either fails:
#   1. the Python unit tests (test_*.py): the anchor report, the census driver,
#      the content manifest that proves a check wrote nothing, and the
#      content-manifest checks in verify-worked.sh;
#   2. the node unit tests of the name-scoped patch helper
#      (worked/lib/named-patch.test.mjs) and the untrusted-snippet sandbox
#      (worked/lib/sandbox-eval.test.mjs).
#
# No network and no fetched OpenClaw package. Needs python3, and node with
# acorn: `npm ci --prefix tools/isolation` once, or ACORN_FROM=<a package.json
# whose node_modules holds acorn>. A missing tool is a failure, not a skip.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
failed=0

run() {
  local label="$1"; shift
  echo "[run-tests] $label"
  if "$@"; then
    echo "[run-tests] $label: ok"
  else
    echo "[run-tests] $label: FAILED (exit $?)" >&2
    failed=1
  fi
}

run "python unit tests" python3 -m unittest discover -s "$here" -p 'test_*.py'
run "node unit tests" node --test "$here/worked/lib/named-patch.test.mjs" "$here/worked/lib/sandbox-eval.test.mjs"

if [ "$failed" -ne 0 ]; then
  echo "[run-tests] FAILED" >&2
  exit 1
fi
echo "[run-tests] all suites passed"
