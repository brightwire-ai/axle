#!/usr/bin/env bash
# Hub Chat profile (HAA phase 4a): hub.enabled=true renders realm hub, hub-admin sign-in only,
# persistent hub-chat-admins role mapping, no LiteLLM/gateway connections, control-api egress,
# frame-ancestors CSP, all F22/N15 env switches, and verify without a model list.
# Spoke defaults stay unchanged.
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

# Chart values have no JSON Schema; Helm must accept the nullable autoRedirect
# default and the hub.pulsePublicUrl / hub.signOutRedirectUrl keys.
[ ! -f "${CHART_DIR}/values.schema.json" ] || fail "module-open-webui unexpectedly gained values.schema.json"
python3 - "${CHART_DIR}/values.yaml" <<'PY' || fail "nullable SSO defaults missing from values.yaml"
import sys, yaml
values = yaml.safe_load(open(sys.argv[1]))
assert values["sso"]["autoRedirect"] is None, values["sso"]
assert values["hub"]["pulsePublicUrl"] == "", values["hub"]
assert values["hub"]["signOutRedirectUrl"] == "", values["hub"]
print("nullable sso.autoRedirect and hub sign-out keys present")
PY

# 1. Spoke default: tenant realm, LiteLLM on, no control-api egress, no hub OAuth role management.
# shellcheck disable=SC2119
render > "$tmp/spoke.yaml"
python3 - "$tmp/spoke.yaml" <<'PY' || fail "spoke defaults drifted"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment")
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["OPENID_PROVIDER_URL"]["value"] == "https://auth.example.com/realms/client-alpha/.well-known/openid-configuration"
assert env["ENABLE_OPENAI_API"]["value"] == "true"
assert "ENABLE_OAUTH_ROLE_MANAGEMENT" not in env
assert env["OAUTH_AUTO_REDIRECT"]["value"] == "false"
assert "ENABLE_OAUTH_BACKCHANNEL_LOGOUT" not in env
assert "WEBUI_AUTH_SIGNOUT_REDIRECT_URL" not in env
assert "CONTENT_SECURITY_POLICY" not in env
assert "JWT_EXPIRES_IN" not in env
nps = {d["metadata"]["name"]: d["spec"] for d in docs if d["kind"] == "NetworkPolicy"}
assert not any(
    any(p.get("podSelector", {}).get("matchLabels", {}).get("app.kubernetes.io/name") == "keycloak" for p in r.get("from", []))
    for r in nps["module-open-webui-ingress"]["ingress"]
), "spoke must not allow keycloak ingress"
eg = nps["module-open-webui-egress"]["egress"]
assert not any(
    any(p.get("podSelector", {}).get("matchLabels", {}).get("app.kubernetes.io/name") == "control-api" for p in r.get("to", []))
    for r in eg
), "spoke must not allow egress to control-api"
print("spoke defaults unchanged ok")
PY

# 2. Hub profile with bootstrap/values/hub-chat.yaml + neutral coordinates.
HUB_VALUES="$REPO_DIR/fleet-template/bootstrap/values/hub-chat.yaml"
"${HELM}" template hub-chat "${CHART_DIR}" -f "$HUB_VALUES" \
  --set module.hostname=chat.hub.example.test \
  --set hub.pulsePublicUrl=https://pulse.hub.example.test \
  --set 'hub.frameAncestors[0]=https://pulse.hub.example.test' \
  --set platform.keycloak.url=https://auth.example.test \
  --set database.host=10.0.0.5 \
  --set 'network.database.cidrs[0]=10.0.0.5/32' \
  --set network.database.egress=true \
  --set 'network.keycloak.cidrs[0]=198.51.100.7/32' \
  --set sidecar.backupBucket=example-hub-backups \
  --set tools.image=registry.example.com/axle/module-tools@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  > "$tmp/hub.yaml"

python3 - "$tmp/hub.yaml" <<'PY' || fail "hub profile render contract"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]

# Namespace & secrets: hub namespace, ClusterSecretStore, platform--hub-chat--, no OPENWEBUI_LLM_KEY, no hubHandoff.
for d in docs:
    assert d["metadata"]["namespace"] == "hub", (d["kind"], d["metadata"])
assert not any(d["kind"] == "SecretStore" for d in docs), "hub profile uses ClusterSecretStore, no hubHandoff SecretStore"
ess = {d["metadata"]["name"]: d["spec"] for d in docs if d["kind"] == "ExternalSecret"}
assert set(ess) == {"module-open-webui-db", "module-open-webui-secrets"}, set(ess)
assert ess["module-open-webui-db"]["secretStoreRef"] == {"kind": "ClusterSecretStore", "name": "axle-platform"}
assert ess["module-open-webui-db"]["data"][0]["remoteRef"]["key"] == "platform--hub-chat--OPENWEBUI_DB_PASSWORD"
assert ess["module-open-webui-secrets"]["secretStoreRef"] == {"kind": "ClusterSecretStore", "name": "axle-platform"}
sec_keys = [x["remoteRef"]["key"] for x in ess["module-open-webui-secrets"]["data"]]
assert sec_keys == ["platform--hub-chat--OPENWEBUI_SECRET_KEY"], sec_keys

# Deployment env: hub realm, OIDC RBAC, no model connections, F22/N15 switches, CSP frame-ancestors.
dep = next(d for d in docs if d["kind"] == "Deployment")
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["OAUTH_CLIENT_SECRET"]["valueFrom"]["secretKeyRef"] == {"name": "keycloak-client-hub-chat", "key": "clientSecret"}
assert "RAG_OPENAI_API_KEY" not in env and "RAG_OPENAI_API_BASE_URL" not in env
assert "OPENWEBUI_LLM_KEY" not in env and "OPENWEBUI_AGENTS_TOKEN" not in env

want = {
    "ENABLE_PERSISTENT_CONFIG": "false",
    "ENABLE_OAUTH_PERSISTENT_CONFIG": "false",
    "CONTENT_SECURITY_POLICY": "frame-ancestors 'self' https://pulse.hub.example.test",
    "ENABLE_OPENAI_API": "false",
    "OPENAI_API_BASE_URLS": "",
    "OPENAI_API_KEYS": "",
    "ENABLE_OLLAMA_API": "false",
    "OLLAMA_BASE_URL": "",
    "ENABLE_DIRECT_CONNECTIONS": "false",
    "BYPASS_MODEL_ACCESS_CONTROL": "false",
    "WEBUI_AUTH": "true",
    "ENABLE_SIGNUP": "false",
    "ENABLE_LOGIN_FORM": "false",
    "ENABLE_API_KEY": "false",
    "ENABLE_API_KEYS": "false",
    "DEFAULT_USER_ROLE": "pending",
    "JWT_EXPIRES_IN": "12h",
    "OPENID_PROVIDER_URL": "https://auth.example.test/realms/hub/.well-known/openid-configuration",
    "OAUTH_CLIENT_ID": "hub-chat",
    "OAUTH_AUTO_REDIRECT": "true",
    "ENABLE_OAUTH_BACKCHANNEL_LOGOUT": "true",
    "WEBUI_AUTH_SIGNOUT_REDIRECT_URL": "https://pulse.hub.example.test/api/auth/federated-logout",
    "ENABLE_OAUTH_ROLE_MANAGEMENT": "true",
    "OAUTH_ROLES_CLAIM": "groups",
    "OAUTH_ALLOWED_ROLES": "hub-admins",
    "OAUTH_ADMIN_ROLES": "hub-chat-admins",
    "ENABLE_OAUTH_GROUP_MANAGEMENT": "true",
    "ENABLE_OAUTH_GROUP_CREATION": "true",
    "OAUTH_GROUPS_CLAIM": "groups",
    "ENABLE_TITLE_GENERATION": "false",
    "ENABLE_TAGS_GENERATION": "false",
    "ENABLE_FOLLOW_UP_GENERATION": "false",
    "ENABLE_AUTOCOMPLETE_GENERATION": "false",
    "ENABLE_SEARCH_QUERY_GENERATION": "false",
    "ENABLE_RETRIEVAL_QUERY_GENERATION": "false",
    "ENABLE_VOICE_MODE_PROMPT": "false",
    "ENABLE_EVALUATION_ARENA_MODELS": "false",
    "ENABLE_NOTES": "false",
    "USER_PERMISSIONS_FEATURES_NOTES": "false",
    "ENABLE_AUTOMATIONS": "false",
    "USER_PERMISSIONS_FEATURES_AUTOMATIONS": "false",
    "ENABLE_MEMORIES": "false",
    "USER_PERMISSIONS_FEATURES_MEMORIES": "false",
    "ENABLE_CODE_EXECUTION": "false",
    "ENABLE_CODE_INTERPRETER": "false",
    "USER_PERMISSIONS_FEATURES_CODE_INTERPRETER": "false",
    "USER_PERMISSIONS_CHAT_CALL": "false",
    "USER_PERMISSIONS_CHAT_TEMPORARY": "false",
    "USER_PERMISSIONS_CHAT_MULTIPLE_MODELS": "false",
    "USER_PERMISSIONS_CHAT_SHARE": "false",
    "USER_PERMISSIONS_CHAT_ALLOW_PUBLIC_SHARING": "false",
    "USER_PERMISSIONS_CHAT_ALLOW_OPEN_SHARING": "false",
    "ENABLE_COMMUNITY_SHARING": "false",
    "USER_PERMISSIONS_CHAT_EXPORT": "false",
    "ENABLE_ADMIN_EXPORT": "false",
    "ENABLE_MESSAGE_RATING": "false",
    "USER_PERMISSIONS_CHAT_RATE_RESPONSE": "false",
    "ENABLE_ADMIN_CHAT_ACCESS": "false",
    "ENABLE_CHANNELS": "false",
    "USER_PERMISSIONS_FEATURES_CHANNELS": "false",
    "OFFLINE_MODE": "true",
    "HF_HUB_OFFLINE": "1",
    "BYPASS_EMBEDDING_AND_RETRIEVAL": "true",
    "BYPASS_WEB_SEARCH_EMBEDDING_AND_RETRIEVAL": "true",
    "BYPASS_WEB_SEARCH_WEB_LOADER": "true",
    "CONTENT_EXTRACTION_ENGINE": "",
    "RAG_EMBEDDING_ENGINE": "",
    "PDF_EXTRACT_IMAGES": "false",
    "ENABLE_VERSION_UPDATE_CHECK": "false",
    "ENABLE_WEB_SEARCH": "false",
    "ENABLE_IMAGE_GENERATION": "false",
}
for k, v in want.items():
    assert k in env, f"missing env {k}"
    assert env[k].get("value") == v, f"{k}: expected {v!r}, got {env[k]!r}"

# NetworkPolicies: egress admits control-api:8080 and keycloak, NOT llm-proxy:4000; hooks skip llm-proxy; DB egress present.
nps = {d["metadata"]["name"]: d["spec"] for d in docs if d["kind"] == "NetworkPolicy"}
assert any(
    r["ports"] == [{"port": 8080, "protocol": "TCP"}]
    and r["from"] == [{"namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "platform"}},
                       "podSelector": {"matchLabels": {"app.kubernetes.io/name": "keycloak"}}}]
    for r in nps["module-open-webui-ingress"]["ingress"]
), f"missing keycloak back-channel logout ingress: {nps['module-open-webui-ingress']['ingress']}"
assert "module-open-webui-cloudsql-egress" in nps
eg = nps["module-open-webui-egress"]["egress"]
assert any(
    r["ports"] == [{"port": 8080, "protocol": "TCP"}]
    and r["to"] == [{"namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "platform"}},
                     "podSelector": {"matchLabels": {"app.kubernetes.io/name": "control-api"}}}]
    for r in eg
), f"missing control-api egress: {eg}"
for np_name in ("module-open-webui-egress", "module-open-webui-hooks-egress"):
    assert not any(
        any(p.get("port") == 4000 for p in r.get("ports", []))
        for r in nps[np_name]["egress"]
    ), f"{np_name} must not allow llm-proxy egress in hub profile"

# PostSync verify Job: skips models and agents, does not reference OPENWEBUI_LLM_KEY or LLM_PROXY_URL.
verify = next(d for d in docs if d["kind"] == "Job" and d["metadata"]["labels"]["axle.dev/hook"] == "verify")
venv = {e["name"]: e for e in verify["spec"]["template"]["spec"]["containers"][0]["env"]}
assert venv["CHECK_MODELS"]["value"] == "false"
assert venv["CHECK_AGENTS"]["value"] == "false"
assert "LLM_KEY" not in venv and "LLM_PROXY_URL" not in venv
assert venv["OIDC_ISSUER"]["value"] == "https://auth.example.test/realms/hub"
print("hub profile render contract ok")
PY

# 3. Default frameAncestors (empty) emits frame-ancestors 'self' only.
"${HELM}" template hub-chat "${CHART_DIR}" -f "$HUB_VALUES" \
  --set module.hostname=chat.hub.example.test \
  --set hub.pulsePublicUrl=https://pulse.hub.example.test \
  --set platform.keycloak.url=https://auth.example.test \
  --set database.host=10.0.0.5 \
  --set sidecar.backupBucket=example-hub-backups \
  --set tools.image=registry.example.com/axle/module-tools@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  > "$tmp/hub-default-csp.yaml"
assert_grep "value: \"frame-ancestors 'self'\"" "$tmp/hub-default-csp.yaml" "default hub CSP frame-ancestors"

# 4. Fail-closed guards on hub profile.
hub_render() {
  "${HELM}" template hub-chat "${CHART_DIR}" -f "$HUB_VALUES" \
    --set module.hostname=chat.hub.example.test \
    --set hub.pulsePublicUrl=https://pulse.hub.example.test \
    --set platform.keycloak.url=https://auth.example.test \
    --set database.host=10.0.0.5 \
    --set sidecar.backupBucket=example-hub-backups \
    --set tools.image=registry.example.com/axle/module-tools@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
    "$@" >/dev/null 2>"$tmp/err"
}
! hub_render --set agents.enabled=true || fail "hub + agents.enabled must fail"
grep -q 'agents.enabled' "$tmp/err" || fail "expected agents.enabled error: $(cat "$tmp/err")"
! hub_render --set rag.enabled=true || fail "hub + rag.enabled must fail"
grep -q 'rag.enabled' "$tmp/err" || fail "expected rag.enabled error: $(cat "$tmp/err")"
! hub_render --set sso.enabled=false || fail "hub + sso.enabled=false must fail"
grep -q 'sso.enabled' "$tmp/err" || fail "expected sso.enabled error: $(cat "$tmp/err")"
! hub_render --set openWebui.persistentConfig=true || fail "hub + persistentConfig=true must fail"
grep -q 'persistentConfig' "$tmp/err" || fail "expected persistentConfig error: $(cat "$tmp/err")"
! hub_render --set openWebui.offline=false || fail "hub + offline=false must fail"
grep -q 'offline' "$tmp/err" || fail "expected offline error: $(cat "$tmp/err")"
! hub_render --set hub.sessionExpiresIn=24h || fail "hub session > maxSessionSeconds must fail"
grep -q 'maxSessionSeconds' "$tmp/err" || fail "expected maxSessionSeconds error: $(cat "$tmp/err")"
! hub_render --set 'hub.signOutRedirectUrl=http://insecure.example.test/logout' || fail "insecure signOutRedirectUrl must fail"
grep -q 'hub.signOutRedirectUrl' "$tmp/err" || fail "expected hub.signOutRedirectUrl error: $(cat "$tmp/err")"
! hub_render --set hub.pulsePublicUrl= || fail "empty hub.pulsePublicUrl must fail"
grep -q 'hub.pulsePublicUrl' "$tmp/err" || fail "expected hub.pulsePublicUrl error: $(cat "$tmp/err")"
! hub_render --set 'hub.pulsePublicUrl=http://pulse.hub.example.test' || fail "insecure hub.pulsePublicUrl must fail"
grep -q 'hub.pulsePublicUrl' "$tmp/err" || fail "expected hub.pulsePublicUrl error: $(cat "$tmp/err")"
# Valid explicit hub.signOutRedirectUrl override renders WEBUI_AUTH_SIGNOUT_REDIRECT_URL.
"${HELM}" template hub-chat "${CHART_DIR}" -f "$HUB_VALUES" \
  --set hub.signOutRedirectUrl=https://pulse.example.test/api/auth/federated-logout \
  --set hub.pulsePublicUrl= \
  --set module.hostname=chat.hub.example.test \
  --set platform.keycloak.url=https://auth.example.test \
  --set database.host=10.0.0.5 \
  --set sidecar.backupBucket=example-hub-backups \
  --set tools.image=registry.example.com/axle/module-tools@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  > "$tmp/hub-signout-override.yaml" || fail "valid hub.signOutRedirectUrl override must render"
python3 - "$tmp/hub-signout-override.yaml" <<'PY' || fail "explicit hub.signOutRedirectUrl env mismatch"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment")
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["WEBUI_AUTH_SIGNOUT_REDIRECT_URL"] == "https://pulse.example.test/api/auth/federated-logout", env.get("WEBUI_AUTH_SIGNOUT_REDIRECT_URL")
print("explicit hub.signOutRedirectUrl render ok")
PY
# Explicit sso.autoRedirect=false overrides hub default.
"${HELM}" template hub-chat "${CHART_DIR}" -f "$HUB_VALUES" \
  --set sso.autoRedirect=false \
  --set module.hostname=chat.hub.example.test \
  --set hub.pulsePublicUrl=https://pulse.hub.example.test \
  --set platform.keycloak.url=https://auth.example.test \
  --set database.host=10.0.0.5 \
  --set sidecar.backupBucket=example-hub-backups \
  --set tools.image=registry.example.com/axle/module-tools@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  > "$tmp/hub-no-autoredirect.yaml"
assert_grep 'name: OAUTH_AUTO_REDIRECT' "$tmp/hub-no-autoredirect.yaml" "OAUTH_AUTO_REDIRECT present"
grep -A1 'name: OAUTH_AUTO_REDIRECT' "$tmp/hub-no-autoredirect.yaml" | grep -q 'value: "false"' || fail "explicit sso.autoRedirect=false must override hub default"
! hub_render --set hub.sessionExpiresIn=-1 || fail "hub session -1 must fail"
grep -q 'sessionExpiresIn' "$tmp/err" || fail "expected sessionExpiresIn error: $(cat "$tmp/err")"
! hub_render --set 'hub.frameAncestors[0]=http://pulse.hub.example.test' || fail "non-https frameAncestors must fail"
grep -q 'frameAncestors' "$tmp/err" || fail "expected frameAncestors error: $(cat "$tmp/err")"
! hub_render --set 'hub.frameAncestors[0]=https://*.hub.example.test' || fail "wildcard frameAncestors must fail"
grep -q 'frameAncestors' "$tmp/err" || fail "expected wildcard frameAncestors error: $(cat "$tmp/err")"

# 5. verify.sh runs with CHECK_MODELS=false and no LLM_PROXY_URL / LLM_KEY (stubbed curl).
mkdir -p "$tmp/bin"
cat > "$tmp/bin/curl" <<'STUB'
#!/usr/bin/env bash
url="${*: -1}"
case "$url" in
  */health|*/health/db) printf '200' ;;
  */api/config) printf '{"version":"0.11.3","oauth":{"providers":{"oidc":"SSO"}},"features":{"enable_signup":false,"enable_login_form":false}}' ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$tmp/bin/curl"
PATH="$tmp/bin:$PATH" APP_URL=http://open-webui.hub.svc.cluster.local:8080 \
  OIDC_ISSUER=https://auth.example.test/realms/hub \
  CHECK_MODELS=false CHECK_AGENTS=false \
  bash "${MODULE_DIR}/verify/verify.sh" > "$tmp/verify.out" || fail "hub verify.sh failed: $(cat "$tmp/verify.out")"
assert_grep 'PASS models: check skipped \(CHECK_MODELS=false\)' "$tmp/verify.out" "verify skipped models"
assert_grep 'commissioned: all checks green' "$tmp/verify.out" "verify green"

# 6. In-cluster PostSync Hub Chat Pipe reconciler (hub.pipes): reconciliation is off by default,
# fail-closed on spokes and bad persona lists, renders non-hook ConfigMap + PostSync wave 1 Job
# when enabled. With hub.pipes.enabled=false the hub profile renders the same Job in read-only
# report mode so a stale hub_admin_assistant Pipe is reported (#2802). Spokes render neither.
assert_not_grep 'hub-pipes' "$tmp/spoke.yaml" "non-hub profile must render no hub-pipes object"
python3 - "$tmp/hub.yaml" <<'PY' || fail "hub.pipes report-only render contract"
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "module-open-webui-hub-pipes")
assert "argocd.argoproj.io/hook" not in (cm["metadata"].get("annotations") or {}), "ConfigMap must be non-hook so a new bundled Pipe marks the app OutOfSync"
assert set(cm["data"]) == {"pipes-config.json", "reconcile_pipes.py", "hub_admin_assistant.py"}, set(cm["data"])
assert json.loads(cm["data"]["pipes-config.json"]) == {"reportOnly": True, "failOnStale": False}
assert "def run_report_only" in cm["data"]["reconcile_pipes.py"]
job = next(d for d in docs if d["kind"] == "Job" and d["metadata"]["name"] == "module-open-webui-hub-pipes")
assert job["metadata"]["labels"]["axle.dev/hub-pipes-mode"] == "report"
ann = job["metadata"]["annotations"]
assert ann["argocd.argoproj.io/hook"] == "PostSync" and ann["argocd.argoproj.io/sync-wave"] == "1"
assert ann["argocd.argoproj.io/hook-delete-policy"] == "BeforeHookCreation", "Job (and its log) must outlive the sync"
pod_spec = job["spec"]["template"]["spec"]
assert pod_spec["automountServiceAccountToken"] is False
c = pod_spec["containers"][0]
assert c["command"] == ["python3", "/pipes/reconcile_pipes.py"]
assert c["securityContext"]["readOnlyRootFilesystem"] is True
print("hub.pipes report-only render contract ok")
PY
hub_report_render() {
  "${HELM}" template hub-chat "${CHART_DIR}" -f "$HUB_VALUES" \
    --set module.hostname=chat.hub.example.test \
    --set hub.pulsePublicUrl=https://pulse.hub.example.test \
    --set platform.keycloak.url=https://auth.example.test \
    --set database.host=10.0.0.5 \
    --set 'network.database.cidrs[0]=10.0.0.5/32' \
    --set network.database.egress=true \
    --set sidecar.backupBucket=example-hub-backups \
    --set tools.image=registry.example.com/axle/module-tools@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
    "$@"
}
# An inactive module keeps the ConfigMap and omits the Job; an uninstall renders neither.
hub_report_render --set module.enabled=false > "$tmp/hub-inactive.yaml" || fail "inactive hub render failed"
hub_report_render --set module.state=uninstall --set module.retainDataUntil=2099-01-01 > "$tmp/hub-uninstall.yaml" || fail "uninstall hub render failed"
python3 - "$tmp/hub-inactive.yaml" "$tmp/hub-uninstall.yaml" <<'PY' || fail "hub.pipes report-only inactive/uninstall render contract"
import sys, yaml
def named(path):
    return {d["kind"] for d in yaml.safe_load_all(open(path)) if d and d["metadata"]["name"] == "module-open-webui-hub-pipes"}
assert named(sys.argv[1]) == {"ConfigMap"}, f"module.enabled=false must keep the ConfigMap and omit the Job: {named(sys.argv[1])}"
assert named(sys.argv[2]) == set(), f"module.state=uninstall must render no hub-pipes object: {named(sys.argv[2])}"
print("hub.pipes report-only inactive/uninstall render contract ok")
PY
hub_report_render --set hub.pipes.driftReport.failOnStale=true > "$tmp/hub-report-fail.yaml"
assert_grep '"failOnStale": true' "$tmp/hub-report-fail.yaml" "failOnStale opt-in"
assert_grep '"reportOnly": true' "$tmp/hub-report-fail.yaml" "failOnStale stays report-only"
hub_report_render --set hub.pipes.driftReport.enabled=false > "$tmp/hub-report-off.yaml"
assert_not_grep 'hub-pipes' "$tmp/hub-report-off.yaml" "driftReport.enabled=false renders no hub-pipes object"
hub_report_render --set hub.pipes.enabled=true --set hub.pipes.driftReport.failOnStale=true > "$tmp/hub-reconcile.yaml"
assert_grep 'axle.dev/hub-pipes-mode: reconcile' "$tmp/hub-reconcile.yaml" "hub.pipes.enabled=true reconciles"
assert_not_grep '"reportOnly": true' "$tmp/hub-reconcile.yaml" "reconcile mode must not be report-only"
render --set hub.pipes.driftReport.failOnStale=true > "$tmp/spoke-report.yaml"
assert_not_grep 'hub-pipes' "$tmp/spoke-report.yaml" "non-hub profile ignores hub.pipes.driftReport"
! render --set hub.pipes.enabled=true >/dev/null 2>"$tmp/err" || fail "spoke + hub.pipes.enabled must fail"
grep -q 'hub.pipes.enabled requires hub.enabled=true' "$tmp/err" || fail "expected hub.enabled guard: $(cat "$tmp/err")"
! hub_render --set hub.pipes.enabled=true --set hub.pipes.hubAgents.enabled=true || fail "empty hubAgents.personas must fail"
grep -q 'personas must be non-empty' "$tmp/err" || fail "expected personas error: $(cat "$tmp/err")"
! hub_render --set hub.pipes.enabled=true --set hub.pipes.hubAgents.enabled=true \
  --set 'hub.pipes.hubAgents.personas[0].id=BAD_ID' || fail "invalid persona id must fail"
grep -q 'is invalid' "$tmp/err" || fail "expected invalid persona id error: $(cat "$tmp/err")"
! hub_render --set hub.pipes.enabled=true --set hub.pipes.hubAgents.enabled=true \
  --set 'hub.pipes.hubAgents.personas[0].id=main' --set 'hub.pipes.hubAgents.personas[1].id=main' || fail "duplicate persona must fail"
grep -q 'duplicates persona' "$tmp/err" || fail "expected duplicate persona error: $(cat "$tmp/err")"
! hub_render --set hub.pipes.enabled=true --set hub.pipes.hubAgents.enabled=true \
  --set 'hub.pipes.hubAgents.personas[0].id=main' \
  --set hub.pipes.hubAgents.maxTurnSeconds=600 --set hub.pipes.hubAgents.requestTimeoutSeconds=300 || fail "requestTimeoutSeconds < maxTurnSeconds must fail"
grep -q 'requestTimeoutSeconds' "$tmp/err" || fail "expected timeout error: $(cat "$tmp/err")"

# Coordinated HAA queue wait budget validation: opt-in maxQueueSeconds up to 1800, maxTurnSeconds up to 3600.
! hub_render --set hub.pipes.enabled=true --set hub.pipes.maxQueueSeconds=1801 || fail "hub.pipes.maxQueueSeconds > 1800 must fail"
grep -q 'maxQueueSeconds' "$tmp/err" || fail "expected maxQueueSeconds error: $(cat "$tmp/err")"
! hub_render --set hub.pipes.enabled=true --set hub.pipes.maxQueueSeconds=0 || fail "hub.pipes.maxQueueSeconds < 1 must fail"
grep -q 'maxQueueSeconds' "$tmp/err" || fail "expected maxQueueSeconds error: $(cat "$tmp/err")"
! hub_render --set hub.pipes.enabled=true --set hub.pipes.maxTurnSeconds=3601 || fail "hub.pipes.maxTurnSeconds > 3600 must fail"
grep -q 'maxTurnSeconds' "$tmp/err" || fail "expected maxTurnSeconds error: $(cat "$tmp/err")"
! hub_render --set hub.pipes.enabled=true --set hub.pipes.maxTurnSeconds=0 || fail "hub.pipes.maxTurnSeconds < 1 must fail"
grep -q 'maxTurnSeconds' "$tmp/err" || fail "expected maxTurnSeconds error: $(cat "$tmp/err")"
! hub_render --set hub.pipes.enabled=true --set hub.pipes.waitBufferSeconds=-1 || fail "hub.pipes.waitBufferSeconds < 0 must fail"
grep -q 'waitBufferSeconds' "$tmp/err" || fail "expected waitBufferSeconds error: $(cat "$tmp/err")"
! hub_render --set hub.pipes.enabled=true --set hub.pipes.waitBufferSeconds=601 || fail "hub.pipes.waitBufferSeconds > 600 must fail"
grep -q 'waitBufferSeconds' "$tmp/err" || fail "expected waitBufferSeconds error: $(cat "$tmp/err")"
! hub_render --set hub.pipes.enabled=true --set hub.pipes.pollIntervalSeconds=0 || fail "hub.pipes.pollIntervalSeconds <= 0 must fail"
grep -q 'pollIntervalSeconds' "$tmp/err" || fail "expected pollIntervalSeconds error: $(cat "$tmp/err")"

"${HELM}" template hub-chat "${CHART_DIR}" -f "$HUB_VALUES" \
  --set module.hostname=chat.hub.example.test \
  --set hub.pulsePublicUrl=https://pulse.hub.example.test \
  --set platform.keycloak.url=https://auth.example.test \
  --set database.host=10.0.0.5 \
  --set sidecar.backupBucket=example-hub-backups \
  --set tools.image=registry.example.com/axle/module-tools@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set hub.pipes.enabled=true \
  --set hub.pipes.maxQueueSeconds=1800 \
  --set hub.pipes.maxTurnSeconds=3600 \
  --set hub.pipes.waitBufferSeconds=90 \
  --set-string hub.pipes.pollIntervalSeconds=2.5 \
  > "$tmp/hub-pipes-1800.yaml"

python3 - "$tmp/hub-pipes-1800.yaml" <<'PY' || fail "hub.pipes 1800s queue wait / 3600s turn render contract"
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "module-open-webui-hub-pipes")
cfg = json.loads(cm["data"]["pipes-config.json"])
assert cfg["maxQueueSeconds"] == 1800, cfg
assert cfg["maxTurnSeconds"] == 3600, cfg
assert cfg["waitBufferSeconds"] == 90, cfg
assert cfg["pollIntervalSeconds"] == 2.5 and isinstance(cfg["pollIntervalSeconds"], float), cfg
print("hub.pipes 1800s queue wait / 3600s turn render ok")
PY

"${HELM}" template hub-chat "${CHART_DIR}" -f "$HUB_VALUES" \
  --set module.hostname=chat.hub.example.test \
  --set hub.pulsePublicUrl=https://pulse.hub.example.test \
  --set platform.keycloak.url=https://auth.example.test \
  --set database.host=10.0.0.5 \
  --set 'network.database.cidrs[0]=10.0.0.5/32' \
  --set network.database.egress=true \
  --set sidecar.backupBucket=example-hub-backups \
  --set tools.image=registry.example.com/axle/module-tools@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set hub.pipes.enabled=true \
  --set hub.pipes.hubAgents.enabled=true \
  --set 'hub.pipes.hubAgents.personas[0].id=main' \
  --set 'hub.pipes.hubAgents.personas[0].name=Hub Main' \
  --set 'hub.pipes.hubAgents.personas[0].description=Hub coordinator agent' \
  > "$tmp/hub-pipes.yaml"

python3 - "$tmp/hub-pipes.yaml" <<'PY' || fail "hub.pipes render contract"
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "module-open-webui-hub-pipes")
assert "argocd.argoproj.io/hook" not in (cm["metadata"].get("annotations") or {}), "ConfigMap must be non-hook so Argo detects OutOfSync"
assert cm["metadata"]["annotations"]["argocd.argoproj.io/sync-wave"] == "-9"
assert {"pipes-config.json", "reconcile_pipes.py", "hub_admin_assistant.py", "hub_agents.py"} <= set(cm["data"])
cfg = json.loads(cm["data"]["pipes-config.json"])
assert cfg["door"] == "openwebui" and cfg["adminGroup"] == "hub-admins"
assert cfg["controlApiUrl"] == "http://control-api.platform.svc.cluster.local:8080"
assert cfg["requireAdmin"] is False
assert cfg["maxQueueSeconds"] == 900 and cfg["maxTurnSeconds"] == 900 and cfg["waitBufferSeconds"] == 60
assert cfg["hubAgents"]["enabled"] is True and cfg["hubAgents"]["prune"] is True
assert cfg["hubAgents"]["personas"] == [{"id": "main", "name": "Hub Main", "description": "Hub coordinator agent"}]

job = next(d for d in docs if d["kind"] == "Job" and d["metadata"]["name"] == "module-open-webui-hub-pipes")
ann = job["metadata"]["annotations"]
assert ann["argocd.argoproj.io/hook"] == "PostSync"
assert ann["argocd.argoproj.io/hook-delete-policy"] == "BeforeHookCreation"
assert ann["argocd.argoproj.io/sync-wave"] == "1"
pod_meta = job["spec"]["template"]["metadata"]
assert pod_meta["labels"]["axle.dev/module-hook"] == "true"
assert pod_meta["labels"]["axle.dev/cloudsql-client"] == "true"
pod_spec = job["spec"]["template"]["spec"]
assert pod_spec["automountServiceAccountToken"] is False
assert pod_spec["serviceAccountName"] == "module-open-webui"
c = pod_spec["containers"][0]
assert "@sha256:" in c["image"]
assert c["command"] == ["python3", "/pipes/reconcile_pipes.py"]
assert c["securityContext"]["readOnlyRootFilesystem"] is True
assert c["securityContext"]["runAsNonRoot"] is True
assert c["securityContext"]["capabilities"]["drop"] == ["ALL"]
vols = {v["name"]: v for v in pod_spec["volumes"]}
assert "persistentVolumeClaim" not in vols["data"] and "emptyDir" in vols["data"], "Job must never mount RWO PVC"
assert vols["pipes"]["configMap"]["name"] == "module-open-webui-hub-pipes"
env = {e["name"]: e for e in c["env"]}
assert env["APP_URL"]["value"] == "http://open-webui.hub.svc.cluster.local:8080"
assert env["WEBUI_SECRET_KEY"]["valueFrom"]["secretKeyRef"] == {"name": "module-open-webui-secrets", "key": "OPENWEBUI_SECRET_KEY"}
assert "sslmode=require" in env["DATABASE_URL"]["value"]
print("hub.pipes render contract ok")
PY

# 7. hub.pipes on Azure carries database TLS verify-full + CA mount + workload identity pod label.
printf -- '-----BEGIN CERTIFICATE-----\nMIIBsampleNotARealCertificate\n-----END CERTIFICATE-----\n' > "$tmp/ca.pem"
"${HELM}" template hub-chat "${CHART_DIR}" -f "$HUB_VALUES" \
  --set cloud.provider=azure \
  --set tenant.azure.clientId=11111111-1111-1111-1111-111111111111 \
  --set secrets.azure.tenantId=00000000-0000-0000-0000-000000000000 \
  --set module.hostname=chat.hub.example.test \
  --set hub.pulsePublicUrl=https://pulse.hub.example.test \
  --set platform.keycloak.url=https://auth.example.test \
  --set database.host=psql-ax1-hub.postgres.database.azure.com \
  --set-file database.sslCa="$tmp/ca.pem" \
  --set 'network.database.cidrs[0]=10.40.16.0/24' \
  --set network.database.egress=true \
  --set sidecar.backupBucket=az://stax1hub/hub-backups \
  --set tools.image=registry.example.com/axle/module-tools@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set hub.pipes.enabled=true \
  > "$tmp/hub-pipes-azure.yaml"

python3 - "$tmp/hub-pipes-azure.yaml" <<'PY' || fail "hub.pipes azure TLS contract"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
job = next(d for d in docs if d["kind"] == "Job" and d["metadata"]["name"] == "module-open-webui-hub-pipes")
assert job["spec"]["template"]["metadata"]["labels"]["azure.workload.identity/use"] == "true"
c = job["spec"]["template"]["spec"]["containers"][0]
env = {e["name"]: e.get("value") for e in c["env"]}
assert env["PGSSLMODE"] == "verify-full" and env["PGSSLROOTCERT"] == "/etc/axle/db-ca/ca.crt"
assert "sslmode=verify-full&sslrootcert=/etc/axle/db-ca/ca.crt" in env["DATABASE_URL"]
mounts = {m["mountPath"]: m["name"] for m in c["volumeMounts"]}
assert mounts["/etc/axle/db-ca"] == "db-ca"
print("hub.pipes azure TLS contract ok")
PY

pass
