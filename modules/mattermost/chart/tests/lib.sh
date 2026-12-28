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
