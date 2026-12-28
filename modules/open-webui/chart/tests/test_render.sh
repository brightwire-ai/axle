#!/usr/bin/env bash
# Object set, lifecycle states and admission contracts for module-open-webui.
source "$(dirname "$0")/lib.sh"
skip_without_helm
"${HELM}" lint "${CHART_DIR}" -f "${MODULE_DIR}/chart/tests/values-sample.yaml" >/dev/null || fail "helm lint failed"
out=$(mktemp); render > "$out"
assert_eq "$(count_kind Deployment < "$out")" 1 "open-webui Deployment"
assert_eq "$(count_kind Job < "$out")" 2 "backup and verify hooks (migration runs in-process, migrate.md)"
assert_eq "$(count_kind ExternalSecret < "$out")" 3 "db, secrets, oidc hand-off"
assert_eq "$(count_kind SecretStore < "$out")" 1 "hub hand-off store"
assert_eq "$(count_kind HTTPRoute < "$out")" 1 "route"
assert_eq "$(count_kind HealthCheckPolicy < "$out")" 1 "health check"
assert_eq "$(count_kind GCPBackendPolicy < "$out")" 1 "backend timeout for streaming"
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
assert_grep '"chat.alpha.spokes.example.com"' "$out" "default hostname prefix.tenant"
assert_grep 'value: "https://auth.example.com/realms/client-alpha/.well-known/openid-configuration"' "$out" "OIDC discovery from platform.keycloak.url and slug"
assert_grep 'value: "https://chat.alpha.spokes.example.com/oauth/oidc/callback"' "$out" "explicit redirect URI"
assert_grep 'key: tenant--alpha--OPENWEBUI_DB_PASSWORD' "$out" "db password remoteRef"
assert_grep 'key: tenant--alpha--OPENWEBUI_LLM_KEY' "$out" "dedicated LiteLLM key remoteRef"
assert_grep 'key: tenant--alpha--keycloak-client-open-webui' "$out" "hand-off Secret name"
assert_grep 'remoteNamespace: platform' "$out" "hand-off store reads the hub namespace"
assert_grep 'value: "openwebui_alpha"' "$out" "database name openwebui_<slug> (no hyphen)"
assert_grep 'value: "?alpha/modules/open-webui"?' "$out" "backup prefix"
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
    assert p["serviceAccountName"] == "module-open-webui", name
    assert not any("projected" in v for v in p.get("volumes", [])), name
    for c in p["containers"]:
        assert "@sha256:" in c["image"], (name, c["image"])
        assert {"cpu", "memory"} <= set(c["resources"]["limits"]), (name, c["name"])
        sc = c["securityContext"]
        assert sc["runAsNonRoot"] and not sc["allowPrivilegeEscalation"] and sc["capabilities"]["drop"] == ["ALL"], (name, c["name"])
        assert sc["readOnlyRootFilesystem"] is True, (name, c["name"])
dep = [d for d in docs if d["kind"] == "Deployment"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["DATABASE_URL"]["value"] == "postgresql://openwebui_alpha:$(PGPASSWORD)@10.0.0.5:5432/openwebui_alpha?sslmode=require", env["DATABASE_URL"]
assert env["OPENAI_API_BASE_URLS"]["value"] == "http://llm-proxy.platform.svc.cluster.local:4000/v1"
assert env["OPENAI_API_KEYS"]["valueFrom"]["secretKeyRef"] == {"name": "module-open-webui-secrets", "key": "OPENWEBUI_LLM_KEY"}
assert env["OAUTH_CLIENT_SECRET"]["valueFrom"]["secretKeyRef"] == {"name": "module-open-webui-oidc", "key": "clientSecret"}
for k, v in {"ENABLE_SIGNUP": "false", "ENABLE_LOGIN_FORM": "false", "ENABLE_OAUTH_SIGNUP": "true", "ENABLE_OLLAMA_API": "false",
             "OFFLINE_MODE": "true", "ENABLE_WEB_SEARCH": "false", "ENABLE_VERSION_UPDATE_CHECK": "false", "ENABLE_PERSISTENT_CONFIG": "false"}.items():
    assert env[k]["value"] == v, (k, env[k])
# Open WebUI 0.11 attaches its builtin tools (ask_user, ...) as native `tools` unless function calling is
# legacy; the agents connection refuses client tools that collide with the gateway's own ask_user.
import json as _json
assert _json.loads(env["DEFAULT_MODEL_PARAMS"]["value"]) == {"function_calling": "legacy"}, env["DEFAULT_MODEL_PARAMS"]
# Egress: LiteLLM in the platform namespace and Keycloak only; no 0.0.0.0/0 anywhere.
nps = {d["metadata"]["name"]: d["spec"] for d in docs if d["kind"] == "NetworkPolicy"}
eg = nps["module-open-webui-egress"]["egress"]
assert any(any(p.get("port") == 4000 for p in r["ports"]) for r in eg), "llm-proxy egress"
assert not any("0.0.0.0/0" in str(d) for d in docs), "no open egress"
verify = [d for d in docs if d["kind"] == "Job" and d["metadata"]["labels"]["axle.dev/hook"] == "verify"][0]
venv = {e["name"]: e for e in verify["spec"]["template"]["spec"]["containers"][0]["env"]}
assert venv["LLM_KEY"]["valueFrom"]["secretKeyRef"]["key"] == "OPENWEBUI_LLM_KEY"
assert venv["LLM_PROXY_URL"]["value"] == "http://llm-proxy.platform.svc.cluster.local:4000"
print("admission contracts ok")
PY
# Disabled: replicas 0, no hooks, no route, data kept.
render --set module.enabled=false > "$out"
assert_grep 'replicas: 0' "$out" "disabled scales to zero"
assert_eq "$(count_kind Job < "$out")" 0 "no hooks while disabled"
assert_eq "$(count_kind HTTPRoute < "$out")" 0 "no route while disabled"
assert_eq "$(count_kind GCPBackendPolicy < "$out")" 0 "no backend policy while disabled"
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
render --set restore.fromObject=gs://example-alpha-backups/alpha/modules/open-webui/x.sql.gz > "$out"
assert_eq "$(count_kind Job < "$out")" 3 "restore hook rendered"
assert_grep 'argocd.argoproj.io/sync-wave: "-2"' "$out" "restore before rollout"
python3 - "$out" <<'PY2' || fail "restore stamp must not displace the pod selector labels (#124 regression)"
import sys, yaml
dep = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d and d["kind"] == "Deployment"][0]
meta = dep["spec"]["template"]["metadata"]
assert meta["labels"]["axle.dev/component"] == "open-webui" and meta["labels"]["axle.dev/cloudsql-client"] == "true", meta["labels"]
assert set(dep["spec"]["selector"]["matchLabels"].items()) <= set(meta["labels"].items()), (dep["spec"]["selector"], meta["labels"])
assert list(meta["annotations"]) == ["axle.dev/restore-object"], meta["annotations"]
PY2
# Agents connection (spoke gateway as a second OpenAI-compatible provider). Off by default: no gateway
# token in the Secret, no egress to the gateway, single connection. On: both lists, keys composed by
# $(VAR) expansion from Secret-backed variables, tag on the agent connection, verify checks both.
assert_not_grep 'GATEWAY_AUTH_TOKEN' "$out" "no gateway token unless agents.enabled"
render > "$out"; assert_not_grep 'port: 3737' "$out" "no gateway egress unless agents.enabled"
render --set agents.enabled=true > "$out"
assert_grep 'key: tenant--alpha--GATEWAY_AUTH_TOKEN' "$out" "gateway token remoteRef through the tenant store"
python3 - "$out" <<'PY2' || fail "agents connection contract"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
names = [e["name"] for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]]
assert env["OPENAI_API_BASE_URLS"]["value"] == "http://llm-proxy.platform.svc.cluster.local:4000/v1;http://gateway.spoke-alpha.svc:3737/v1", env["OPENAI_API_BASE_URLS"]
assert env["OPENAI_API_KEYS"]["value"] == "$(OPENWEBUI_LLM_KEY);$(OPENWEBUI_AGENTS_TOKEN)", env["OPENAI_API_KEYS"]
assert env["OPENWEBUI_LLM_KEY"]["valueFrom"]["secretKeyRef"] == {"name": "module-open-webui-secrets", "key": "OPENWEBUI_LLM_KEY"}
assert env["OPENWEBUI_AGENTS_TOKEN"]["valueFrom"]["secretKeyRef"] == {"name": "module-open-webui-secrets", "key": "GATEWAY_AUTH_TOKEN"}
assert names.index("OPENWEBUI_LLM_KEY") < names.index("OPENAI_API_KEYS") and names.index("OPENWEBUI_AGENTS_TOKEN") < names.index("OPENAI_API_KEYS"), "expansion needs the sources first"
cfg = json.loads(env["OPENAI_API_CONFIGS"]["value"])
assert cfg == {"1": {"connection_type": "external", "tags": [{"name": "agent"}]}}, cfg
assert env["RAG_OPENAI_API_BASE_URL"]["value"].startswith("http://llm-proxy"), "embeddings stay on LiteLLM"
nps = {d["metadata"]["name"]: d["spec"] for d in docs if d["kind"] == "NetworkPolicy"}
for name in ("module-open-webui-egress", "module-open-webui-hooks-egress"):
    gw = [r for r in nps[name]["egress"] if r["ports"] == [{"port": 3737, "protocol": "TCP"}]]
    assert len(gw) == 1 and gw[0]["to"] == [{"podSelector": {"matchLabels": {"axle.dev/component": "gateway"}}}], (name, gw)
assert "ingress" not in nps["module-open-webui-egress"], "module adds no ingress; the spoke chart admits the pod"
es = [d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "module-open-webui-secrets"][0]
assert [x["remoteRef"]["key"] for x in es["spec"]["data"]] == ["tenant--alpha--OPENWEBUI_SECRET_KEY", "tenant--alpha--OPENWEBUI_LLM_KEY", "tenant--alpha--GATEWAY_AUTH_TOKEN"]
verify = [d for d in docs if d["kind"] == "Job" and d["metadata"]["labels"]["axle.dev/hook"] == "verify"][0]
venv = {e["name"]: e for e in verify["spec"]["template"]["spec"]["containers"][0]["env"]}
assert venv["CHECK_AGENTS"]["value"] == "true" and venv["AGENTS_URL"]["value"] == "http://gateway.spoke-alpha.svc:3737"
assert venv["AGENTS_TOKEN"]["valueFrom"]["secretKeyRef"] == {"name": "module-open-webui-secrets", "key": "GATEWAY_AUTH_TOKEN"}
assert not any("0.0.0.0/0" in str(d) for d in docs)
PY2
render --set openWebui.defaultModelParams=null > "$out"
assert_not_grep 'name: DEFAULT_MODEL_PARAMS' "$out" "defaultModelParams unset renders no env (Open WebUI native default)"
render --set agents.enabled=true --set 'agents.modelIds={openclaw/main}' --set agents.url=http://gw.example.svc:3737/ > "$out"
grep -A1 'name: OPENAI_API_CONFIGS' "$out" | grep -q 'model_ids.*openclaw/main' || fail "modelIds allowlist not propagated"
assert_grep 'value: "http://llm-proxy.platform.svc.cluster.local:4000/v1;http://gw.example.svc:3737/v1"' "$out" "agents.url override (trailing slash trimmed)"
# Regulated profile schedules onto the sandboxed pool.
render --set tenant.profile=regulated > "$out"; assert_grep 'runtimeClassName: gvisor' "$out" "gvisor"
# Missing database host fails loudly.
! render --set database.host= >/dev/null 2>&1 || fail "database.host must be required"
# Spoke values.yaml is loaded unchanged: spoke-chart keys under profiles.<p>.resources must not reach the containers.
render --set profiles.standard.resources.gateway.requests.memory=2Gi > "$out"
assert_not_grep '^\s*gateway:\s*$' "$out" "profile resources copied wholesale (only requests/limits belong in container resources)"
pass
