#!/usr/bin/env bash
# Tenant External Secrets ServiceAccounts read only their named platform Secrets.
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

cat > "$tmp/values.yaml" <<'YAML'
mail:
  relay:
    cidrs: [203.0.113.9/32]
  fromDisplayName: Example
keycloak:
  realmBootstrap:
    tenantRealms:
      - example-plain
      - slug: alpha
        clients:
          - clientId: planka
            redirectUris: [https://boards.alpha.example.test/oidc-callback]
          - clientId: twenty
            redirectUris: [https://crm.alpha.example.test/oauth2/callback]
      - slug: beta
        clients:
          - clientId: planka
            redirectUris: [https://boards.beta.example.test/oidc-callback]
      - slug: gamma
        clients: []
YAML

check() {
  local mode="$1"
  python3 - "$tmp/out.yaml" "$mode" <<'PY'
import sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if isinstance(d, dict)]
mode = sys.argv[2]
mail = mode == "mail"

expected = {
    "alpha": ["tenant--alpha--keycloak-client-planka", "tenant--alpha--keycloak-client-twenty"],
    "beta": ["tenant--beta--keycloak-client-planka"],
}
if mail:
    expected["gamma"] = []
    for slug in expected:
        expected[slug].append(f"tenant--{slug}--mail")

def has(values, wanted):
    values = values or []
    return "*" in values or any(w in values for w in wanted)

roles, bindings = {}, {}
for d in docs:
    kind = d.get("kind")
    name = (d.get("metadata") or {}).get("name", "")
    if kind in ("Role", "ClusterRole"):
        for rule in d.get("rules") or []:
            if has(rule.get("apiGroups"), [""]) and has(rule.get("resources"), ["secrets"]):
                bad = set(rule.get("verbs") or []) & {"list", "watch", "*"}
                assert not bad, f"{kind}/{name} grants Secret {sorted(bad)}"
        if name.startswith("tenant-client-secrets-"):
            assert kind == "Role", (kind, name)
            assert name not in roles, f"duplicate {name}"
            roles[name] = d
    elif kind in ("RoleBinding", "ClusterRoleBinding"):
        if name.startswith("tenant-client-secrets-"):
            assert kind == "RoleBinding", (kind, name)
            bindings[name] = d

want = {f"tenant-client-secrets-{slug}" for slug in expected}
assert set(roles) == want, (mode, sorted(roles), sorted(want))
assert set(bindings) == want, (mode, sorted(bindings), sorted(want))

for slug, names in expected.items():
    name = f"tenant-client-secrets-{slug}"
    role, binding = roles[name], bindings[name]
    assert role["metadata"].get("namespace") == "platform", role["metadata"]
    assert role["rules"] == [{
        "apiGroups": [""],
        "resources": ["secrets"],
        "resourceNames": names,
        "verbs": ["get"],
    }], (mode, name, role["rules"])
    assert binding["metadata"].get("namespace") == "platform", binding["metadata"]
    assert binding["roleRef"] == {
        "apiGroup": "rbac.authorization.k8s.io", "kind": "Role", "name": name
    }, binding["roleRef"]
    assert binding["subjects"] == [{
        "kind": "ServiceAccount", "name": "external-secrets", "namespace": f"spoke-{slug}"
    }], binding["subjects"]

print(f"tenant Secret access is get-only on named Secrets ({mode})")
PY
}

render -f "$tmp/values.yaml" > "$tmp/out.yaml"
check no-mail || fail "tenant Secret access without mail hand-off"
render -f "$tmp/values.yaml" --set mail.enabled=true --set mail.tenantHandoff=false > "$tmp/out.yaml"
check mail-disabled-handoff || fail "tenant Secret access with mail hand-off disabled"
render -f "$tmp/values.yaml" --set mail.enabled=true --set mail.tenantHandoff=true > "$tmp/out.yaml"
check mail || fail "tenant Secret access with mail hand-off"
pass
