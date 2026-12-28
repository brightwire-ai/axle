#!/usr/bin/env bash
# Hub deployment (card H01): the same chart renders into a non-tenant namespace from the platform
# ClusterSecretStore with a platform-- prefix, reads the realm-bootstrap client Secret directly and
# carries its own Cloud SQL egress. Defaults (test_render.sh) keep the tenant behaviour.
source "$(dirname "$0")/lib.sh"
skip_without_helm
render_hub() { "${HELM}" template test-release "${CHART_DIR}" -f "${CHART_DIR}/tests/values-hub.yaml" "$@"; }
"${HELM}" lint "${CHART_DIR}" -f "${CHART_DIR}/tests/values-hub.yaml" >/dev/null || fail "helm lint (hub values) failed"
out=$(mktemp); render_hub > "$out"
# Namespace: tenant.namespacePrefix "" + slug.
assert_eq "$(grep -c '^  namespace: hub$' "$out")" "$(grep -c '^  namespace: ' "$out")" "every object lands in namespace hub"
# Secrets: ClusterSecretStore, platform-- prefix, no hand-off store, no tenant-- name anywhere.
assert_eq "$(count_kind SecretStore < "$out")" 0 "no kubernetes-provider hand-off store in the hub"
assert_eq "$(count_kind ExternalSecret < "$out")" 2 "db and secrets only"
assert_eq "$(grep -c 'kind: ClusterSecretStore' "$out")" 2 "both ExternalSecrets reference the ClusterSecretStore"
assert_grep 'name: platform-store' "$out" "store name"
assert_grep 'key: platform--boards--PLANKA_DB_PASSWORD' "$out" "db password from the prefixed name"
assert_grep 'key: platform--boards--PLANKA_SECRET_KEY' "$out" "secret key from the prefixed name"
assert_grep 'key: platform--boards--PLANKA_ADMIN_PASSWORD' "$out" "admin password from the prefixed name"
assert_not_grep 'tenant--' "$out" "no tenant-- name in a hub render"
# SSO: hub realm issuer; client secret read from the realm-bootstrap Secret in this namespace.
assert_grep 'value: "https://auth.example.com/realms/hub"' "$out" "hub realm issuer"
python3 - "$out" <<'PY' || fail "OIDC client secret must come from keycloak-client-planka (same namespace)"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["OIDC_CLIENT_SECRET"]["valueFrom"]["secretKeyRef"] == {"name": "keycloak-client-planka", "key": "clientSecret"}, env["OIDC_CLIENT_SECRET"]
assert env["DATABASE_URL"]["value"] == "postgresql://planka_hub:$(PGPASSWORD)@10.0.0.5:5432/planka_hub?sslmode=no-verify", env["DATABASE_URL"]
assert dep["spec"]["template"]["spec"]["serviceAccountName"] == "module-planka", "the server keeps the module's own identity-less KSA"
jobs = {d["metadata"]["labels"]["axle.dev/hook"]: d["spec"]["template"]["spec"]["serviceAccountName"] for d in docs if d["kind"] == "Job"}
# module-tools hooks (bucket upload/download, gateway check) take the Workload Identity KSA; the
# migration runs Planka's own image against the database only and keeps the identity-less module KSA.
# human-admins talks to the Planka Service only and keeps the identity-less module KSA too.
# projects likewise.
assert jobs == {"backup": "gateway", "migrate": "module-planka", "verify": "gateway", "human-admins": "module-planka", "projects": "module-planka"}, jobs
# Hub admins: Planka roles from the hub admin group; the hook knows SSO owns the role.
assert env["OIDC_IGNORE_ROLES"]["value"] == "false" and env["OIDC_ADMIN_ROLES"]["value"] == "hub-admins", (env["OIDC_IGNORE_ROLES"], env["OIDC_ADMIN_ROLES"])
import json
cm = [d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "module-planka-human-admins"][0]
cfg = json.loads(cm["data"]["config.json"])
assert cfg["ssoRoles"] is True and cfg["ssoAdminRoles"] == "hub-admins", cfg
assert cfg["humans"] == [{"email": "admin@example.com"}] and cfg["managerPersonas"] == ["main"] and cfg["boardRole"] == "editor", cfg
ha = [d for d in docs if d["kind"] == "Job" and d["metadata"]["labels"]["axle.dev/hook"] == "human-admins"][0]
a = ha["metadata"]["annotations"]
assert a["argocd.argoproj.io/hook"] == "PostSync" and a["argocd.argoproj.io/sync-wave"] == "3", a
c = ha["spec"]["template"]["spec"]["containers"][0]
henv = {e["name"]: e for e in c["env"]}
assert henv["PLANKA_ADMIN_PASSWORD"]["valueFrom"]["secretKeyRef"]["name"] == "module-planka-secrets", henv["PLANKA_ADMIN_PASSWORD"]
assert ha["spec"]["template"]["spec"]["automountServiceAccountToken"] is False
assert ha["spec"]["template"]["metadata"]["labels"].get("axle.dev/module-hook") == "true", "hook pods must match the Planka ingress policy"
# Standing projects: wave 2, before human-admins (wave 3), so the admins manage them in the same sync.
pj = [d for d in docs if d["kind"] == "Job" and d["metadata"]["labels"]["axle.dev/hook"] == "projects"][0]
assert pj["metadata"]["annotations"]["argocd.argoproj.io/hook"] == "PostSync" and pj["metadata"]["annotations"]["argocd.argoproj.io/sync-wave"] == "2", pj["metadata"]["annotations"]
pcm = [d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "module-planka-projects"][0]
pcfg = json.loads(pcm["data"]["config.json"])
assert pcfg["projects"] == [{"name": n, "managers": ["main"], "renameFrom": []} for n in ("Axle platform", "Fleet rollout", "Hub operations")], pcfg
assert pcfg["boardRole"] == "editor" and pcfg["emailDomain"] == "boards.example.com", pcfg
assert pcm["data"]["projects.sh"].startswith("#!/usr/bin/env bash")
pc = pj["spec"]["template"]["spec"]
assert pc["automountServiceAccountToken"] is False and pc["containers"][0]["command"] == ["/bin/bash", "/scripts/projects.sh"]
assert pj["spec"]["template"]["metadata"]["labels"].get("axle.dev/module-hook") == "true", "hook pods must match the Planka ingress policy"
np = {d["metadata"]["name"]: d for d in docs if d["kind"] == "NetworkPolicy"}
sql = np["module-planka-cloudsql-egress"]
assert sql["spec"]["podSelector"]["matchLabels"] == {"axle.dev/cloudsql-client": "true"}, sql["spec"]["podSelector"]
assert sql["spec"]["egress"][0]["to"] == [{"ipBlock": {"cidr": "10.0.0.5/32"}}] and sql["spec"]["egress"][0]["ports"] == [{"port": 5432, "protocol": "TCP"}]
print("hub render ok")
PY
assert_eq "$(count_kind NetworkPolicy < "$out")" 4 "ingress, egress, hooks egress, cloudsql egress"
assert_grep '"boards.example.com"' "$out" "hub hostname"
assert_grep 'value: "?hub/modules/planka"?' "$out" "backup prefix"
# Tenant defaults are untouched: no Cloud SQL policy, SecretStore kind, tenant-- names, module KSA on hooks.
render > "$out"
assert_eq "$(count_kind NetworkPolicy < "$out")" 3 "tenant render keeps three policies"
assert_grep 'kind: SecretStore$' "$out" "tenant ExternalSecrets keep the namespaced SecretStore"
assert_not_grep 'kind: ClusterSecretStore' "$out" "tenant render never references a ClusterSecretStore"
assert_grep 'key: tenant--alpha--PLANKA_DB_PASSWORD' "$out" "tenant-- names by default"
assert_not_grep 'serviceAccountName: gateway' "$out" "tenant hooks run as the module KSA"
assert_not_grep 'module-planka-human-admins' "$out" "no human-admins hook by default"
assert_not_grep 'module-planka-projects' "$out" "no projects hook by default"
assert_grep 'name: OIDC_IGNORE_ROLES' "$out" "roles setting rendered"
grep -A1 'name: OIDC_IGNORE_ROLES' "$out" | grep -q 'value: "true"' || fail "tenant default keeps Planka roles local"
# Guard: a human without an e-mail cannot be matched.
! render_hub --set 'humanAdmins.humans[1].name=x' >/dev/null 2>&1 || fail "humanAdmins.humans entries need an email"
# Guards: projects need items with a name, no duplicate, persona ids as managers.
! render_hub --set-json 'projects.items=[]' >/dev/null 2>&1 || fail "projects.enabled needs items"
! render_hub --set-json 'projects.items=[{"managers":["main"]}]' >/dev/null 2>&1 || fail "projects.items entries need a name"
! render_hub --set-json 'projects.items=[{"name":"A"},{"name":"A"}]' >/dev/null 2>&1 || fail "projects.items names are unique"
! render_hub --set-json 'projects.items=[{"name":"A","managers":["Not_A_Persona"]}]' >/dev/null 2>&1 || fail "projects.items managers are persona ids"
render_hub --set-json 'projects.items=[{"name":"A"}]' > /dev/null || fail "an item without managers is valid"
# Guard: hubHandoff off without a handoffSecretName has nowhere to read the client secret from.
! render_hub --set sso.handoffSecretName= >/dev/null 2>&1 || fail "hubHandoff.enabled=false needs sso.handoffSecretName"
pass

# Platform mail in the hub (card C14): no hand-off store exists, so the relay values come straight
# from the platform ClusterSecretStore as platform--mail--<KEY>; the server still reads them by secretKeyRef only.
render_hub --set mail.enabled=true --set 'mail.relay.cidrs[0]=203.0.113.9/32' > "$out"
assert_eq "$(count_kind SecretStore < "$out")" 0 "mail in the hub renders no kubernetes-provider store"
assert_eq "$(count_kind ExternalSecret < "$out")" 3 "db, secrets, mail"
assert_not_grep 'tenant--' "$out" "no tenant-- name in a hub render with mail"
python3 - "$out" <<'PYH' || fail "hub mail render"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
es = [d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "module-planka-mail"][0]
assert es["spec"]["secretStoreRef"] == {"kind": "ClusterSecretStore", "name": "platform-store"}, es["spec"]["secretStoreRef"]
keys = {d["secretKey"]: d["remoteRef"] for d in es["spec"]["data"]}
assert set(keys) == {"SMTP_HOST", "SMTP_PORT", "SMTP_USERNAME", "SMTP_PASSWORD", "SMTP_FROM"}
assert all(r == {"key": f"platform--mail--{k}"} for k, r in keys.items()), keys
dep = [d for d in docs if d["kind"] == "Deployment"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["SMTP_PASSWORD"]["valueFrom"]["secretKeyRef"] == {"name": "module-planka-mail", "key": "SMTP_PASSWORD"}
assert env["SMTP_NAME"]["value"] == "boards.example.com"
eg = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "module-planka-egress"][0]
assert any(r["ports"] == [{"port": 587, "protocol": "TCP"}] and r["to"] == [{"ipBlock": {"cidr": "203.0.113.9/32"}}] for r in eg["spec"]["egress"]), eg["spec"]["egress"]
print("hub mail ok")
PYH
render_hub > "$out"; assert_not_grep 'SMTP_' "$out" "hub render without mail carries no SMTP"
pass

# Hub identities (plan C13/C15): the identities Job runs as the hook KSA (gateway -> hub-gateway@, the
# only hub identity that can write int--planka--hub--*), adopts the existing user of the chief of staff for persona main
# (identities.usernames) and never re-mints his key (identities.keepKeys: Planka 2.1 has one key per user).
render_hub --set identities.enabled=true --set secrets.projectId=example-project \
  --set-json 'identities.personas=["main","engineering","reviewer"]' \
  --set-json 'identities.usernames={"main":"chief"}' --set-json 'identities.keepKeys=["main"]' > "$out"
python3 - "$out" <<'PYI' || fail "hub identities render"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
job = [d for d in docs if d["kind"] == "Job" and d["metadata"]["labels"]["axle.dev/hook"] == "identities"][0]
assert job["spec"]["template"]["spec"]["serviceAccountName"] == "gateway", "identities runs as hooks.serviceAccountName"
env = {e["name"]: e.get("value") for e in job["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["SECRET_PREFIX"] == "int--planka--hub--" and env["TENANT_SLUG"] == "hub", env
cm = [d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "module-planka-identities"][0]
r = json.loads(cm["data"]["roster.json"])
assert r["personas"] == ["main", "engineering", "reviewer", "coding-agent"], r["personas"]
assert r["usernames"] == {"main": "chief"} and r["keepKeys"] == ["main"], r
print("hub identities ok")
PYI
render > "$out"
python3 - "$out" <<'PYI' || fail "tenant identities default"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
assert not [d for d in docs if d["kind"] == "Job" and d["metadata"]["labels"].get("axle.dev/hook") == "identities"]
PYI
render --set identities.enabled=true --set secrets.projectId=example-project --set 'identities.personas[0]=main' > "$out"
python3 - "$out" <<'PYI' || fail "tenant identities keep the module KSA and empty maps"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
job = [d for d in docs if d["kind"] == "Job" and d["metadata"]["labels"]["axle.dev/hook"] == "identities"][0]
assert job["spec"]["template"]["spec"]["serviceAccountName"] == "module-planka"
cm = [d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "module-planka-identities"][0]
r = json.loads(cm["data"]["roster.json"]); assert r["usernames"] == {} and r["keepKeys"] == [], r
PYI
# Guards: map entries must name roster personas; usernames must be Planka usernames.
! render_hub --set identities.enabled=true --set secrets.projectId=example-project --set 'identities.personas[0]=main' \
  --set-json 'identities.usernames={"ghost":"chief"}' >/dev/null 2>&1 || fail "identities.usernames accepted a persona outside the roster"
! render_hub --set identities.enabled=true --set secrets.projectId=example-project --set 'identities.personas[0]=main' \
  --set-json 'identities.usernames={"main":"not a user"}' >/dev/null 2>&1 || fail "identities.usernames accepted an invalid Planka username"
! render_hub --set identities.enabled=true --set secrets.projectId=example-project --set 'identities.personas[0]=main' \
  --set-json 'identities.keepKeys=["ghost"]' >/dev/null 2>&1 || fail "identities.keepKeys accepted a persona outside the roster"
render_hub --set identities.enabled=true --set secrets.projectId=example-project --set 'identities.personas[0]=main' \
  --set-json 'identities.usernames={"main":"chief.m_1"}' >/dev/null || fail "a Planka username with . and _ is valid"
pass
