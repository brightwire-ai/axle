#!/usr/bin/env bash
# Shared helpers for axle-spoke chart tests. Source, do not execute.
set -euo pipefail
CHART_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck disable=SC2034  # sourced chart tests read REPO_DIR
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

render() { "${HELM}" template test-release "${CHART_DIR}" "$@"; }

count_kind() { grep -c "^kind: $1\$" || true; }

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "PASS: $(basename "$0")"; }

assert_eq() { [ "$1" = "$2" ] || fail "$3 (expected '$2', got '$1')"; }
assert_grep() { grep -qE -- "$1" "$2" || fail "expected /$1/ in $3"; }
assert_not_grep() { ! grep -qE -- "$1" "$2" || fail "unexpected /$1/ in $3"; }

# Extract the openclaw.json document from a rendered ConfigMap into a file.
extract_base_config() {
  python3 - "$1" "$2" <<'PY'
import sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "ConfigMap" and d["metadata"]["name"] == "openclaw-base":
        open(sys.argv[2], "w").write(d["data"]["openclaw.json"]); break
else:
    sys.exit("openclaw-base ConfigMap not found")
PY
}
