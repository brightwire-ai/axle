#!/usr/bin/env bash
# Feature toggles remove whole object groups; overrides flow into CEL.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)

render --set admission.enabled=false > "$out"
assert_eq "$(count_kind ValidatingAdmissionPolicy < "$out")" 0 "admission.enabled=false removes policies"

render --set platformNetwork.enabled=false > "$out"
assert_eq "$(count_kind NetworkPolicy < "$out")" 0 "platformNetwork.enabled=false removes network policies"

# Lists are replaced, not merged, by --set; use a values file for the override.
vals=$(mktemp); printf 'namespaces:\n  - name: argocd\n    create: true\n' > "$vals"
render -f "$vals" > "$out"
assert_grep '^  name: argocd$' "$out" "argocd namespace when create=true"
assert_eq "$(count_kind Namespace < "$out")" 1 "override replaces the namespace list"

# labelOnly: partial manifest (labels only, no common labels), never pruned or deleted.
printf 'namespaces:\n  - name: argocd\n    create: false\n    labelOnly: true\n    labels:\n      axle.dev/edge: "true"\n' > "$vals"
render -f "$vals" > "$out"
assert_eq "$(count_kind Namespace < "$out")" 1 "labelOnly renders the namespace"
assert_grep 'argocd.argoproj.io/sync-options: Prune=false,Delete=false' "$out" "labelOnly namespace is never pruned"
assert_not_grep 'pod-security.kubernetes.io' "$out" "labelOnly namespace carries no common labels"
assert_grep 'axle.dev/edge: "true"' "$out" "labelOnly namespace carries the edge label"

render --set tenant.sidecarServiceAccount=custom-sa --set admission.rbac.sidecarRoleName=custom-role > "$out"
assert_grep 's.name == "custom-sa"' "$out" "sidecar SA override reaches RoleBinding CEL"
assert_grep 'object.metadata.name == "custom-role"' "$out" "sidecar Role override reaches Role CEL"

render --set 'admission.validationActions={Audit,Warn}' > "$out"
assert_eq "$(grep -c '^    - Deny$' "$out")" 0 "no Deny when actions overridden"
assert_eq "$(grep -c '^    - Audit$' "$out")" 8 "Audit on every binding"

render --set 'platformNetwork.egress.extraCidrs[0].cidr=10.9.8.7/32' --set 'platformNetwork.egress.extraCidrs[0].ports={5432}' > "$out"
assert_grep 'cidr: 10.9.8.7/32' "$out" "extra egress CIDR"

# toTenantNamespaces[].namespaces: platform services that also reach a named non-tenant namespace
# (the hub's own module, card H01). The extra peer renders only when the list is set; the tenant
# label peer is always there.
vals=$(mktemp)
cat > "$vals" <<'YAML'
platformNetwork:
  egress:
    toTenantNamespaces:
      - name: mcp-planka-to-tenant-planka
        podSelector:
          app.kubernetes.io/name: mcp-planka
        ports: [1337]
      - name: mcp-crm-to-tenant-twenty
        podSelector:
          app.kubernetes.io/name: mcp-crm
        ports: [3000]
        namespaces: [hub]
YAML
render -f "$vals" > "$out"
python3 - "$out" <<'PY' || fail "toTenantNamespaces namespaces peer"
import sys, yaml
np = {d["metadata"]["name"]: d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "NetworkPolicy"}
def peers(name): return np[name]["spec"]["egress"][0]["to"]
a = peers("axle-egress-mcp-planka-to-tenant-planka")
assert a == [{"namespaceSelector": {"matchExpressions": [{"key": "axle.dev/tenant", "operator": "Exists"}]}}], a
b = peers("axle-egress-mcp-crm-to-tenant-twenty")
assert b[0] == a[0], "tenant peer first"
assert b[1:] == [{"namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "hub"}}}], b
assert np["axle-egress-mcp-crm-to-tenant-twenty"]["spec"]["egress"][0]["ports"] == [{"port": 3000, "protocol": "TCP"}]
print("toTenantNamespaces namespaces ok")
PY
rm -f "$vals"
pass
