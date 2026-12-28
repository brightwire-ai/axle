#!/usr/bin/env bash
# Object set, lifecycle states and admission contracts for module-twenty.
source "$(dirname "$0")/lib.sh"
skip_without_helm
"${HELM}" lint "${CHART_DIR}" -f "${MODULE_DIR}/chart/tests/values-sample.yaml" >/dev/null || fail "helm lint failed"
out=$(mktemp); render > "$out"
assert_eq "$(count_kind Deployment < "$out")" 2 "server (with the worker container), redis Deployments"
assert_eq "$(count_kind Job < "$out")" 4 "backup, migrate, verify, verify-schema hooks"
assert_eq "$(count_kind ExternalSecret < "$out")" 3 "db, secrets, oidc hand-off"
assert_eq "$(count_kind SecretStore < "$out")" 1 "hub hand-off store"
assert_eq "$(count_kind HTTPRoute < "$out")" 1 "route"
assert_eq "$(count_kind HealthCheckPolicy < "$out")" 1 "health check"
assert_eq "$(count_kind NetworkPolicy < "$out")" 4 "server ingress/egress, redis, hooks egress"
assert_eq "$(count_kind PersistentVolumeClaim < "$out")" 1 "data PVC"
assert_not_grep 'argocd.argoproj.io/hook: PreSync' "$out" "no PreSync hooks (first install has no identity or Secret yet)"
python3 - "$out" <<'PY0' || fail "backup hook must be a Sync hook in wave -3 before restore/migrate"
import sys, yaml
jobs = {d["metadata"]["labels"]["axle.dev/hook"]: d["metadata"]["annotations"] for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Job"}
assert jobs["backup"]["argocd.argoproj.io/hook"] == "Sync" and jobs["backup"]["argocd.argoproj.io/sync-wave"] == "-3", jobs["backup"]
assert jobs["migrate"]["argocd.argoproj.io/sync-wave"] == "-1" and jobs["verify"]["argocd.argoproj.io/hook"] == "PostSync"
assert jobs["verify-schema"]["argocd.argoproj.io/hook"] == "PostSync", jobs["verify-schema"]
PY0
assert_grep 'argocd.argoproj.io/hook: PostSync' "$out" "PostSync verify"
assert_grep 'argocd.argoproj.io/sync-wave: "-1"' "$out" "migration wave before rollout"
assert_grep 'command: \[sh, /scripts/migrate.sh\]' "$out" "migrate hook runs migrations/migrate.sh, not the image entrypoint"
assert_grep 'command: \[sh, /scripts/verify-schema.sh\]' "$out" "verify-schema hook runs verify/verify-schema.sh"
python3 - "$out" <<'PY1' || fail "hook Jobs must not mount the ReadWriteOnce PVC (Multi-Attach wait when scheduled off the server's node)"
import sys, yaml
for d in yaml.safe_load_all(open(sys.argv[1])):
    if d and d["kind"] == "Job":
        assert not any("persistentVolumeClaim" in v for v in d["spec"]["template"]["spec"].get("volumes", [])), d["metadata"]["name"]
PY1
assert_grep '^  migrate.sh: \|' "$out" "migrate.sh shipped in the hooks ConfigMap"
assert_grep 'hostnames:\s*$' "$out" "route hostnames"
assert_grep '"crm.alpha.spokes.example.com"' "$out" "default hostname prefix.tenant"
assert_grep 'oidc_issuer_url = "https://auth.example.com/realms/client-alpha"' "$out" "issuer in the oauth2-proxy config"
assert_grep 'key: tenant--alpha--TWENTY_DB_PASSWORD' "$out" "db password remoteRef"
assert_grep 'key: tenant--alpha--keycloak-client-twenty' "$out" "hand-off Secret name"
assert_grep 'remoteNamespace: platform' "$out" "hand-off store reads the hub namespace"
assert_grep 'PGDATABASE\s*$' "$out" "db env"
assert_grep 'value: "twenty_alpha"' "$out" "database name planka_<slug>"
assert_grep 'value: "?alpha/modules/twenty"?' "$out" "backup prefix"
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
    assert p["serviceAccountName"] == "module-twenty", name
    assert not any("projected" in v for v in p.get("volumes", [])), name
    for c in p["containers"]:
        assert "@sha256:" in c["image"], (name, c["image"])
        assert {"cpu", "memory"} <= set(c["resources"]["limits"]), (name, c["name"])
        sc = c["securityContext"]
        assert sc["runAsNonRoot"] and not sc["allowPrivilegeEscalation"] and sc["capabilities"]["drop"] == ["ALL"], (name, c["name"])
        # The upstream Twenty image writes under /app from its entrypoint; every other container is read-only.
        if c["image"].startswith("docker.io/twentycrm/twenty@"): continue
        assert sc["readOnlyRootFilesystem"] is True, (name, c["name"])
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "twenty"][0]
cs = dep["spec"]["template"]["spec"]["containers"]
env = {e["name"]: e for e in cs[0]["env"]}
assert env["PG_DATABASE_URL"]["value"].startswith("postgres://twenty_alpha:$(PGPASSWORD)@10.0.0.5:5432/twenty_alpha"), env["PG_DATABASE_URL"]
assert env["DISABLE_DB_MIGRATIONS"]["value"] == "true", "server must not migrate; the hook owns the schema"
proxy = [c for c in cs if c["name"] == "oauth2-proxy"][0]
assert proxy["securityContext"]["runAsUser"] == 65532
svc = [d for d in docs if d["kind"] == "Service" and d["metadata"]["name"] == "twenty"][0]
assert svc["spec"]["ports"][0]["port"] == 4180, "edge reaches the proxy, never Twenty directly"
print("admission contracts ok")
PY
# TW-COLOC: the worker is a container in the server pod, not its own Deployment.
python3 - "$out" <<'PYW' || fail "worker must share the server pod and its ReadWriteOnce claim"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
deps = {d["metadata"]["name"]: d for d in docs if d["kind"] == "Deployment"}
assert set(deps) == {"twenty", "twenty-redis"}, set(deps)
pod = deps["twenty"]["spec"]["template"]["spec"]
cs = {c["name"]: c for c in pod["containers"]}
assert {"twenty", "worker", "oauth2-proxy"} <= set(cs), set(cs)
worker = cs["worker"]
assert worker["command"] == ["yarn", "worker:prod"], worker.get("command")
assert worker["image"] == cs["twenty"]["image"], "worker runs the same image"
wenv = {e["name"]: e for e in worker["env"]}
assert wenv["STORAGE_TYPE"]["value"] == "local" and wenv["STORAGE_LOCAL_PATH"]["value"] == "/app/packages/twenty-server/.local-storage", (wenv["STORAGE_TYPE"], wenv["STORAGE_LOCAL_PATH"])
assert wenv["DISABLE_DB_MIGRATIONS"]["value"] == "true", "worker must not migrate"
assert worker["resources"]["limits"]["cpu"] == "1", "worker keeps its profile worker resources"
assert worker["resources"]["requests"]["cpu"] == "100m", worker["resources"]
assert cs["twenty"]["resources"]["requests"] == {"cpu": "154m", "memory": "1Gi", "ephemeral-storage": "512Mi"}, cs["twenty"]["resources"]
assert cs["twenty"]["resources"]["limits"]["cpu"] == "2", cs["twenty"]["resources"]
vols = [v for v in pod["volumes"] if v.get("persistentVolumeClaim")]
assert len(vols) == 1 and vols[0]["persistentVolumeClaim"]["claimName"] == "twenty-local-storage", vols
for name in ("twenty", "worker"):
    mounts = [m for m in cs[name]["volumeMounts"] if m["name"] == vols[0]["name"]]
    assert len(mounts) == 1 and mounts[0]["mountPath"] == "/app/packages/twenty-server/.local-storage", (name, mounts)
cache_pod = deps["twenty-redis"]["spec"]["template"]["spec"]
assert not any("persistentVolumeClaim" in v for v in cache_pod.get("volumes", [])), "redis must not mount the claim"
cache = [c for c in cache_pod["containers"] if c["name"] == "redis"][0]
assert cache["image"].startswith("docker.io/valkey/valkey@sha256:") and len(cache["image"].split("@sha256:", 1)[1]) == 64, cache["image"]
sc = cache_pod["securityContext"]
assert sc["runAsUser"] == 999 and sc["runAsGroup"] == 1000 and sc["fsGroup"] == 1000, sc
assert cache["securityContext"]["runAsUser"] == 999 and cache["securityContext"]["runAsGroup"] == 1000, cache["securityContext"]
# valkey/valkey:8-alpine provides redis-server and redis-cli as symlinks to valkey-server and valkey-cli.
assert cache["command"][0] == "redis-server" and "--appendonly" in cache["command"] and "noeviction" in cache["command"], cache["command"]
assert cache["readinessProbe"]["exec"]["command"] == ["redis-cli", "ping"], cache["readinessProbe"]
assert "affinity" not in pod, "no affinity on the colocated pod"
assert not (worker.get("readinessProbe") or worker.get("livenessProbe") or worker.get("startupProbe")), "probes stay on the server container"
assert cs["twenty"]["readinessProbe"]["httpGet"]["port"] == "http", "server keeps its probes"
print("worker colocated ok")
PYW
# Worker disabled: the pod runs the server alone and keeps the claim.
render --set twenty.worker.enabled=false > "$out"
python3 - "$out" <<'PYD' || fail "worker container must follow twenty.worker.enabled"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
assert len([d for d in docs if d["kind"] == "Deployment"]) == 2, "still server and redis"
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "twenty"][0]
names = [c["name"] for c in dep["spec"]["template"]["spec"]["containers"]]
assert "worker" not in names, names
assert any(v.get("persistentVolumeClaim", {}).get("claimName") == "twenty-local-storage" for v in dep["spec"]["template"]["spec"]["volumes"]), "server keeps the claim"
print("worker toggle ok")
PYD
# Schema check can be switched off (e.g. while soaking an image whose upgrade:status format changed).
render --set verify.schemaCheck=false > "$out"; assert_eq "$(count_kind Job < "$out")" 3 "no verify-schema hook when disabled"
render > "$out"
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
assert_eq "$(count_kind Job < "$out")" 5 "restore hook rendered"
assert_grep 'argocd.argoproj.io/sync-wave: "-2"' "$out" "restore before migration"
# Platform mail (docs/runbooks/platform-mail.md): hand-off ExternalSecret, EMAIL_* on the server and
# worker containers (the worker sends), relay egress.
render --set mail.enabled=true --set 'mail.relay.cidrs[0]=203.0.113.9/32' > "$out"
assert_eq "$(count_kind ExternalSecret < "$out")" 4 "mail hand-off secret when enabled"
assert_grep 'key: tenant--alpha--mail' "$out" "mail hand-off Secret name"
python3 - "$out" <<'PYM' || fail "mail env/egress"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "twenty"][0]
cs = {c["name"]: c for c in dep["spec"]["template"]["spec"]["containers"]}
for name in ("twenty", "worker"):
    env = {e["name"]: e for e in cs[name]["env"]}
    assert env["EMAIL_DRIVER"]["value"] == "SMTP" and env["EMAIL_SMTP_NO_TLS"]["value"] == "false" and env["EMAIL_FROM_NAME"]["value"] == "CRM", name
    for k, key in {"EMAIL_SMTP_HOST": "SMTP_HOST", "EMAIL_SMTP_PORT": "SMTP_PORT", "EMAIL_SMTP_USER": "SMTP_USERNAME", "EMAIL_SMTP_PASSWORD": "SMTP_PASSWORD", "EMAIL_FROM_ADDRESS": "SMTP_FROM"}.items():
        assert env[k]["valueFrom"]["secretKeyRef"] == {"name": "module-twenty-mail", "key": key}, (name, env[k])
es = [d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "module-twenty-mail"][0]
assert es["spec"]["secretStoreRef"]["name"] == "module-twenty-hub"
assert {d["secretKey"] for d in es["spec"]["data"]} == {"SMTP_HOST", "SMTP_PORT", "SMTP_USERNAME", "SMTP_PASSWORD", "SMTP_FROM"}
eg = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "module-twenty-server-egress"][0]
assert any(r.get("ports", [{}])[0].get("port") == 587 and r["to"][0]["ipBlock"]["cidr"] == "203.0.113.9/32" for r in eg["spec"]["egress"]), eg
print("mail ok")
PYM
render --set mail.enabled=true --set mail.fromKey=SMTP_FROM > "$out"
assert_grep 'key: tenant--alpha--SMTP_FROM' "$out" "per-tenant from override from the tenant store"
render > "$out"; grep -A1 'name: EMAIL_DRIVER' "$out" | grep -q 'value: LOGGER' || fail "LOGGER driver while mail is off"
# Spoke values.yaml is loaded unchanged: spoke-chart keys under profiles.<p>.resources must not reach the containers.
render --set profiles.standard.resources.gateway.requests.memory=2Gi --set profiles.standard.worker.gateway.requests.memory=2Gi > "$out"
assert_not_grep '^\s*gateway:\s*$' "$out" "profile resources copied wholesale (only requests/limits belong in container resources)"
assert_grep 'memory: 2Gi' "$out" "standard profile limits still rendered"
render > "$out"
# A distinct ENCRYPTION_KEY (restored instance): its own ExternalSecret entry and env source; default shares appSecretKey.
render --set twenty.encryptionKeyKey=TWENTY_ENCRYPTION_KEY > "$out"
assert_grep 'key: tenant--alpha--TWENTY_ENCRYPTION_KEY' "$out" "encryption key remoteRef"
grep -A4 'name: ENCRYPTION_KEY' "$out" | grep -q 'key: TWENTY_ENCRYPTION_KEY' || fail "ENCRYPTION_KEY env not sourced from encryptionKeyKey"
render > "$out"
grep -A4 'name: ENCRYPTION_KEY' "$out" | grep -q 'key: TWENTY_APP_SECRET' || fail "ENCRYPTION_KEY default must share appSecretKey"
# Regulated profile schedules onto the sandboxed pool.
render --set tenant.profile=regulated > "$out"; assert_grep 'runtimeClassName: gvisor' "$out" "gvisor"
# Missing database host fails loudly.
! render --set database.host= >/dev/null 2>&1 || fail "database.host must be required"
pass

# restore.fromObject stamps the Deployment so Argo sees a diff and runs the restore hook (hooks are not diffed).
out2=$(mktemp); render --set restore.fromObject=gs://example-backups/x/modules/twenty/legacy-1.sql.gz > "$out2"
assert_eq "$(count_kind Job < "$out2")" "$(( $(count_kind Job < "$out") + 1 ))" "restore hook rendered with restore.fromObject"
grep -q 'axle.dev/restore-from: "gs://example-backups/x/modules/twenty/legacy-1.sql.gz"' "$out2" || fail "Deployment lacks the axle.dev/restore-from annotation"
grep -q 'axle.dev/restore-from' "$out" && fail "restore-from annotation rendered without restore.fromObject"
rm -f "$out2"
pass
