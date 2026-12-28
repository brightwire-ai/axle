#!/usr/bin/env bash
# Object set, lifecycle states and admission contracts for module-mattermost.
source "$(dirname "$0")/lib.sh"
skip_without_helm
"${HELM}" lint "${CHART_DIR}" -f "${MODULE_DIR}/chart/tests/values-sample.yaml" >/dev/null || fail "helm lint failed"
out=$(mktemp); render > "$out"
assert_eq "$(count_kind Deployment < "$out")" 1 "mattermost Deployment"
assert_eq "$(count_kind Job < "$out")" 2 "backup and verify hooks (migration runs in-process, migrate.md)"
assert_eq "$(count_kind ExternalSecret < "$out")" 3 "db, secrets, oidc hand-off"
assert_eq "$(count_kind SecretStore < "$out")" 1 "hub hand-off store"
assert_eq "$(count_kind HTTPRoute < "$out")" 1 "route"
assert_eq "$(count_kind HealthCheckPolicy < "$out")" 1 "health check"
assert_eq "$(count_kind GCPBackendPolicy < "$out")" 1 "backend timeout for WebSockets"
assert_eq "$(count_kind NetworkPolicy < "$out")" 3 "ingress, egress, hooks egress"
assert_eq "$(count_kind PersistentVolumeClaim < "$out")" 1 "data PVC"
assert_not_grep 'argocd.argoproj.io/hook: PreSync' "$out" "no PreSync hooks (first install has no identity or Secret yet)"
python3 - "$out" <<'PY0' || fail "backup hook must be a Sync hook in wave -3; verify PostSync"
import sys, yaml
jobs = {d["metadata"]["labels"]["axle.dev/hook"]: d["metadata"]["annotations"] for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Job"}
assert jobs["backup"]["argocd.argoproj.io/hook"] == "Sync" and jobs["backup"]["argocd.argoproj.io/sync-wave"] == "-3", jobs["backup"]
assert jobs["verify"]["argocd.argoproj.io/hook"] == "PostSync"
PY0
assert_grep 'hostnames:\s*$' "$out" "route hostnames"
assert_grep '"threads.alpha.spokes.example.com"' "$out" "default hostname prefix.tenant"
assert_grep 'value: "https://auth.example.com/realms/client-alpha/.well-known/openid-configuration"' "$out" "OpenID discovery from platform.keycloak.url and slug"
assert_grep 'key: tenant--alpha--MATTERMOST_DB_PASSWORD' "$out" "db password remoteRef"
assert_grep 'key: tenant--alpha--MATTERMOST_AT_REST_KEY' "$out" "at-rest key remoteRef"
assert_grep 'key: tenant--alpha--keycloak-client-mattermost' "$out" "hand-off Secret name"
assert_grep 'remoteNamespace: platform' "$out" "hand-off store reads the hub namespace"
assert_grep 'value: "mattermost_alpha"' "$out" "database name mattermost_<slug>"
assert_grep 'value: "?alpha/modules/mattermost"?' "$out" "backup prefix"
assert_grep 'value: "?example-alpha-backups"?' "$out" "backup bucket from sidecar.backupBucket"
assert_grep 'argocd.argoproj.io/sync-options: Prune=false' "$out" "PVC never pruned"
assert_grep 'timeoutSec: 3600' "$out" "long backend timeout"
assert_not_grep 'tenant--[a-z]+--[A-Z_]+: ' "$out" "no secret-looking literal"
# Admission contracts: digest images, limits, no SA token, non-root, read-only root everywhere.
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
    assert p["serviceAccountName"] == "module-mattermost", name
    assert not any("projected" in v for v in p.get("volumes", [])), name
    for c in p["containers"]:
        assert "@sha256:" in c["image"], (name, c["image"])
        assert {"cpu", "memory"} <= set(c["resources"]["limits"]), (name, c["name"])
        sc = c["securityContext"]
        assert sc["runAsNonRoot"] and not sc["allowPrivilegeEscalation"] and sc["capabilities"]["drop"] == ["ALL"], (name, c["name"])
        assert sc["readOnlyRootFilesystem"] is True, (name, c["name"])
dep = [d for d in docs if d["kind"] == "Deployment"][0]
ps = dep["spec"]["template"]["spec"]
assert ps["securityContext"]["runAsUser"] == 2000 and ps["securityContext"]["fsGroup"] == 2000, "mattermost image user"
assert ps["containers"][0]["securityContext"]["runAsUser"] == 2000
env = {e["name"]: e for e in ps["containers"][0]["env"]}
dsn = "postgres://mattermost_alpha:$(PGPASSWORD)@10.0.0.5:5432/mattermost_alpha?sslmode=require&connect_timeout=10"
assert env["MM_SQLSETTINGS_DATASOURCE"]["value"] == dsn, env["MM_SQLSETTINGS_DATASOURCE"]
assert env["MM_CONFIG"]["value"] == dsn, "config store in the database"
assert env["MM_OPENIDSETTINGS_SECRET"]["valueFrom"]["secretKeyRef"] == {"name": "module-mattermost-oidc", "key": "clientSecret"}
assert env["MM_SQLSETTINGS_ATRESTENCRYPTKEY"]["valueFrom"]["secretKeyRef"] == {"name": "module-mattermost-secrets", "key": "MATTERMOST_AT_REST_KEY"}
for k, v in {"MM_OPENIDSETTINGS_ENABLE": "true", "MM_EMAILSETTINGS_ENABLESIGNUPWITHEMAIL": "false", "MM_EMAILSETTINGS_ENABLESIGNINWITHEMAIL": "false",
             "MM_TEAMSETTINGS_ENABLEOPENSERVER": "false", "MM_SERVICESETTINGS_ENFORCEMULTIFACTORAUTHENTICATION": "true",
             "MM_SERVICESETTINGS_ENABLELOCALMODE": "true", "MM_PLUGINSETTINGS_ENABLEUPLOADS": "false", "MM_SERVICESETTINGS_SITEURL": "https://threads.alpha.spokes.example.com",
             "MM_SERVICESETTINGS_ENABLEUSERACCESSTOKENS": "false"}.items():
    assert env[k]["value"] == v, (k, env[k])
mounts = {m["mountPath"] for m in ps["containers"][0]["volumeMounts"]}
assert {"/mattermost/data", "/mattermost/config", "/mattermost/logs", "/mattermost/plugins", "/mattermost/client/plugins", "/tmp", "/var/tmp"} <= mounts, mounts
nps = {d["metadata"]["name"]: d["spec"] for d in docs if d["kind"] == "NetworkPolicy"}
ing = nps["module-mattermost-ingress"]["ingress"]
assert any(any(f.get("podSelector", {}).get("matchLabels") == {"axle.dev/component": "gateway"} for f in r["from"]) for r in ing), "gateway ingress"
assert not any("0.0.0.0/0" in str(d) for d in docs), "no open egress"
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
render --set restore.fromObject=gs://example-alpha-backups/alpha/modules/mattermost/x.sql.gz > "$out"
assert_eq "$(count_kind Job < "$out")" 3 "restore hook rendered"
assert_grep 'argocd.argoproj.io/sync-wave: "-2"' "$out" "restore before rollout"
# Platform mail (docs/runbooks/platform-mail.md): hand-off ExternalSecret, MM_EMAILSETTINGS_* from it, relay egress.
render --set mail.enabled=true --set 'mail.relay.cidrs[0]=203.0.113.9/32' > "$out"
assert_eq "$(count_kind ExternalSecret < "$out")" 4 "mail hand-off secret when enabled"
assert_grep 'key: tenant--alpha--mail' "$out" "mail hand-off Secret name"
python3 - "$out" <<'PYM' || fail "mail env/egress"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
for k, key in {"MM_EMAILSETTINGS_SMTPSERVER": "SMTP_HOST", "MM_EMAILSETTINGS_SMTPPORT": "SMTP_PORT", "MM_EMAILSETTINGS_SMTPUSERNAME": "SMTP_USERNAME",
               "MM_EMAILSETTINGS_SMTPPASSWORD": "SMTP_PASSWORD", "MM_EMAILSETTINGS_FEEDBACKEMAIL": "SMTP_FROM", "MM_EMAILSETTINGS_REPLYTOADDRESS": "SMTP_FROM"}.items():
    assert env[k]["valueFrom"]["secretKeyRef"] == {"name": "module-mattermost-mail", "key": key}, env[k]
for k, v in {"MM_EMAILSETTINGS_SENDEMAILNOTIFICATIONS": "true", "MM_EMAILSETTINGS_ENABLESMTPAUTH": "true", "MM_EMAILSETTINGS_CONNECTIONSECURITY": "STARTTLS",
             "MM_EMAILSETTINGS_SKIPSERVERCERTIFICATEVERIFICATION": "false", "MM_SERVICESETTINGS_ENABLEEMAILINVITATIONS": "true", "MM_EMAILSETTINGS_FEEDBACKNAME": "Alpha",
             "MM_EMAILSETTINGS_ENABLESIGNINWITHEMAIL": "false"}.items():
    assert env[k]["value"] == v, (k, env[k])
assert [e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"] if e["name"] == "MM_EMAILSETTINGS_SENDEMAILNOTIFICATIONS"].__len__() == 1
es = [d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "module-mattermost-mail"][0]
assert es["spec"]["secretStoreRef"]["name"] == "module-mattermost-hub"
assert {d["secretKey"] for d in es["spec"]["data"]} == {"SMTP_HOST", "SMTP_PORT", "SMTP_USERNAME", "SMTP_PASSWORD", "SMTP_FROM"}
eg = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "module-mattermost-egress"][0]
assert any(r.get("ports", [{}])[0].get("port") == 587 and r["to"][0]["ipBlock"]["cidr"] == "203.0.113.9/32" for r in eg["spec"]["egress"]), eg
print("mail ok")
PYM
render --set mail.enabled=true --set mail.fromKey=SMTP_FROM > "$out"
assert_grep 'key: tenant--alpha--SMTP_FROM' "$out" "per-tenant from override from the tenant store"
render > "$out"; grep -A1 'name: MM_EMAILSETTINGS_SENDEMAILNOTIFICATIONS' "$out" | grep -q 'value: "false"' || fail "no e-mail while mail is off"
grep -A1 'name: MM_SERVICESETTINGS_ENABLEEMAILINVITATIONS' "$out" | grep -q 'value: "false"' || fail "no invitations while mail is off"
# PAT enabled knob.
render --set mattermost.personalAccessTokens.enabled=true > "$out"
grep -A1 'name: MM_SERVICESETTINGS_ENABLEUSERACCESSTOKENS' "$out" | grep -q 'value: "true"' || fail "PAT knob not propagated"

# Regulated profile schedules onto the sandboxed pool.
render --set tenant.profile=regulated > "$out"; assert_grep 'runtimeClassName: gvisor' "$out" "gvisor"
# Missing database host fails loudly.
! render --set database.host= >/dev/null 2>&1 || fail "database.host must be required"
pass

# restore.fromObject stamps the Deployment so Argo sees a diff and runs the restore hook (hooks are not diffed).
out2=$(mktemp); render --set restore.fromObject=gs://example-backups/x/modules/mattermost/legacy-1.sql.gz > "$out2"
assert_eq "$(count_kind Job < "$out2")" "$(( $(count_kind Job < "$out") + 1 ))" "restore hook rendered with restore.fromObject"
grep -q 'axle.dev/restore-from: "gs://example-backups/x/modules/mattermost/legacy-1.sql.gz"' "$out2" || fail "Deployment lacks the axle.dev/restore-from annotation"
grep -q 'axle.dev/restore-from' "$out" && fail "restore-from annotation rendered without restore.fromObject"
rm -f "$out2"

# authLink: off by default (no Job, no ConfigMap, no stamp); on with a map it renders the input ConfigMap,
# a Sync hook in wave -1 (after restore -2, before the rollout 0) and the pod-template stamp; the e-mails
# and subs reach the hook only through the JSON file (psql variables in the script), never through argv.
render > "$out"
assert_not_grep 'module-mattermost-authlink' "$out" "authLink renders nothing by default"
assert_not_grep 'axle.dev/auth-link' "$out" "no auth-link stamp by default"
render --set authLink.enabled=true > "$out"
assert_not_grep 'module-mattermost-authlink' "$out" "authLink with an empty map renders nothing"
AL=(--set authLink.enabled=true --set 'authLink.users.casey@example\.com=11111111-2222-3333-4444-555555555555' --set 'authLink.users.Second\.User@example\.com=f0e1d2c3-0000-4000-8000-000000000001')
render "${AL[@]}" > "$out"
assert_eq "$(count_kind Job < "$out")" 3 "authlink hook rendered next to backup and verify"
python3 - "$out" <<'PY2' || fail "authlink hook contract"
import sys, json, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = [d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "module-mattermost-authlink"][0]
users = json.loads(cm["data"]["users.json"])
assert users == {"casey@example.com": "11111111-2222-3333-4444-555555555555", "Second.User@example.com": "f0e1d2c3-0000-4000-8000-000000000001"}, users
job = [d for d in docs if d["kind"] == "Job" and d["metadata"]["labels"].get("axle.dev/hook") == "authlink"][0]
a = job["metadata"]["annotations"]
assert a["argocd.argoproj.io/hook"] == "Sync" and a["argocd.argoproj.io/sync-wave"] == "-1" and a["argocd.argoproj.io/hook-delete-policy"] == "BeforeHookCreation", a
c = job["spec"]["template"]["spec"]["containers"][0]
assert c["command"] == ["/bin/bash", "/scripts/authlink.sh"], c["command"]
env = {e["name"]: e for e in c["env"]}
assert env["AUTHLINK_FILE"]["value"] == "/config/users.json" and env["AUTHLINK_FROM_SERVICES"]["value"] == ",gitlab", (env["AUTHLINK_FILE"], env["AUTHLINK_FROM_SERVICES"])
assert env["PGPASSWORD"]["valueFrom"]["secretKeyRef"] == {"name": "module-mattermost-db", "key": "password"}, "module DB identity from the existing Secret"
assert env["PGDATABASE"]["value"] == "mattermost_alpha"
assert "casey" not in json.dumps(c["command"] + [e.get("value", "") for e in c["env"]]), "mapping values must not appear in argv/env"
m = [v for v in c["volumeMounts"] if v["name"] == "authlink"][0]
assert m["mountPath"] == "/config" and m["readOnly"] is True, m
v = [v for v in job["spec"]["template"]["spec"]["volumes"] if v["name"] == "authlink"][0]
assert v["configMap"]["name"] == "module-mattermost-authlink", v
dep = [d for d in docs if d["kind"] == "Deployment"][0]
stamp = dep["spec"]["template"]["metadata"]["annotations"]["axle.dev/auth-link"]
assert len(stamp) == 16, stamp
print("authlink hook ok")
PY2
stamp1=$(grep -oE 'axle.dev/auth-link: "[0-9a-f]+"' "$out")
render "${AL[@]}" --set 'authLink.users.casey@example\.com=99999999-2222-3333-4444-555555555555' > "$out2"
stamp2=$(grep -oE 'axle.dev/auth-link: "[0-9a-f]+"' "$out2")
[ -n "$stamp1" ] && [ "$stamp1" != "$stamp2" ] || fail "auth-link stamp must change with the map ($stamp1 / $stamp2)"
render "${AL[@]}" > "$out2"; assert_eq "$(grep -oE 'axle.dev/auth-link: "[0-9a-f]+"' "$out2")" "$stamp1" "auth-link stamp is deterministic"
render "${AL[@]}" --set restore.fromObject=gs://example-alpha-backups/alpha/modules/mattermost/x.sql.gz > "$out2"
assert_grep 'axle.dev/restore-object:' "$out2" "restore stamp next to the auth-link stamp"
assert_grep 'axle.dev/auth-link:' "$out2" "auth-link stamp next to the restore stamp"
render "${AL[@]}" --set module.enabled=false > "$out2"
assert_not_grep 'module-mattermost-authlink' "$out2" "no authlink hook while disabled"
rm -f "$out2"
# Spoke values.yaml is loaded unchanged: spoke-chart keys under profiles.<p>.resources must not reach the containers.
render --set profiles.standard.resources.gateway.requests.memory=2Gi > "$out"
assert_not_grep '^\s*gateway:\s*$' "$out" "profile resources copied wholesale (only requests/limits belong in container resources)"
pass
