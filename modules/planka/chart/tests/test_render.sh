#!/usr/bin/env bash
# Object set, lifecycle states and admission contracts for module-planka.
source "$(dirname "$0")/lib.sh"
skip_without_helm
"${HELM}" lint "${CHART_DIR}" -f "${MODULE_DIR}/chart/tests/values-sample.yaml" >/dev/null || fail "helm lint failed"
out=$(mktemp); render > "$out"
assert_eq "$(count_kind Deployment < "$out")" 1 "planka Deployment"
assert_eq "$(count_kind Job < "$out")" 3 "backup, migrate, verify hooks"
assert_eq "$(count_kind ExternalSecret < "$out")" 3 "db, secrets, oidc hand-off"
assert_eq "$(count_kind SecretStore < "$out")" 1 "hub hand-off store"
assert_eq "$(count_kind HTTPRoute < "$out")" 1 "route"
assert_eq "$(count_kind HealthCheckPolicy < "$out")" 1 "health check"
assert_eq "$(count_kind NetworkPolicy < "$out")" 3 "ingress, egress, hooks egress"
assert_eq "$(count_kind PersistentVolumeClaim < "$out")" 1 "data PVC"
assert_not_grep 'argocd.argoproj.io/hook: PreSync' "$out" "no PreSync hooks (first install has no identity or Secret yet)"
python3 - "$out" <<'PY0' || fail "backup hook must be a Sync hook in wave -3 before restore/migrate"
import sys, yaml
jobs = {d["metadata"]["labels"]["axle.dev/hook"]: d["metadata"]["annotations"] for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Job"}
assert jobs["backup"]["argocd.argoproj.io/hook"] == "Sync" and jobs["backup"]["argocd.argoproj.io/sync-wave"] == "-3", jobs["backup"]
assert jobs["migrate"]["argocd.argoproj.io/sync-wave"] == "-1" and jobs["verify"]["argocd.argoproj.io/hook"] == "PostSync"
PY0
assert_grep 'argocd.argoproj.io/hook: PostSync' "$out" "PostSync verify"
assert_grep 'argocd.argoproj.io/sync-wave: "-1"' "$out" "migration wave before rollout"
assert_grep 'hostnames:\s*$' "$out" "route hostnames"
assert_grep '"boards.alpha.spokes.example.com"' "$out" "default hostname prefix.tenant"
assert_grep 'value: "https://auth.example.com/realms/client-alpha"' "$out" "issuer derived from platform.keycloak.url and slug"
assert_grep 'key: tenant--alpha--PLANKA_DB_PASSWORD' "$out" "db password remoteRef"
assert_grep 'key: tenant--alpha--keycloak-client-planka' "$out" "hand-off Secret name"
assert_grep 'remoteNamespace: platform' "$out" "hand-off store reads the hub namespace"
assert_grep 'PGDATABASE\s*$' "$out" "db env"
assert_grep 'value: "planka_alpha"' "$out" "database name planka_<slug>"
assert_grep 'value: "?alpha/modules/planka"?' "$out" "backup prefix"
assert_grep 'value: "?example-alpha-backups"?' "$out" "backup bucket from sidecar.backupBucket"
assert_grep 'argocd.argoproj.io/sync-options: Prune=false' "$out" "PVC never pruned"
assert_not_grep 'tenant--[a-z]+--[A-Z_]+: ' "$out" "no secret-looking literal"
# Admission contracts: digest images, limits, no SA token, non-root, read-only hooks.
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
pods = []
for d in docs:
    if d["kind"] in ("Deployment", "Job"):
        pods.append((d["kind"] + "/" + d["metadata"]["name"], d["spec"]["template"]["spec"]))
assert pods, "no workloads"
for name, p in pods:
    assert p.get("automountServiceAccountToken") is False, name
    assert p["serviceAccountName"] == "module-planka", name
    assert not any("projected" in v for v in p.get("volumes", [])), name
    for c in p["containers"]:
        assert "@sha256:" in c["image"], (name, c["image"])
        assert {"cpu", "memory"} <= set(c["resources"]["limits"]), (name, c["name"])
        sc = c["securityContext"]
        assert sc["runAsNonRoot"] and not sc["allowPrivilegeEscalation"] and sc["capabilities"]["drop"] == ["ALL"], (name, c["name"])
        assert sc["readOnlyRootFilesystem"] is True, (name, c["name"])
dep = [d for d in docs if d["kind"] == "Deployment"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["DATABASE_URL"]["value"] == "postgresql://planka_alpha:$(PGPASSWORD)@10.0.0.5:5432/planka_alpha?sslmode=no-verify", env["DATABASE_URL"]
assert env["PGSSLMODE"]["value"] == "no-verify", "Sails datastore needs node-postgres PGSSLMODE=no-verify"
hooks = [d for d in docs if d["kind"] == "Job" and d["metadata"]["labels"]["axle.dev/hook"] == "backup"][0]
assert {e["name"]: e.get("value") for e in hooks["spec"]["template"]["spec"]["containers"][0]["env"]}["PGSSLMODE"] == "require", "libpq hooks keep require"
assert env["OIDC_CLIENT_SECRET"]["valueFrom"]["secretKeyRef"] == {"name": "module-planka-oidc", "key": "clientSecret"}
assert env["OUTGOING_BLOCKED_HOSTS"]["value"] == ""
assert env["OIDC_IGNORE_USERNAME"]["value"] == "true", "brokered IdP users have username = email, which Planka rejects"
print("admission contracts ok")
PY
# Disabled: replicas 0, no hooks, no route, data kept.
render --set module.enabled=false > "$out"
assert_grep 'replicas: 0' "$out" "disabled scales to zero"
assert_eq "$(count_kind Job < "$out")" 0 "no hooks while disabled"
assert_eq "$(count_kind HTTPRoute < "$out")" 0 "no route while disabled"
assert_eq "$(count_kind PersistentVolumeClaim < "$out")" 1 "PVC kept"
assert_eq "$(count_kind ExternalSecret < "$out")" 3 "secrets kept"
# Uninstall guard.
! render --set module.state=uninstall >/dev/null 2>&1 || fail "uninstall without retainDataUntil must fail"
render --set module.state=uninstall --set module.retainDataUntil=2027-01-31 > "$out"
assert_eq "$(count_kind Deployment < "$out")" 0 "no workload after uninstall"
assert_eq "$(count_kind PersistentVolumeClaim < "$out")" 1 "PVC retained"
assert_grep 'retainDataUntil: "2027-01-31"' "$out" "retention marker"
# Drill switch and restore hook.
render --set verify.forceFail=true > "$out"; assert_grep 'name: VERIFY_FORCE_FAIL\s*$' "$out" "force fail env"
grep -A1 'name: VERIFY_FORCE_FAIL' "$out" | grep -q 'value: "true"' || fail "forceFail not propagated"
render --set restore.fromObject=gs://example-alpha-backups/alpha/modules/planka/x.sql.gz > "$out"
assert_eq "$(count_kind Job < "$out")" 4 "restore hook rendered"
assert_grep 'argocd.argoproj.io/sync-wave: "-2"' "$out" "restore before migration"
# Regulated profile schedules onto the sandboxed pool.
render --set tenant.profile=regulated > "$out"; assert_grep 'runtimeClassName: gvisor' "$out" "gvisor"
# Missing database host fails loudly.
! render --set database.host= >/dev/null 2>&1 || fail "database.host must be required"
pass

# restore.fromObject stamps the Deployment so Argo sees a diff and runs the restore hook (hooks are not diffed).
out2=$(mktemp); render --set restore.fromObject=gs://example-backups/x/modules/planka/legacy-1.sql.gz > "$out2"
assert_eq "$(count_kind Job < "$out2")" "$(( $(count_kind Job < "$out") + 1 ))" "restore hook rendered with restore.fromObject"
grep -q 'axle.dev/restore-from: "gs://example-backups/x/modules/planka/legacy-1.sql.gz"' "$out2" || fail "Deployment lacks the axle.dev/restore-from annotation"
grep -q 'axle.dev/restore-from' "$out" && fail "restore-from annotation rendered without restore.fromObject"
rm -f "$out2"
# Spoke values.yaml is loaded unchanged: spoke-chart keys under profiles.<p>.resources must not reach the containers.
render --set profiles.standard.resources.gateway.requests.memory=2Gi > "$out"
assert_not_grep '^\s*gateway:\s*$' "$out" "profile resources copied wholesale (only requests/limits belong in container resources)"
pass

# Platform mail (docs/runbooks/platform-mail.md, card C14): off by default, nothing renders.
render > "$out"
assert_not_grep 'SMTP_' "$out" "no SMTP env or Secret while mail is off"
assert_not_grep 'port: 587' "$out" "no relay egress while mail is off"
assert_eq "$(count_kind ExternalSecret < "$out")" 3 "no mail hand-off secret while mail is off"
# Enabled: hand-off ExternalSecret through module-planka-hub, SMTP_* on the server from secretKeyRef only, relay egress.
render --set mail.enabled=true --set 'mail.relay.cidrs[0]=203.0.113.9/32' --set 'mail.relay.cidrs[1]=203.0.113.10/32' > "$out"
assert_eq "$(count_kind ExternalSecret < "$out")" 4 "mail hand-off secret when enabled"
assert_eq "$(count_kind NetworkPolicy < "$out")" 3 "relay rule lives inside module-planka-egress"
assert_grep 'key: tenant--alpha--mail' "$out" "mail hand-off Secret name"
python3 - "$out" <<'PYM' || fail "mail env/secret/egress"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
for k, key in {"SMTP_HOST": "SMTP_HOST", "SMTP_PORT": "SMTP_PORT", "SMTP_USER": "SMTP_USERNAME", "SMTP_PASSWORD": "SMTP_PASSWORD", "SMTP_FROM": "SMTP_FROM"}.items():
    assert env[k]["valueFrom"]["secretKeyRef"] == {"name": "module-planka-mail", "key": key}, (k, env[k])
    assert "value" not in env[k], (k, "relay values come from the Secret only")
assert env["SMTP_SECURE"]["value"] == "false", "STARTTLS on the submission port"
assert env["SMTP_NAME"]["value"] == "boards.alpha.spokes.example.com", env["SMTP_NAME"]
assert "SMTP_TLS_REJECT_UNAUTHORIZED" not in env, "never weaken TLS verification"
es = [d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "module-planka-mail"][0]
assert es["spec"]["secretStoreRef"] == {"kind": "SecretStore", "name": "module-planka-hub"}, es["spec"]["secretStoreRef"]
assert es["spec"]["target"]["name"] == "module-planka-mail"
assert {d["secretKey"] for d in es["spec"]["data"]} == {"SMTP_HOST", "SMTP_PORT", "SMTP_USERNAME", "SMTP_PASSWORD", "SMTP_FROM"}
assert all(d["remoteRef"]["key"] == "tenant--alpha--mail" and d["remoteRef"]["property"] == d["secretKey"] for d in es["spec"]["data"]), es["spec"]["data"]
eg = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "module-planka-egress"][0]
assert eg["spec"]["podSelector"]["matchLabels"]["axle.dev/component"] == "planka", "relay rule is pod-scoped to the server"
relay = [r for r in eg["spec"]["egress"] if r["ports"] == [{"port": 587, "protocol": "TCP"}]]
assert len(relay) == 1 and relay[0]["to"] == [{"ipBlock": {"cidr": "203.0.113.9/32"}}, {"ipBlock": {"cidr": "203.0.113.10/32"}}], eg["spec"]["egress"]
assert len(eg["spec"]["egress"]) == 2, "keycloak + relay only"
hooks = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "module-planka-hooks-egress"][0]
assert not any(r.get("ports") == [{"port": 587, "protocol": "TCP"}] for r in hooks["spec"]["egress"]), "hooks never reach the relay"
print("mail ok")
PYM
# Per-tenant from override comes from the tenant store; relay without addresses renders no rule.
render --set mail.enabled=true --set mail.fromKey=SMTP_FROM > "$out"
assert_grep 'key: tenant--alpha--SMTP_FROM' "$out" "per-tenant from override from the tenant store"
assert_not_grep 'port: 587' "$out" "no relay rule without mail.relay.cidrs"
# SSO off and mail on: the egress policy carries the relay rule alone (no empty-list fallback).
render --set sso.enabled=false --set mail.enabled=true --set 'mail.relay.cidrs[0]=203.0.113.9/32' > "$out"
python3 - "$out" <<'PYE' || fail "egress with sso off and mail on"
import sys, yaml
eg = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "module-planka-egress"][0]
assert eg["spec"]["egress"] == [{"to": [{"ipBlock": {"cidr": "203.0.113.9/32"}}], "ports": [{"port": 587, "protocol": "TCP"}]}], eg["spec"]["egress"]
PYE
render --set sso.enabled=false > "$out"
python3 - "$out" <<'PYE' || fail "egress with sso off and mail off must be an empty list"
import sys, yaml
eg = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "module-planka-egress"][0]
assert eg["spec"]["egress"] == [], eg["spec"]["egress"]
PYE
pass

# Identities hook (card C15): off by default; on, a PostSync Job after verify with the roster ConfigMap.
render > "$out"
assert_not_grep 'module-planka-identities' "$out" "no identities hook by default"
! render --set identities.enabled=true --set 'identities.personas[0]=default' >/dev/null 2>&1 || fail "identities.enabled needs secrets.projectId"
render --set identities.enabled=true --set 'identities.personas[0]=default' --set 'identities.personas[1]=main' --set secrets.projectId=example-project > "$out"
assert_eq "$(count_kind Job < "$out")" 4 "identities Job rendered"
assert_eq "$(count_kind ConfigMap < "$out")" 2 "hooks + identities ConfigMaps"
assert_not_grep 'tenant--[a-z]+--[A-Z_]+: ' "$out" "no secret-looking literal with identities"
python3 - "$out" <<'PYI' || fail "identities hook render"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
job = [d for d in docs if d["kind"] == "Job" and d["metadata"]["name"] == "module-planka-identities"][0]
a = job["metadata"]["annotations"]
assert a["argocd.argoproj.io/hook"] == "PostSync" and a["argocd.argoproj.io/sync-wave"] == "1" and a["argocd.argoproj.io/hook-delete-policy"] == "BeforeHookCreation", a
assert job["metadata"]["labels"]["axle.dev/hook"] == "identities"
p = job["spec"]["template"]["spec"]
assert p["serviceAccountName"] == "module-planka" and p.get("automountServiceAccountToken") is False
assert job["spec"]["template"]["metadata"]["labels"]["axle.dev/module-hook"] == "true", "hook labels (hooks egress policy)"
c = p["containers"][0]
assert "@sha256:" in c["image"] and c["command"] == ["/bin/bash", "/scripts/identities.sh"], c["command"]
assert {"cpu", "memory"} <= set(c["resources"]["limits"])
sc = c["securityContext"]; assert sc["readOnlyRootFilesystem"] is True and sc["runAsNonRoot"] and sc["capabilities"]["drop"] == ["ALL"]
env = {e["name"]: e for e in c["env"]}
assert env["PLANKA_ADMIN_PASSWORD"]["valueFrom"]["secretKeyRef"] == {"name": "module-planka-secrets", "key": "PLANKA_ADMIN_PASSWORD"}
assert env["PLANKA_ADMIN_EMAIL"]["value"] == "axle-admin@boards.alpha.spokes.example.com"
assert env["PLANKA_URL"]["value"] == "http://planka.spoke-alpha.svc.cluster.local:1337"
assert env["SECRETS_PROJECT_ID"]["value"] == "example-project" and env["TENANT_SLUG"]["value"] == "alpha"
assert env["SECRET_PREFIX"]["value"] == "int--planka--alpha--" and env["ROSTER_FILE"]["value"] == "/config/roster.json"
assert env["IDENTITIES_ROTATE"]["value"] == "false"
mounts = {m["name"]: m for m in c["volumeMounts"]}
assert mounts["scripts"]["mountPath"] == "/scripts" and mounts["scripts"]["readOnly"] and mounts["config"]["mountPath"] == "/config"
vols = {v["name"]: v for v in p["volumes"]}
assert vols["scripts"]["configMap"]["name"] == "module-planka-identities" and vols["config"]["configMap"]["name"] == "module-planka-identities"
cm = [d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "module-planka-identities"][0]
assert cm["data"]["identities.sh"].startswith("#!/usr/bin/env bash")
r = json.loads(cm["data"]["roster.json"])
assert r["personas"] == ["default", "main", "coding-agent"], r["personas"]
assert r["emailDomain"] == "boards.alpha.spokes.example.com" and r["seedTemplates"] is True
assert [len(b["lists"]) for b in r["templates"]["boards"]] == [7, 5], r["templates"]["boards"]
assert r["templates"]["boards"][0]["lists"] == ["Backlog", "In Progress", "QA", "Question", "Blockers", "Admin Review", "Done"]
assert r["templates"]["boards"][1]["lists"] == ["Backlog", "This Week", "In Progress", "Review", "Published"]
names = [l["name"] for l in r["templates"]["labels"]]
assert names == ["epic", "planning", "lane:persona", "lane:coder", "tier:budget", "tier:premium", "artifact:doc", "artifact:deck", "artifact:page", "artifact:dashboard", "artifact:dataset", "artifact:code", "risk:R0", "risk:R1", "risk:R2", "needs-human", "over-estimate", "stalled", "residual", "retro"], names
assert len({l["color"] for l in r["templates"]["labels"]}) == 20, "distinct colours"
print("identities hook ok")
PYI
# Disabled module: no identities hook either; templates can be turned off.
render --set identities.enabled=true --set secrets.projectId=example-project --set module.enabled=false > "$out"
assert_not_grep 'module-planka-identities' "$out" "no identities hook while disabled"
render --set identities.enabled=true --set secrets.projectId=example-project --set identities.seedTemplates=false > "$out"
grep -q '"seedTemplates": false' "$out" || fail "seedTemplates=false not rendered"
pass

# Standing projects hook: off by default; on, a PostSync Job in wave 2 with the item list, before human-admins.
render > "$out"
assert_not_grep 'module-planka-projects' "$out" "no projects hook by default"
render --set projects.enabled=true \
  --set-json 'projects.items=[{"name":"Marketing","managers":["sophia-marketing"]},{"name":"Cross-department","managers":["main"]}]' \
  --set humanAdmins.enabled=true --set 'humanAdmins.humans[0].email=owner@example.com' > "$out"
python3 - "$out" <<'PYP' || fail "projects hook render"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
jobs = {d["metadata"]["labels"]["axle.dev/hook"]: d for d in docs if d["kind"] == "Job"}
w = {k: int(v["metadata"]["annotations"]["argocd.argoproj.io/sync-wave"]) for k, v in jobs.items() if k in ("projects", "human-admins")}
assert w == {"projects": 2, "human-admins": 3}, w
p = jobs["projects"]["spec"]["template"]["spec"]
assert p["serviceAccountName"] == "module-planka" and p["automountServiceAccountToken"] is False
env = {e["name"]: e for e in p["containers"][0]["env"]}
assert env["PLANKA_URL"]["value"] == "http://planka.spoke-alpha.svc.cluster.local:1337" and env["CONFIG_FILE"]["value"] == "/config/config.json"
assert env["PLANKA_ADMIN_PASSWORD"]["valueFrom"]["secretKeyRef"] == {"name": "module-planka-secrets", "key": "PLANKA_ADMIN_PASSWORD"}
cm = [d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "module-planka-projects"][0]
cfg = json.loads(cm["data"]["config.json"])
assert cfg == {"projects": [{"name": "Marketing", "managers": ["sophia-marketing"], "renameFrom": []}, {"name": "Cross-department", "managers": ["main"], "renameFrom": []}],
               "privateProjects": [], "boardRole": "editor", "emailDomain": "boards.alpha.spokes.example.com"}, cfg
assert "SECRETS_PROJECT_ID" not in env and "TENANT_SLUG" not in env, "no Secret Manager wiring without private items"
ha = json.loads([d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "module-planka-human-admins"][0]["data"]["config.json"])
assert ha["privateProjects"] == [], ha
print("projects hook ok")
PYP
render --set projects.enabled=true --set-json 'projects.items=[{"name":"Marketing"}]' --set module.enabled=false > "$out"
assert_not_grep 'module-planka-projects' "$out" "no projects hook while disabled"
# Private items: owner persona (in identities.personas), humans by e-mail, Secret Manager wiring, and
# the explicit human-admins exclusion list.
PRIV='[{"name":"Marketing","managers":["sophia-marketing"]},{"name":"Coaching — Owner","private":true,"owner":"coach-one","humans":["owner@example.com"]},{"name":"Coaching — Second","private":true,"owner":"coach-two","humans":["second@example.com"],"humanRole":"viewer"}]'
ID=(--set identities.enabled=true --set secrets.projectId=example-project --set 'identities.personas={main,sophia-marketing,coach-one,coach-two}')
render --set projects.enabled=true --set-json "projects.items=$PRIV" "${ID[@]}" \
  --set humanAdmins.enabled=true --set 'humanAdmins.humans[0].email=owner@example.com' --set 'humanAdmins.managerPersonas={main}' > "$out"
python3 - "$out" <<'PYQ' || fail "private projects render"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cfg = json.loads([d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "module-planka-projects"][0]["data"]["config.json"])
assert cfg["projects"] == [{"name": "Marketing", "managers": ["sophia-marketing"], "renameFrom": []}], cfg["projects"]
assert cfg["privateProjects"] == [
    {"name": "Coaching — Owner", "owner": "coach-one", "humans": ["owner@example.com"], "humanRole": "editor"},
    {"name": "Coaching — Second", "owner": "coach-two", "humans": ["second@example.com"], "humanRole": "viewer"}], cfg["privateProjects"]
job = [d for d in docs if d["kind"] == "Job" and d["metadata"]["labels"]["axle.dev/hook"] == "projects"][0]
env = {e["name"]: e.get("value") for e in job["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["SECRETS_PROJECT_ID"] == "example-project" and env["TENANT_SLUG"] == "alpha" and env["SECRET_PREFIX"] == "int--planka--alpha--", env
assert job["spec"]["template"]["spec"]["serviceAccountName"] == "module-planka", "module KSA (Workload Identity on a spoke)"
ha = json.loads([d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "module-planka-human-admins"][0]["data"]["config.json"])
assert ha["privateProjects"] == ["Coaching — Owner", "Coaching — Second"], ha["privateProjects"]
print("private projects render ok")
PYQ
bad() { ! render --set projects.enabled=true --set-json "projects.items=$1" "${@:2}" >/dev/null 2>&1 || fail "$1 must not render"; }
bad '[{"name":"C","private":true,"owner":"coach-one"}]' --set secrets.projectId=example-project --set 'identities.personas={coach-one}'     # identities off
bad '[{"name":"C","private":true,"owner":"coach-one"}]' --set identities.enabled=true --set 'identities.personas={coach-one}'           # no secrets.projectId
bad '[{"name":"C","private":true,"owner":"stranger"}]' "${ID[@]}"                                                                       # owner not a persona
bad '[{"name":"C","private":true}]' "${ID[@]}"                                                                                           # no owner
bad '[{"name":"C","private":true,"owner":"coach-one","managers":["main"]}]' "${ID[@]}"                                                  # managers on private
bad '[{"name":"C","private":true,"owner":"coach-one","humans":["not-an-email"]}]' "${ID[@]}"
bad '[{"name":"C","private":true,"owner":"coach-one","humanRole":"owner"}]' "${ID[@]}"
bad '[{"name":"C","owner":"coach-one"}]' "${ID[@]}"                                                                                     # owner without private
bad '[{"name":"C","managers":["main"]},{"name":"C","private":true,"owner":"coach-one"}]' "${ID[@]}"                                     # shared/private name clash
# renameFrom: rendered on shared items; never equal to an item name, never twice, never on a private item.
render --set projects.enabled=true --set-json 'projects.items=[{"name":"Sales","managers":["main"],"renameFrom":["Sales RevOps"]},{"name":"Delivery","renameFrom":["Delivery Ops"]}]' > "$out"
python3 - "$out" <<'PYR' || fail "renameFrom render"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cfg = json.loads([d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "module-planka-projects"][0]["data"]["config.json"])
assert cfg["projects"] == [{"name": "Sales", "managers": ["main"], "renameFrom": ["Sales RevOps"]}, {"name": "Delivery", "managers": [], "renameFrom": ["Delivery Ops"]}], cfg["projects"]
PYR
bad '[{"name":"Sales","renameFrom":["Delivery"]},{"name":"Delivery"}]'                                     # alias equals an item name
bad '[{"name":"Sales","renameFrom":["Sales"]}]'                                                            # alias equals its own name
bad '[{"name":"Sales","renameFrom":["Old"]},{"name":"Delivery","renameFrom":["Old"]}]'                      # alias twice across items
bad '[{"name":"C","private":true,"owner":"coach-one","renameFrom":["Old"]}]' "${ID[@]}"                    # private item
# boardMembers & expectedBoardRoles (#2417): render valid configs and reject invalid roles / overlaps / private targets.
render --set projects.enabled=true \
  --set-json 'projects.items=[{"name":"Delivery","managers":["main"],"boardMembers":[{"persona":"reviewer","role":"viewer"}]}]' \
  --set-json 'projects.expectedBoardRoles=[{"project":"Delivery","persona":"engineering","role":"editor"},{"project":"Delivery","persona":"reviewer","role":"viewer"}]' \
  --set projects.strictExpectedBoardRoles=true > "$out"
python3 - "$out" <<'PYE' || fail "boardMembers/expectedBoardRoles render"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cfg = json.loads([d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "module-planka-projects"][0]["data"]["config.json"])
assert cfg["projects"][0]["boardMembers"] == [{"persona": "reviewer", "role": "viewer"}], cfg
assert cfg["expectedBoardRoles"] == [
    {"project": "Delivery", "persona": "engineering", "role": "editor"},
    {"project": "Delivery", "persona": "reviewer", "role": "viewer"},
], cfg
assert cfg["strictExpectedBoardRoles"] is True, cfg
PYE
bad '[{"name":"Delivery","managers":["main"],"boardMembers":[{"persona":"main","role":"viewer"}]}]'          # overlap with managers
bad '[{"name":"Delivery","managers":["main"],"boardMembers":[{"persona":"reviewer","role":"owner"}]}]'     # invalid board role
bad '[{"name":"C","private":true,"owner":"coach-one","boardMembers":[{"persona":"reviewer","role":"viewer"}]}]' "${ID[@]}" # private item
! render --set projects.enabled=true --set-json 'projects.items=[{"name":"Delivery"}]' \
  --set-json 'projects.expectedBoardRoles=[{"project":"Delivery","persona":"engineering","role":"owner"}]' >/dev/null 2>&1 \
  || fail "expectedBoardRoles invalid role must not render"
! render --set projects.enabled=true --set-json 'projects.items=[{"name":"C","private":true,"owner":"coach-one"}]' "${ID[@]}" \
  --set-json 'projects.expectedBoardRoles=[{"project":"C","persona":"engineering","role":"editor"}]' >/dev/null 2>&1 \
  || fail "expectedBoardRoles on private project must not render"
pass
