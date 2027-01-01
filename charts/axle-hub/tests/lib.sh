#!/usr/bin/env bash
# Shared helpers for axle-hub chart tests. Source, do not execute.
set -euo pipefail
CHART_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_DIR="$(cd "${CHART_DIR}/../.." && pwd)"
HELM="${HELM:-$(command -v helm || true)}"
KUBECONFORM="${KUBECONFORM:-$(command -v kubeconform || true)}"
# shellcheck source=charts/tests/kubeconform.sh
. "${REPO_DIR}/charts/tests/kubeconform.sh"

skip_without_helm() {
  if [ -z "${HELM}" ] || ! "${HELM}" version --short >/dev/null 2>&1; then
    echo "SKIP: helm not installed (set HELM=/path/to/helm to run $(basename "$0"))"
    exit 0
  fi
}

# Minimal fleet-shaped values that satisfy `required` fields. Neutral names only.
render() {
  "${HELM}" template hub "${CHART_DIR}" \
    --set gcp.projectId=example-project \
    --set gcp.cluster.name=example-cluster \
    --set gcp.cluster.location=example-region \
    --set domain=example.test \
    "$@"
}

count_kind() { grep -c "^kind: $1\$" || true; }

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "PASS: $(basename "$0")"; }

assert_eq() { [ "$1" = "$2" ] || fail "$3 (expected '$2', got '$1')"; }
assert_grep() { grep -qE -- "$1" "$2" || fail "expected /$1/ in $3"; }
assert_not_grep() { ! grep -qE -- "$1" "$2" || fail "unexpected /$1/ in $3"; }
