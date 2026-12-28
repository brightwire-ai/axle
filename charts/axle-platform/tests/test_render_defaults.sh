#!/usr/bin/env bash
# Default values render, lint cleanly, and produce the expected object set.
source "$(dirname "$0")/lib.sh"
skip_without_helm

"${HELM}" lint "${CHART_DIR}" >/dev/null || fail "helm lint failed"
out=$(mktemp)
# shellcheck disable=SC2119  # render chart defaults; helm overrides are written at the call
render > "$out"

assert_eq "$(count_kind ValidatingAdmissionPolicy < "$out")" 8 "policy count"
assert_eq "$(count_kind ValidatingAdmissionPolicyBinding < "$out")" 8 "binding count"
assert_eq "$(count_kind Namespace < "$out")" 6 "namespace count (five created + argocd labelOnly)"
assert_eq "$(count_kind PriorityClass < "$out")" 1 "priorityclass count (axle-gateway)"
assert_eq "$(grep -c 'sync-options: Prune=false,Delete=false' "$out")" 1 "argocd namespace is a never-pruned partial manifest"
assert_grep '^  name: argocd$' "$out" "argocd namespace (labelOnly)"
assert_eq "$(count_kind NetworkPolicy < "$out")" 9 "networkpolicy count"

# Every binding except the namespace-labels one selects on the tenant label.
bindings=$(awk '/^kind: ValidatingAdmissionPolicyBinding$/,/^---/' "$out")
assert_eq "$(grep -c 'key: "axle.dev/tenant"' <<<"$bindings")" 7 "tenant namespaceSelector on bindings"
assert_grep 'validationActions:\n?' "$out" "validationActions"
assert_eq "$(grep -c '^    - Deny$' "$out")" 8 "Deny on every binding"

# Optional structural check when python3 + PyYAML exist.
if python3 -c 'import yaml' 2>/dev/null; then
  python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
for d in docs:
    if d["kind"] == "ValidatingAdmissionPolicy":
        for v in d["spec"].get("variables", []):
            assert isinstance(v["expression"], str), (d["metadata"]["name"], v["name"])
        for v in d["spec"]["validations"]:
            assert isinstance(v["expression"], str)
            assert "message" in v or "messageExpression" in v, d["metadata"]["name"]
        assert d["spec"]["failurePolicy"] == "Fail"
print("structure ok:", len(docs), "documents")
PY
fi
pass
