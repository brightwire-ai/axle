#!/usr/bin/env bash
# Shared helpers for module chart tests. Source, do not execute.
set -euo pipefail
CHART_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODULE_DIR="$(cd "${CHART_DIR}/.." && pwd)"
# shellcheck disable=SC2034  # sourced chart tests read REPO_DIR
REPO_DIR="$(cd "${MODULE_DIR}/../.." && pwd)"
HELM="${HELM:-$(command -v helm || true)}"
skip_without_helm() {
  if [ -z "${HELM}" ] || ! "${HELM}" version --short >/dev/null 2>&1; then
    echo "SKIP: helm not installed (set HELM=/path/to/helm to run $(basename "$0"))"; exit 0
  fi
}
render() { "${HELM}" template test-release "${CHART_DIR}" -f "${MODULE_DIR}/chart/tests/values-sample.yaml" "$@"; }
count_kind() { grep -c "^kind: $1\$" || true; }
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "PASS: $(basename "$0")"; }
assert_eq() { [ "$1" = "$2" ] || fail "$3 (expected '$2', got '$1')"; }
assert_grep() { grep -qE -- "$1" "$2" || fail "expected /$1/ in $3"; }
assert_not_grep() { ! grep -qE -- "$1" "$2" || fail "unexpected /$1/ in $3"; }

# Let the kernel reserve each fixture port. A random base plus offsets can collide
# with the client's own ephemeral sockets while later scenarios are starting.
# start_fake accepts environment assignments and returns the live port in P.
FAKE_PID=""; FAKE_LOG=""
start_fake() {
  FAKE_LOG=$(mktemp)
  env "$@" python3 "${CHART_DIR}/tests/fake_planka_sm.py" 0 >"$FAKE_LOG" 2>&1 &
  FAKE_PID=$!
  for _ in $(seq 1 300); do
    kill -0 "$FAKE_PID" 2>/dev/null || break
    P=$(sed -nE 's/^listening ([0-9]+)$/\1/p' "$FAKE_LOG")
    if [ -n "$P" ] && curl -fsS --max-time 1 "http://127.0.0.1:$P/__state" >/dev/null 2>&1; then return 0; fi
    sleep 0.1
  done
  cat "$FAKE_LOG" >&2
  rm -f "$FAKE_LOG"
  fail "fake server did not start"
}
stop_fake() {
  kill "$FAKE_PID" 2>/dev/null || true
  wait "$FAKE_PID" 2>/dev/null || true
  rm -f "$FAKE_LOG"
  FAKE_PID=""; FAKE_LOG=""
}
