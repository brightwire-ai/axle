#!/usr/bin/env bash
# Control API rendering: off by default; on, it renders the Deployment with the
# control-api KSA, single app.kubernetes.io/name label, read-only root, digest
# pin enforced, ClusterRole limited to the directives ConfigMap name, no
# secrets/deployments verbs (externalsecrets get/list only in diagnostics), API-server egress policy only with CIDRs.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
render > "$out"
assert_eq "$(count_kind Deployment < "$out")" 0 "no Deployment when controlApi.enabled=false"

render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 \
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com \
  --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set 'controlApi.tenants[0].slug=alpha' --set 'controlApi.tenants[0].profile=lite' \
  --set 'controlApi.network.apiServerCidrs[0]=172.16.0.0/28' \
  > "$out"
assert_eq "$(count_kind Deployment < "$out")" 1 "one Deployment"
assert_eq "$(count_kind Service < "$out")" 1 "one Service"
assert_eq "$(count_kind ClusterRole < "$out")" 3 "three ClusterRoles (directives, discovery, diagnostics)"
assert_eq "$(count_kind ClusterRoleBinding < "$out")" 3 "three ClusterRoleBindings"
assert_grep 'name: axle-control-api-argo-refresh' "$out" "namespaced Argo refresh Role and binding"
assert_grep 'serviceAccountName: control-api' "$out" "control-api KSA"
assert_grep 'iam.gke.io/gcp-service-account: "control-api@example-project.iam.gserviceaccount.com"' "$out" "WI annotation"
assert_grep 'readOnlyRootFilesystem: true' "$out" "read-only root"
assert_grep 'resourceNames: \["axle-directives"\]' "$out" "ClusterRole scoped to the directives ConfigMap"
assert_grep 'resources: \["pods/log"\]' "$out" "diagnostics ClusterRole reads pod logs (capabilities plan 4.2)"
assert_grep 'apiGroups: \["argoproj.io"\]' "$out" "diagnostics ClusterRole reads Argo CD Applications"
assert_grep 'name: DIAG_PLATFORM_NAMESPACES' "$out" "diagnostics env rendered by default"
assert_not_grep 'LLM_PROXY_SYNC_MODE' "$out" "no LiteLLM management env unless controlApi.llmProxy.enabled"
assert_not_grep 'LITELLM_ADMIN_KEY' "$out" "no admin key env unless llm runners or LiteLLM management is on"
assert_grep 'value: "example-project-\{slug\}-audit"' "$out" "audit bucket template derived from project"
assert_grep 'slug: "alpha"' "$out" "roster seeded"
assert_grep 'axle-egress-control-api-apiserver' "$out" "API-server egress policy"
assert_grep 'NODE_EXTRA_CA_CERTS' "$out" "cluster CA for fetch"
assert_grep 'value: "https://\{slug\}-pulse.example.test"' "$out" "pulse render origin template from the hub domain (MS11)"
assert_grep 'name: HUB_PULSE_PERSONA' "$out" "hub Pulse consume persona (MS11)"
assert_grep 'name: ASSISTANT_AUTO_MODE_LEGACY_FALLBACK' "$out" "legacy Auto mode fallback env is rendered"
python3 - "$out" <<'PY' || fail "ASSISTANT_AUTO_MODE_LEGACY_FALLBACK defaults true"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment")
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env.get("ASSISTANT_AUTO_MODE_LEGACY_FALLBACK") == "true", env.get("ASSISTANT_AUTO_MODE_LEGACY_FALLBACK")
PY
assert_grep 'name: RESULT_DELIVERY' "$out" "result delivery flag is rendered"
python3 - "$out" <<'PY' || fail "result delivery is off unless controlApi.resultDelivery is true"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment")
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env.get("RESULT_DELIVERY") == "false", env.get("RESULT_DELIVERY")
PY
python3 - "$out" <<'PYSEATS' || fail "hub seats default to the Brightwire hub's seats"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment")
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["HUB_TRIAGE_PERSONA"] == "sonya-support", env.get("HUB_TRIAGE_PERSONA")
assert env["HUB_DEPLOYMENT_PERSONA"] == "diego-deployment", env.get("HUB_DEPLOYMENT_PERSONA")
PYSEATS
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
for d in docs:
    if d["kind"] in ("ClusterRole", "Role") and d["metadata"].get("labels", {}).get("axle.dev/component") == "control-api":
        for rule in d.get("rules", []):
            for res in rule["resources"]:
                assert res not in ("secrets", "deployments", "*"), f"{d['metadata']['name']} grants {res}"
                if res == "externalsecrets":
                    # Hub Pulse Secrets page: only the diagnostics ClusterRole, only get/list, only ESO's group.
                    assert d["kind"] == "ClusterRole" and d["metadata"]["name"].endswith("-diagnostics"), f"{d['metadata']['name']} grants externalsecrets"
                    assert rule == {"apiGroups": ["external-secrets.io"], "resources": ["externalsecrets"], "verbs": ["get", "list"]}, rule
            for grp in rule["apiGroups"]:
                if grp == "external-secrets.io":
                    assert rule["resources"] == ["externalsecrets"], f"{d['metadata']['name']} grants ESO {rule['resources']}"
                assert grp != "*", f"{d['metadata']['name']} grants apiGroup *"
            assert not ({"create", "delete", "update", "deletecollection"} & set(rule["verbs"])), f"{d['metadata']['name']} has create/delete/update verbs"
diag = [d for d in docs if d["kind"] == "ClusterRole" and d["metadata"]["name"] == "axle-control-api-diagnostics"]
assert len(diag) == 1
assert sum(1 for r in diag[0]["rules"] if "externalsecrets" in r["resources"]) == 1, "diagnostics ClusterRole reads ExternalSecrets once"
directives = [d for d in docs if d["kind"] == "ClusterRole" and d["metadata"]["name"] == "axle-control-api-directives"]
assert len(directives) == 1
assert not any("externalsecrets" in r["resources"] or "external-secrets.io" in r["apiGroups"] for r in directives[0]["rules"]), "directives ClusterRole must not read ExternalSecrets"
diag_bind = [d for d in docs if d["kind"] == "ClusterRoleBinding" and d["roleRef"]["name"] == "axle-control-api-diagnostics"]
assert len(diag_bind) == 1 and diag_bind[0]["subjects"] == [{"kind": "ServiceAccount", "name": "control-api", "namespace": "platform"}], diag_bind
refresh = [d for d in docs if d["kind"] == "Role" and d["metadata"]["name"].endswith("-argo-refresh")]
assert len(refresh) == 1 and refresh[0]["metadata"]["namespace"] == "argocd"
assert refresh[0]["rules"] == [{"apiGroups": ["argoproj.io"], "resources": ["applications"], "verbs": ["patch"]}]
assert any(d["kind"] == "RoleBinding" and d["metadata"]["name"] == refresh[0]["metadata"]["name"] and d["metadata"]["namespace"] == "argocd" for d in docs)
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
labels = dep["spec"]["template"]["metadata"]["labels"]
assert labels["app.kubernetes.io/name"] == "control-api"
# Same contract as the runner Job pod: a scale-down must not delete this pod.
assert dep["spec"]["template"]["metadata"]["annotations"]["cluster-autoscaler.kubernetes.io/safe-to-evict"] == "false"
assert dep["spec"]["template"]["spec"]["automountServiceAccountToken"] is False
print("control-api rbac and pod checks ok")
PY

# Diagnostics off: no third ClusterRole, DIAG_ENABLED=false; LiteLLM management on: admin key env + ExternalSecret
# once (shared with runners.llm), sync env, no plaintext (docs/plan/llm-proxy-management-plan.md 4.1).
render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set controlApi.diagnostics.enabled=false \
  --set controlApi.llmProxy.enabled=true --set controlApi.llmProxy.syncMode=auto --set controlApi.llmProxy.syncSeconds=120 \
  > "$out"
assert_eq "$(count_kind ClusterRole < "$out")" 2 "diagnostics off renders two ClusterRoles"
assert_not_grep 'argo-refresh' "$out" "diagnostics off removes Argo refresh Role and binding"
assert_not_grep 'resources: \["externalsecrets"\]' "$out" "diagnostics off: no ExternalSecrets read"
assert_grep 'key: "platform--control-api--LITELLM_ADMIN_KEY"' "$out" "LiteLLM admin key remoteRef"
assert_eq "$(grep -c 'name: LITELLM_ADMIN_KEY$' "$out")" 1 "admin key env rendered exactly once"
python3 - "$out" <<'PYL' || fail "llm-proxy management env"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["LITELLM_ADMIN_KEY"]["valueFrom"]["secretKeyRef"] == {"name": "control-api-litellm-admin", "key": "LITELLM_ADMIN_KEY", "optional": True}, env["LITELLM_ADMIN_KEY"]
assert env["LLM_PROXY_SYNC_MODE"]["value"] == "auto" and env["LLM_PROXY_SYNC_SECONDS"]["value"] == "120"
assert env["LLM_PROXY_MANAGED_ALIASES"]["value"] == "tenant-*,hub-agents" and env["LLM_PROXY_EXCLUDE_ALIASES"]["value"] == "reviewer"
assert env["LLM_PROXY_URL"]["value"] == "http://llm-proxy.platform.svc.cluster.local:4000"
assert env["DIAG_ENABLED"]["value"] == "false"
# Budget reconcile (docs/prd/budget-control-plane.md phase 1): off by default, so an image roll writes nothing to LiteLLM.
assert env["LLM_BUDGET_SYNC_MODE"]["value"] == "off", env["LLM_BUDGET_SYNC_MODE"]
assert env["LLM_BUDGET_SYNC_SECONDS"]["value"] == "300" and env["LLM_BUDGET_ALERT_PERCENT"]["value"] == "80"
assert env["LLM_BUDGET_HUB_VALUES_PATH"]["value"] == "hub/agents-values.yaml"
assert env["LLM_BUDGET_HUB_SHARED_ALIASES"]["value"] == "hub-agents" and env["LLM_BUDGET_HUB_PERSONA_PREFIX"]["value"] == "hub-"
assert env["LLM_BUDGET_HUB_SERVICE_KEYS"]["value"] == "{}", env.get("LLM_BUDGET_HUB_SERVICE_KEYS")
names = [e["name"] for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]]
assert len(names) == len(set(names)), "duplicate env names"
print("llm-proxy management env ok")
PYL

# Budget reconcile values reach the env; the schema refuses an unknown mode and an alert percent of 100.
render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set controlApi.llmProxy.enabled=true --set controlApi.llmProxy.budgets.syncMode=auto --set controlApi.llmProxy.budgets.syncSeconds=600 \
  --set controlApi.llmProxy.budgets.alertPercent=70 --set 'controlApi.llmProxy.budgets.hubSharedAliases={hub-agents,hub-shared}' \
  --set controlApi.llmProxy.budgets.hubServiceKeys.reviewer.monthlyUsd=50 \
  --set controlApi.llmProxy.budgets.hubServiceKeys.reviewer.softAlertPercent=80 \
  --set controlApi.llmProxy.budgets.hubServiceKeys.reviewer.hardStop=false \
  --set controlApi.llmProxy.budgets.hubServiceKeys.mcp-image-gen.monthlyUsd=50 \
  --set controlApi.llmProxy.budgets.hubServiceKeys.mcp-image-gen.hardStop=false \
  > "$out"
python3 - "$out" <<'PYB' || fail "budget reconcile env"
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["LLM_BUDGET_SYNC_MODE"] == "auto" and env["LLM_BUDGET_SYNC_SECONDS"] == "600" and env["LLM_BUDGET_ALERT_PERCENT"] == "70", env
assert env["LLM_BUDGET_HUB_SHARED_ALIASES"] == "hub-agents,hub-shared", env
assert env["LLM_PROXY_EXCLUDE_ALIASES"] == "reviewer", "model-allowlist excludeAliases stays reviewer"
svc_keys = json.loads(env["LLM_BUDGET_HUB_SERVICE_KEYS"])
assert svc_keys == {
    "reviewer": {"monthlyUsd": 50, "softAlertPercent": 80, "hardStop": False},
    "mcp-image-gen": {"monthlyUsd": 50, "hardStop": False},
}, svc_keys
print("budget reconcile env ok")
PYB
budget_base=(--set controlApi.enabled=true
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
  --set controlApi.db.host=10.0.0.5 --set controlApi.llmProxy.enabled=true)
render "${budget_base[@]}" --set controlApi.llmProxy.budgets.syncMode=manual --set controlApi.llmProxy.budgets.alertPercent=99 >/dev/null || fail "valid budgets values refused"
if render "${budget_base[@]}" --set controlApi.llmProxy.budgets.syncMode=always >/dev/null 2>&1; then fail "schema accepted budgets.syncMode=always"; fi
if render "${budget_base[@]}" --set controlApi.llmProxy.budgets.alertPercent=100 >/dev/null 2>&1; then fail "schema accepted budgets.alertPercent=100"; fi
if render "${budget_base[@]}" --set controlApi.llmProxy.budgets.unknownKey=1 >/dev/null 2>&1; then fail "schema accepted an unknown budgets key"; fi
if render "${budget_base[@]}" --set controlApi.llmProxy.budgets.hubServiceKeys.runner-abc.monthlyUsd=50 >/dev/null 2>&1; then fail "schema accepted runner-* in hubServiceKeys"; fi
if render "${budget_base[@]}" --set controlApi.llmProxy.budgets.hubServiceKeys.tenant-acme.monthlyUsd=50 >/dev/null 2>&1; then fail "schema accepted tenant-* in hubServiceKeys"; fi
if render "${budget_base[@]}" --set controlApi.llmProxy.budgets.hubServiceKeys.reviewer.monthlyUsd=0 >/dev/null 2>&1; then fail "schema accepted monthlyUsd=0 in hubServiceKeys"; fi
render "${budget_base[@]}" \
  --set budgets.monthlyUsd=2000 --set budgets.softAlertPercent=80 --set budgets.hardStop=false \
  --set budgets.serviceKeys.reviewer.monthlyUsd=50 --set budgets.serviceKeys.reviewer.hardStop=false \
  --set budgets.serviceKeys.mcp-image-gen.monthlyUsd=50 --set budgets.serviceKeys.mcp-image-gen.hardStop=false \
  >/dev/null || fail "valid top-level budgets.serviceKeys refused"
if render "${budget_base[@]}" --set budgets.serviceKeys.runner-abc.monthlyUsd=50 >/dev/null 2>&1; then fail "schema accepted runner-* in top-level budgets.serviceKeys"; fi

# Feature gates: fleet PRs, chat, tenant JWT, LiteLLM webhook render their ExternalSecrets,
# env and the llm-proxy ingress allow; the governed gateway mounts the public key; the
# llm-proxy webhook Secret carries the URL template with the secret from ESO, never a value.
render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set controlApi.fleet.enabled=true --set controlApi.fleet.repo=example-org/example-fleet \
  --set controlApi.chat.enabled=true --set controlApi.chat.team=example-team \
  --set controlApi.tenantJwt.enabled=true --set controlApi.litellmWebhook.enabled=true \
  --set llmProxy.webhook.enabled=true \
  --set governedGateway.enabled=true --set governedGateway.tenantJwt.enabled=true \
  --set governedGateway.image=registry.example.com/axle/governed-gateway@sha256:2222222222222222222222222222222222222222222222222222222222222222 \
  > "$out"
assert_eq "$(count_kind ExternalSecret < "$out")" 16 "ten platform (incl. the keycloak identity-provider credentials) + four control-api gates + llm-proxy webhook + gateway public key"
assert_grep 'key: "platform--control-api--GITHUB_APP_PRIVATE_KEY"' "$out" "github app key remoteRef"
assert_grep 'key: "platform--control-api--MATTERMOST_BOT_TOKEN"' "$out" "chat bot token remoteRef"
assert_grep 'key: "platform--control-api--TENANT_JWT_SIGNING_KEY"' "$out" "tenant jwt signing key remoteRef"
assert_grep 'key: "platform--control-api--TENANT_JWT_PUBLIC_KEY"' "$out" "tenant jwt public key remoteRef (gateway)"
assert_grep 'key: "platform--llm-proxy--WEBHOOK_SECRET"' "$out" "webhook secret remoteRef"
assert_grep 'WEBHOOK_URL: "http://control-api.platform.svc.cluster.local:8080/api/hooks/litellm\?secret=\{\{ .WEBHOOK_SECRET \| urlquery \}\}"' "$out" "webhook URL assembled by the ESO template"
assert_grep 'value: "example-org/example-fleet"' "$out" "FLEET_REPO"
grep -A1 'name: GITHUB_APP_SLUG' "$out" | grep -q 'value: "fleet-repo"' || fail "GITHUB_APP_SLUG defaults to the shipped App"
render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set controlApi.fleet.enabled=true --set controlApi.fleet.repo=example-org/example-fleet \
  --set controlApi.fleet.appSlug=example-fleet-app \
  | grep -A1 'name: GITHUB_APP_SLUG' | grep -q 'value: "example-fleet-app"' || fail "controlApi.fleet.appSlug renders GITHUB_APP_SLUG"
assert_grep 'value: "https://hub-threads.example.test"' "$out" "MATTERMOST_URL defaults to the hub Mattermost hostname"
assert_grep 'axle-ingress-control-api-llm-proxy' "$out" "llm-proxy -> control-api ingress allow"
assert_not_grep 'ingress-control-api-gateway-roster' "$out" "roster ingress stays off unless specialistRoster.enabled"
assert_grep 'TENANT_JWT_PUBLIC_KEY_FILE' "$out" "gateway verifies tenant JWTs"
assert_grep 'mountPath: /etc/governed-gateway/tenant-jwt' "$out" "gateway mounts the public key"
assert_not_grep 'GITHUB_APP_PRIVATE_KEY:' "$out" "no secret value rendered"
assert_not_grep 'REPOS_ALLOWLIST' "$out" "no repository access env without an allowlist"
assert_grep 'name: SPOKE_ISSUE_ENABLED' "$out" "spoke filing is configured on every deployment"
assert_grep 'value: "true"' "$out" "spoke filing defaults on"
assert_not_grep 'SPOKE_ISSUE_OPT_OUT' "$out" "no spoke is opted out by default"
assert_not_grep 'SPOKE_ISSUE_FILING' "$out" "the old per-spoke allowlist is gone"
assert_not_grep 'REPOS_MERGE_' "$out" "no merge-gate env without an allowlist"

assert_not_grep 'SWEEP_' "$out" "no project sweep env without sweep tenants"
assert_not_grep 'FASTPATH_' "$out" "no fast path env without sweep tenants"
assert_not_grep 'MENTION_ROUTER' "$out" "mention router stays off unless mentionRouter.enabled"

# Planka webhook (plan C22): secret from Secret Manager platform--control-api--PLANKA_WEBHOOK_SECRET; fast path off renders false.
render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set controlApi.sweep.tenants.alpha.enabled=true --set controlApi.fastPath.enabled=false --set controlApi.fastPath.intervalSeconds=120 \
  --set controlApi.plankaWebhook.enabled=true \
  --set controlApi.githubWebhook.enabled=true \
  > "$out"
assert_grep 'key: "platform--control-api--PLANKA_WEBHOOK_SECRET"' "$out" "planka webhook secret remoteRef"
assert_grep 'key: "platform--control-api--GITHUB_WEBHOOK_SECRET"' "$out" "github webhook secret remoteRef"
python3 - "$out" <<'PYS' || fail "planka webhook / fast path env"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["PLANKA_WEBHOOK_SECRET"]["valueFrom"]["secretKeyRef"] == {"name": "control-api-planka-webhook", "key": "PLANKA_WEBHOOK_SECRET"}, env["PLANKA_WEBHOOK_SECRET"]
assert env["GITHUB_WEBHOOK_SECRET"]["valueFrom"]["secretKeyRef"] == {"name": "control-api-github-webhook", "key": "GITHUB_WEBHOOK_SECRET"}, env["GITHUB_WEBHOOK_SECRET"]
assert env["FASTPATH_ENABLED"]["value"] == "false" and env["FASTPATH_INTERVAL_SECONDS"]["value"] == "120", (env["FASTPATH_ENABLED"], env["FASTPATH_INTERVAL_SECONDS"])
print("planka & github webhook env ok")
PYS

# Secret provision and release catalog (provision plan 4.2, 4.3): policy JSON and the Pub/Sub / target env
# render only when set; nothing renders by default.
render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set controlApi.secretProvision.enabled=true \
  --set 'controlApi.secretProvision.platformNames[0]=platform--hub-agents--*' \
  --set controlApi.secretProvision.ratePerHour=5 \
  --set controlApi.releases.subscription=control-api-releases \
  --set controlApi.releases.sources.pack=example-org/agent-packs \
  --set controlApi.releases.sources.image=example-org/axle \
  --set 'controlApi.releases.triggers.pack[0]=trig-agent-packs-0001' \
  --set controlApi.releases.targets.control-api=controlApi.image \
  --set controlApi.releases.targets.mcp-serpapi=mcp.servers.serpapi.image \
  > "$out"
python3 - "$out" <<'PYS' || fail "provision env"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
pol = json.loads(env["SECRET_PROVISION_POLICY"])
assert pol == {"platformNames": ["platform--hub-agents--*"], "deny": [], "ratePerHour": 5}, pol
assert env["RELEASES_SUBSCRIPTION"] == "control-api-releases" and env["RELEASES_POLL_SECONDS"] == "60", (env.get("RELEASES_SUBSCRIPTION"), env.get("RELEASES_POLL_SECONDS"))
assert json.loads(env["RELEASES_SOURCES"]) == {"pack": "example-org/agent-packs", "image": "example-org/axle"}, env["RELEASES_SOURCES"]
assert json.loads(env["RELEASES_TRIGGERS"]) == {"pack": ["trig-agent-packs-0001"]}, env["RELEASES_TRIGGERS"]
assert json.loads(env["RELEASE_TARGETS"]) == {"control-api": "controlApi.image", "mcp-serpapi": "mcp.servers.serpapi.image"}, env["RELEASE_TARGETS"]
assert "RELEASES_BUILD_SERVICE_ACCOUNT" not in env, "build identity defaults in the API from GCP_PROJECT"
print("provision env ok")
PYS
render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  > "$out"
for v in SECRET_PROVISION_POLICY RELEASES_SUBSCRIPTION RELEASES_SOURCES RELEASES_TRIGGERS RELEASE_TARGETS; do
  assert_not_grep "name: $v" "$out" "no $v by default"
done

# Project sweep (plan C20): tenants, mode, interval and the gateway URL as env; egress to the governed gateway.
render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set 'controlApi.network.apiServerCidrs[0]=172.16.0.0/28' \
  --set controlApi.sweep.tenants.alpha.enabled=true --set controlApi.sweep.tenants.alpha.mode=report \
  --set controlApi.sweep.tenants.alpha.thresholds.noReportHours=4 \
  --set controlApi.sweep.intervalSeconds=1800 \
  > "$out"
python3 - "$out" <<'PYS' || fail "sweep env"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
t = json.loads(env["SWEEP_TENANTS"])
assert t == {"alpha": {"enabled": True, "mode": "report", "thresholds": {"noReportHours": 4}}}, t
assert env["SWEEP_MODE"] == "report" and env["SWEEP_INTERVAL_SECONDS"] == "1800", (env["SWEEP_MODE"], env["SWEEP_INTERVAL_SECONDS"])
assert env["GOVERNED_GATEWAY_URL"] == "http://governed-gateway.platform.svc.cluster.local:8080", env["GOVERNED_GATEWAY_URL"]
assert "SWEEP_THRESHOLDS" not in env, "no global thresholds unless set"
aliases = json.loads(env["SWEEP_PERSONA_ALIASES"])
assert aliases["hub"]["carlos"] == "main" and aliases["hub"]["carlos hub admin"] == "main", aliases
assert aliases["hub"]["hub-ops"] == "main" and aliases["hub"]["hub ops"] == "main", aliases
assert "alpha" not in aliases, "a spoke is not given the hub chief-of-staff map"
assert env["FASTPATH_ENABLED"] == "true" and env["FASTPATH_INTERVAL_SECONDS"] == "300" and env["FASTPATH_COOLDOWN_SECONDS"] == "900", "fast path env follows the sweep tenants (plan C22)"
assert env["ISSUE_FOLLOW_ENABLED"] == "false", env.get("ISSUE_FOLLOW_ENABLED")
assert "ISSUE_FOLLOW_BOARD_ID" not in env, "no issue-follow board until a deployment sets one"
assert "PLANKA_WEBHOOK_SECRET" not in env, "no Planka webhook secret unless enabled"
assert env["AGENT_HEARTBEAT_ENABLED"] == "true"
assert env["AGENT_HEARTBEAT_INTERVAL_SECONDS"] == "180" and env["AGENT_HEARTBEAT_FAILURES"] == "2"
assert env["AGENT_HEARTBEAT_CHANNEL"] == "hub-ops" and env["AGENT_HEARTBEAT_AGENT"] == "main"
assert env["AGENT_HEARTBEAT_MENTIONS"] == "casey,hub-admin-assistant"
assert env["AGENT_HEARTBEAT_WAKE_ON_RECOVERY"] == "false"
assert env["AGENT_HEARTBEAT_RULE"] == "hub-admin-assistant"
assert json.loads(env["AGENT_HEARTBEAT_TENANTS"]) == {}
np = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"].endswith("egress-control-api-apiserver")][0]
sc = [r for r in np["spec"]["egress"] if any("namespaceSelector" in t for t in r["to"])]
spoke = {"to": [{"namespaceSelector": {"matchExpressions": [{"key": "axle.dev/tenant", "operator": "Exists"}]}}], "ports": [{"port": 9090, "protocol": "TCP"}]}
hub = {"to": [{"namespaceSelector": {"matchLabels": {"kubernetes.io/metadata.name": "hub"}}}], "ports": [{"port": 9090, "protocol": "TCP"}]}
assert sc == [spoke, hub], sc
assert any(r["to"] == [{"podSelector": {"matchLabels": {"app.kubernetes.io/name": "governed-gateway"}}}] and r["ports"] == [{"port": 8080, "protocol": "TCP"}] for r in np["spec"]["egress"]), np["spec"]["egress"]
print("sweep env ok")
PYS

# mentions: [] must render as an empty env value. Helm's default treats [] as unset,
# which is why the template uses hasKey. A string is not a list.
hb_values=$(mktemp)
cat > "$hb_values" <<'YAML'
controlApi:
  agentHeartbeat:
    mentions: []
    wakeOnRecovery: true
YAML
render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  -f "$hb_values" \
  > "$out"
python3 - "$out" <<'PYS' || fail "empty heartbeat mentions"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["AGENT_HEARTBEAT_MENTIONS"] == "", repr(env["AGENT_HEARTBEAT_MENTIONS"])
assert env["AGENT_HEARTBEAT_WAKE_ON_RECOVERY"] == "true", env["AGENT_HEARTBEAT_WAKE_ON_RECOVERY"]
assert env["AGENT_HEARTBEAT_RULE"] == "hub-admin-assistant"
print("empty heartbeat mentions ok")
PYS
if render --set controlApi.enabled=true --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
     --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
     --set controlApi.agentHeartbeat.mentions=casey >/dev/null 2>&1; then
  fail "a string mention list must fail to render"
fi

render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set controlApi.sweep.tenants.alpha.enabled=true \
  --set controlApi.sweep.issueFollow.enabled=true \
  --set controlApi.sweep.issueFollow.boardId=1912613691568686817 \
  --set controlApi.sweep.issueFollow.mode=act \
  > "$out"
python3 - "$out" <<'PYS' || fail "issue follow env"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["ISSUE_FOLLOW_ENABLED"] == "true", env.get("ISSUE_FOLLOW_ENABLED")
assert env["ISSUE_FOLLOW_BOARD_ID"] == "1912613691568686817", env.get("ISSUE_FOLLOW_BOARD_ID")
assert env["ISSUE_FOLLOW_MODE"] == "act", env.get("ISSUE_FOLLOW_MODE")
print("issue follow env ok")
PYS
if render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set controlApi.sweep.tenants.alpha.enabled=true \
  --set controlApi.sweep.issueFollow.enabled=true \
  > "$out"; then
  fail "issue follow without a board id must fail the render"
fi
render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set 'controlApi.network.apiServerCidrs[0]=172.16.0.0/28' \
  > "$out"
python3 - "$out" <<'PYS' || fail "no gateway egress without sweep tenants"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
np = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"].endswith("egress-control-api-apiserver")][0]
assert not any(r["to"] == [{"podSelector": {"matchLabels": {"app.kubernetes.io/name": "governed-gateway"}}}] for r in np["spec"]["egress"]), np["spec"]["egress"]
PYS
if render --set controlApi.enabled=true --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
     --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
     --set controlApi.sweep.tenants.alpha.mode=yolo >/dev/null 2>&1; then
  fail "an unknown sweep mode must fail to render"
fi

# Repository access for hub personas: allowlist, org, and the merge-gate login lists.
render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set controlApi.repos.org=example-org \
  --set 'controlApi.repos.allowlist={axle,ghost-theme-*,other-org/shared-lib}' \
  --set 'controlApi.repos.mergeHumanLogins={clean-casey}' \
  --set 'controlApi.repos.mergeReviewerLogins={axle-reviewer}' \
  > "$out"
assert_grep 'value: "axle,ghost-theme-\*,other-org/shared-lib"' "$out" "REPOS_ALLOWLIST joined"
assert_grep 'value: "example-org"' "$out" "REPOS_ORG"
assert_grep 'value: "clean-casey"' "$out" "REPOS_MERGE_HUMAN_LOGINS"
assert_grep 'value: "axle-reviewer"' "$out" "REPOS_MERGE_REVIEWER_LOGINS"
assert_not_grep 'REPOS_ISSUE_ALLOWLIST' "$out" "issue allowlist stays the code default (brightwire-ai/axle) unless set"
assert_grep 'name: REPOS_ISSUE_FROM' "$out" "caller label is set for hub filings"
assert_grep 'value: "hub"' "$out" "REPOS_ISSUE_FROM defaults to hub (direct filing, no support request)"
assert_grep 'name: REPOS_ISSUE_DAILY_CAP' "$out" "hub issue cap is rendered"
assert_grep 'value: "50"' "$out" "REPOS_ISSUE_DAILY_CAP defaults to 50"
assert_grep 'name: REPOS_ISSUE_COMMENT_ENABLED' "$out" "issue comment opt-out flag is rendered"
assert_grep 'name: REPOS_ISSUE_COMMENT_DAILY_CAP' "$out" "comment cap is rendered"
assert_grep 'value: "15"' "$out" "REPOS_ISSUE_COMMENT_DAILY_CAP defaults to 15"
assert_not_grep 'REPOS_ISSUE_COMMENT_OPT_OUT' "$out" "an empty comment opt-out list is not rendered"
assert_not_grep 'REPOS_ISSUE_COMMENT_CALLERS' "$out" "an empty comment caller list is not rendered"
assert_grep 'value: "true"' "$out" "spoke filing stays on when the general allowlist is set"
assert_not_grep 'SPOKE_ISSUE_FILING' "$out" "the old per-spoke allowlist is not rendered"
assert_not_grep 'REPOS_WORKFLOW_ALLOWLIST' "$out" "workflow allowlist stays off by default"
assert_grep 'name: REPOS_RELEASE_ADOPT_IMPLICIT' "$out" "implicit fleet adopt-release permit flag is rendered"
grep -A1 'name: REPOS_RELEASE_ADOPT_IMPLICIT' "$out" | grep -q 'value: "true"' || fail "REPOS_RELEASE_ADOPT_IMPLICIT defaults on"

# Allowlisted fleet workflows: renders REPOS_WORKFLOW_ALLOWLIST and MCP_AXLE_WORKFLOWS_ENABLED=true,
# and fails closed if workflowAllowlist is set without repos.allowlist.
render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set controlApi.repos.org=example-org \
  --set 'controlApi.repos.allowlist={example-fleet}' \
  --set-json 'controlApi.repos.workflowAllowlist=[{"repo":"example-fleet","workflow":"install.yml","ref":"main","fixedInputs":{"verify_only":"true"},"allowedInputs":["conformance_checks"]}]' \
  --set mcpAxle.enabled=true \
  --set mcpAxle.image=registry.example.com/axle/mcp-axle@sha256:2222222222222222222222222222222222222222222222222222222222222222 \
  --set mcpAxle.clientSecretName=keycloak-client-mcp-axle \
  > "$out"
assert_grep 'name: REPOS_WORKFLOW_ALLOWLIST' "$out" "REPOS_WORKFLOW_ALLOWLIST rendered when configured"
assert_grep 'install\.yml' "$out" "workflow allowlist carries install.yml"
assert_grep 'verify_only' "$out" "workflow allowlist carries fixedInputs"
assert_grep 'name: MCP_AXLE_WORKFLOWS_ENABLED' "$out" "MCP_AXLE_WORKFLOWS_ENABLED rendered on mcp-axle"
python3 - "$out" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if isinstance(d, dict)]
edge = next(d for d in docs if d.get("kind") == "Deployment" and d["metadata"]["name"] == "mcp-axle")
env = {e["name"]: e.get("value") for e in edge["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["MCP_AXLE_WORKFLOWS_ENABLED"] == "true", env
PY
if render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set-json 'controlApi.repos.workflowAllowlist=[{"repo":"example-org/example-fleet","workflow":"install.yml"}]' \
  >/dev/null 2>&1; then
  fail "controlApi.repos.workflowAllowlist without controlApi.repos.allowlist must fail to render"
fi
render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set controlApi.repos.org=example-org \
  --set 'controlApi.repos.allowlist={example-fleet}' \
  --set controlApi.repos.releaseAdoptImplicit=false \
  > "$out"
grep -A1 'name: REPOS_RELEASE_ADOPT_IMPLICIT' "$out" | grep -q 'value: "false"' || fail "releaseAdoptImplicit=false renders REPOS_RELEASE_ADOPT_IMPLICIT=false"
assert_not_grep 'REPOS_WORKFLOW_ALLOWLIST' "$out" "disabling the implicit permit does not invent a workflow allowlist"

# Issue creation and spoke filing: the narrower issue allowlist, the label set, the kill switch,
# and a per-spoke opt-out, with the fixed repo and daily cap. Spokes hold no GitHub credential.
render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set controlApi.repos.org=example-org \
  --set 'controlApi.repos.allowlist={axle}' \
  --set 'controlApi.repos.issueAllowlist={brightwire-ai/axle}' \
  --set 'controlApi.repos.issueLabels={bug,docs}' \
  --set controlApi.repos.issueFrom=acme \
  --set controlApi.repos.issueDailyCap=75 \
  --set controlApi.repos.spokeIssue.enabled=false \
  --set 'controlApi.repos.spokeIssue.optOut={canary}' \
  --set controlApi.repos.spokeIssue.repo=axle \
  --set controlApi.repos.spokeIssue.dailyCap=5 \
  > "$out"
assert_grep 'value: "brightwire-ai/axle"' "$out" "REPOS_ISSUE_ALLOWLIST joined"
assert_grep 'value: "bug,docs"' "$out" "REPOS_ISSUE_LABELS joined"
assert_grep 'value: "acme"' "$out" "REPOS_ISSUE_FROM is the customer-edge caller"
assert_grep 'value: "75"' "$out" "REPOS_ISSUE_DAILY_CAP"
assert_not_grep 'REPOS_PUBLIC_HANDLE' "$out" "an empty public handle is not rendered"
assert_grep 'value: "false"' "$out" "SPOKE_ISSUE_ENABLED is the fleet kill switch"
assert_grep 'value: "canary"' "$out" "SPOKE_ISSUE_OPT_OUT lists the opted-out spoke"
assert_grep 'value: "axle"' "$out" "SPOKE_ISSUE_REPO"
assert_grep 'value: "5"' "$out" "SPOKE_ISSUE_DAILY_CAP"
assert_not_grep 'SPOKE_REPO_READ_ALLOWLIST' "$out" "deprecated SPOKE_REPO_READ_ALLOWLIST is omitted when empty"
assert_not_grep 'your-org/fleet-repo' "$out" "core defaults never name the fleet repo"
assert_grep 'name: SPOKE_REPO_DEFAULTS' "$out" "SPOKE_REPO_DEFAULTS rendered"
assert_not_grep 'name: SPOKE_REPO_POLICIES' "$out" "empty SPOKE_REPO_POLICIES is omitted"
assert_not_grep 'name: MCP_GITHUB_TOKEN_FILE' "$out" "MCP_GITHUB_TOKEN_FILE is omitted when disabled"
assert_not_grep 'tenant-d' "$out" "no spoke is named in the chart default"
assert_not_grep 'PLATFORM_REPOS_URL' "$out" "an empty platform hub URL stays the code default"
assert_not_grep 'PLATFORM_REPOS_CALLERS' "$out" "an empty caller map is not rendered"

render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set controlApi.mcpGithub.enabled=true \
  --set controlApi.mcpGithub.tokenSecret=example-mcp-github-token \
  --set 'controlApi.repos.spokeDefaults.platformAccess={read,file-issue}' \
  --set 'controlApi.repos.spokePolicies.tenant-a.dailyCap=25' \
  --set 'controlApi.repos.spokePolicies.tenant-a.repos.example-org/shared={read,comment}' \
  > "$out"
assert_grep 'name: MCP_GITHUB_TOKEN_FILE' "$out" "MCP_GITHUB_TOKEN_FILE rendered when enabled"
assert_grep 'value: /etc/axle/mcp-github/token' "$out" "MCP_GITHUB_TOKEN_FILE points to mounted token"
assert_grep 'secretName: example-mcp-github-token' "$out" "mcp-github token secret mounted"
assert_grep 'name: SPOKE_REPO_POLICIES' "$out" "SPOKE_REPO_POLICIES rendered when set"
assert_grep 'example-org/shared' "$out" "spokePolicies includes configured repo"

if render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set controlApi.mcpGithub.enabled=true \
  >/dev/null 2>&1; then
  fail "controlApi.mcpGithub.enabled without tokenSecret must fail"
fi
if render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set controlApi.mcpGithub.enabled=true \
  --set controlApi.mcpGithub.tokenSecret=control-api-hub-token \
  >/dev/null 2>&1; then
  fail "controlApi.mcpGithub.tokenSecret equal to hubTokenSecretName must fail"
fi
if render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set 'controlApi.repos.spokeDefaults.platformAccess={not-an-op}' \
  >/dev/null 2>&1; then
  fail "controlApi.repos.spokeDefaults.platformAccess unknown op must fail schema validation"
fi
if render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set 'controlApi.repos.spokePolicies.tenant-a.repos.example-org/shared={pull-merge}' \
  >/dev/null 2>&1; then
  fail "controlApi.repos.spokePolicies pull-merge op must fail schema validation"
fi
if render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set 'controlApi.repos.spokeDefaults.platformRepo=../secret' \
  >/dev/null 2>&1; then
  fail "controlApi.repos.spokeDefaults.platformRepo traversal must fail schema validation"
fi
if render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set 'controlApi.repos.spokePolicies.tenant-a.repos.example-org/..={read}' \
  >/dev/null 2>&1; then
  fail "controlApi.repos.spokePolicies repo traversal must fail schema validation"
fi
if render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set controlApi.repos.issueDailyCap=0 \
  >/dev/null 2>&1; then
  fail "controlApi.repos.issueDailyCap=0 must fail schema validation"
fi

render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set controlApi.repos.publicHandle=desk \
  --set controlApi.repos.platformHubUrl=https://mcp.example.test \
  --set controlApi.repos.platformCallers=4242:acme \
  --set controlApi.repos.issueCommentEnabled=false \
  --set 'controlApi.repos.issueCommentOptOut={acme}' \
  --set 'controlApi.repos.issueCommentCallers={acme,tenant-d}' \
  --set controlApi.issueWatch.enabled=false \
  --set 'controlApi.issueWatch.optOutRepos={brightwire-ai/other}' \
  > "$out"
assert_grep 'name: REPOS_PUBLIC_HANDLE' "$out" "REPOS_PUBLIC_HANDLE rendered when configured"
assert_grep 'value: "desk"' "$out" "public handle is the deployment display name"
assert_grep 'value: "https://mcp.example.test"' "$out" "PLATFORM_REPOS_URL is the platform hub origin"
assert_grep 'value: "4242:acme"' "$out" "PLATFORM_REPOS_CALLERS maps an existing App id to the edge id"
assert_grep 'value: "false"' "$out" "REPOS_ISSUE_COMMENT_ENABLED can disable commenting fleet-wide"
assert_grep 'name: REPOS_ISSUE_COMMENT_OPT_OUT' "$out" "REPOS_ISSUE_COMMENT_OPT_OUT rendered when set"
assert_grep 'value: "acme,tenant-d"' "$out" "REPOS_ISSUE_COMMENT_CALLERS lists the edges that may comment"
assert_grep 'name: ISSUE_WATCH_ENABLED' "$out" "ISSUE_WATCH_ENABLED rendered"
assert_grep 'name: ISSUE_WATCH_OPT_OUT_REPOS' "$out" "ISSUE_WATCH_OPT_OUT_REPOS rendered when set"
assert_grep 'value: "brightwire-ai/other"' "$out" "ISSUE_WATCH_OPT_OUT_REPOS carries opted-out repos"
if render --set controlApi.enabled=true --set controlApi.fleet.enabled=true --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
     --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test >/dev/null 2>&1; then
  fail "fleet.enabled without repo must fail to render"
fi

# Digest pin enforced at render time.
if render --set controlApi.enabled=true --set controlApi.image=registry.example.com/axle/control-api:latest \
     --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test >/dev/null 2>&1; then
  fail "tag-only controlApi.image must fail to render"
fi

# Tenant window spend (plan C23): off by default (no LITELLM_SPEND_* env, no ExternalSecret); on, the key
# arrives from Secret Manager platform--control-api--LITELLM_SPEND_KEY and the proxy URL/path/window as env.
render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  > "$out"
assert_not_grep 'LITELLM_SPEND_' "$out" "no spend env without controlApi.spend.enabled"
render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set controlApi.spend.enabled=true --set controlApi.spend.maxWindowDays=14 \
  > "$out"
assert_grep 'key: "platform--control-api--LITELLM_SPEND_KEY"' "$out" "spend key remoteRef"
python3 - "$out" <<'PYS' || fail "spend env"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["LITELLM_SPEND_KEY"]["valueFrom"]["secretKeyRef"] == {"name": "control-api-litellm-spend", "key": "LITELLM_SPEND_KEY", "optional": True}, env["LITELLM_SPEND_KEY"]
assert env["LITELLM_SPEND_URL"]["value"] == "http://llm-proxy.platform.svc.cluster.local:4000", env["LITELLM_SPEND_URL"]
assert env["LITELLM_SPEND_LOGS_PATH"]["value"] == "/spend/logs/ui"
assert env["LITELLM_SPEND_MAX_WINDOW_DAYS"]["value"] == "14"
assert env["LITELLM_SPEND_CACHE_SECONDS"]["value"] == "60"
es = [d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "control-api-litellm-spend"]
assert len(es) == 1, "one ExternalSecret for the spend key"
print("spend env ok")
PYS

# IT operator human principal (ADR-010 (1), plan OP03): off by default (no OIDC env: every human token refused);
# on, the hub realm's issuer is the public Keycloak URL, keys come from the in-cluster Keycloak, group roles and
# MFA claims are rendered, a tenant realm defaults to client-<slug>, and no group may map to admin.
CA_BASE=(--set controlApi.enabled=true
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test)
render "${CA_BASE[@]}" > "$out"
assert_not_grep 'OIDC_' "$out" "no OIDC env unless controlApi.operator.enabled"
render "${CA_BASE[@]}" --set controlApi.operator.enabled=true --set 'controlApi.operator.realms[0].binding=hub' --set 'controlApi.operator.realms[1].binding=tenant:acme' > "$out"
python3 - "$out" <<'PYO' || fail "operator env"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["OIDC_ISSUERS"] == "hub=https://auth.example.test/realms/hub,tenant:acme=https://auth.example.test/realms/client-acme", env["OIDC_ISSUERS"]
assert env["OIDC_JWKS_URLS"] == ("hub=http://keycloak-http.platform.svc.cluster.local:80/realms/hub/protocol/openid-connect/certs,"
                                 "tenant:acme=http://keycloak-http.platform.svc.cluster.local:80/realms/client-acme/protocol/openid-connect/certs"), env["OIDC_JWKS_URLS"]
assert env["OIDC_AUDIENCE"] == "mcp-axle,control-api"
assert env["OIDC_GROUP_ROLES"] == "hub-admins=hub-admin", env["OIDC_GROUP_ROLES"]
assert env["OIDC_MFA_REQUIRED"] == "true"
assert env["OIDC_MFA_AMR"] == "mfa,otp,hwk,swk" and env["OIDC_MFA_ACR"] == ""
raw = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert raw["KEYCLOAK_ADMIN_BASE_URL"]["value"] == "http://keycloak-http.platform.svc.cluster.local:80"
assert raw["KEYCLOAK_ADMIN_REALM"]["value"] == "hub"
assert raw["KEYCLOAK_ADMIN_CLIENT_ID"]["value"] == "control-api-mfa"
assert raw["KEYCLOAK_ADMIN_GROUP"]["value"] == "hub-admins"
sec = raw["KEYCLOAK_ADMIN_CLIENT_SECRET"]["valueFrom"]["secretKeyRef"]
assert sec == {"name": "keycloak-client-control-api-mfa", "key": "clientSecret", "optional": True}, sec
print("operator env ok")
PYO
render "${CA_BASE[@]}" --set controlApi.operator.enabled=true --set 'controlApi.operator.realms[0].binding=hub' --set 'controlApi.operator.realms[0].issuer=https://login.example.test/realms/ops' \
  --set-json 'controlApi.operator.mfa.amr=[]' --set 'controlApi.operator.mfa.acr={gold}' > "$out"
assert_grep 'value: "hub=https://login.example.test/realms/ops"' "$out" "issuer override"
assert_grep 'value: "gold"' "$out" "acr MFA values"

render "${CA_BASE[@]}" --set controlApi.operator.enabled=true --set 'controlApi.operator.realms[0].binding=hub' \
  --set-json 'controlApi.operator.audience=["mcp-axle","control-api"]' --set controlApi.operator.mfa.required=false \
  --set-json 'controlApi.operator.mfa.amr=[]' --set-json 'controlApi.operator.mfa.acr=[]' > "$out"
assert_grep 'value: "mcp-axle,control-api"' "$out" "multi audience"
assert_grep 'name: OIDC_MFA_REQUIRED' "$out" "mfa required env present"
python3 - "$out" <<'PYM' || fail "mfa required false"
import sys, yaml
docs=[d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep=[d for d in docs if d["kind"]=="Deployment" and d["metadata"]["name"]=="control-api"][0]
env={e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["OIDC_MFA_REQUIRED"]=="false", env.get("OIDC_MFA_REQUIRED")
assert env["OIDC_MFA_AMR"]=="" and env["OIDC_MFA_ACR"]==""
print("mfa required false ok")
PYM
! render "${CA_BASE[@]}" --set controlApi.operator.enabled=true --set 'controlApi.operator.realms[0].binding=hub' \
  --set-json 'controlApi.operator.mfa.amr=[]' --set-json 'controlApi.operator.mfa.acr=[]' >/dev/null 2>&1 \
  || fail "empty MFA claims with required default must not render"

! render "${CA_BASE[@]}" --set controlApi.operator.enabled=true --set controlApi.operator.groupRoles.operators=admin >/dev/null 2>&1 || fail "a group mapped to admin must not render"
! render "${CA_BASE[@]}" --set controlApi.operator.enabled=true --set controlApi.operator.groupRoles.operators=operator >/dev/null 2>&1 || fail "the retired operator role must not render"
! render "${CA_BASE[@]}" --set controlApi.operator.enabled=true --set 'controlApi.operator.realms[0].binding=admin' >/dev/null 2>&1 || fail "a binding other than hub or tenant:<slug> must not render"
! render "${CA_BASE[@]}" --set controlApi.operator.enabled=true --set-json 'controlApi.operator.mfa.amr=[]' >/dev/null 2>&1 || fail "MFA with no accepted claim value must not render"
! render "${CA_BASE[@]}" --set controlApi.operator.enabled=true --set 'controlApi.operator.realms[0].binding=hub' --set 'controlApi.operator.realms[0].issuer=http://auth.example.test/realms/hub' >/dev/null 2>&1 || fail "a plain-http issuer must not render"

# MS11 pulse render: an explicit template wins, enabled=false drops it, a non-https template fails the render.
pr_base=(--set controlApi.enabled=true --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test)
render "${pr_base[@]}" --set 'controlApi.pulseRender.urlTemplate=https://{slug}.pulse.example.test' > "$out"
assert_grep 'value: "https://\{slug\}.pulse.example.test"' "$out" "explicit pulse render template"
render "${pr_base[@]}" --set controlApi.pulseRender.enabled=false > "$out"
assert_not_grep 'PULSE_URL_TEMPLATE' "$out" "pulse render off"
! render "${pr_base[@]}" --set 'controlApi.pulseRender.urlTemplate=http://{slug}-pulse.example.test' >/dev/null 2>&1 || fail "a plain-http pulse render template must not render"

# Mention router (ADR-011): off in the renders above. On, the webhook token and the HMAC
# secret are secretKeyRefs (Secret Manager platform--control-api--*), never literal values,
# and Mattermost in the chat namespace may egress to control-api.
MR_BASE=(--set controlApi.enabled=true
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
  --set controlApi.db.host=10.0.0.5
  --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test
  --set chat.enabled=true --set chat.database.host=10.0.0.5
  --set mentionRouter.enabled=true)
render "${MR_BASE[@]}" \
  --set-json 'mentionRouter.rules=[{"name":"hub-admin-assistant","channel":"hub-ops","mention":"@hub-admin-assistant","authors":["Casey","Carlos"],"route":{"type":"webhook","url":"https://hooks.example.test/grok"}},{"name":"carlos-admin","channel":"hub-ops","mention":"carlos-admin","authors":["casey","carlos"],"route":{"type":"persona","persona":"main","slug":"hub"}}]' \
  > "$out"
assert_grep 'key: "platform--control-api--MATTERMOST_OUTGOING_WEBHOOK_TOKEN"' "$out" "mention webhook token remoteRef"
assert_grep 'key: "platform--control-api--MENTION_ROUTER_SIGNING_SECRET"' "$out" "mention signing secret remoteRef"
assert_grep 'name: axle-egress-mattermost-mention-router' "$out" "mattermost egress to the mention router"
python3 - "$out" <<'PYMR' || fail "mention router env"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["MENTION_ROUTER_ENABLED"]["value"] == "true"
assert env["MENTION_ROUTER_LISTENER"]["value"] == "true"
for key, secret_key in (
    ("MENTION_ROUTER_WEBHOOK_TOKEN", "MATTERMOST_OUTGOING_WEBHOOK_TOKEN"),
    ("MENTION_ROUTER_SIGNING_SECRET", "MENTION_ROUTER_SIGNING_SECRET"),
):
    assert env[key]["valueFrom"]["secretKeyRef"] == {"name": "control-api-mention-router", "key": secret_key}, env[key]
    assert "value" not in env[key], key
rules = json.loads(env["MENTION_ROUTER_RULES"]["value"])
assert rules[0]["route"]["url"] == "https://hooks.example.test/grok", rules
assert rules[1]["route"] == {"type": "persona", "persona": "main", "slug": "hub"}, rules[1]
assert env["MENTION_ROUTER_IGNORE_USERNAMES"]["value"] == "hub-admin-assistant,carlos-admin"
assert env["MENTION_ROUTER_ASSISTANT_USERNAMES"]["value"] == "hub-admin-assistant"
assert env["MENTION_ROUTER_AGENT_AUTHORS"]["value"] == "carlos-admin"
assert env["MENTION_ROUTER_LOOP_GUARD_MAX"]["value"] == "6"
assert env["MENTION_ROUTER_REPLAY_SECONDS"]["value"] == "600"
assert env["MENTION_ROUTER_RATE_AUTHOR"]["value"] == "6"
assert env["MENTION_ROUTER_RATE_CHANNEL"]["value"] == "30"
np = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "axle-egress-mattermost-mention-router"]
assert len(np) == 1 and np[0]["metadata"]["namespace"] == "hub", np
assert np[0]["spec"]["egress"][0]["ports"] == [{"port": 8080, "protocol": "TCP"}]
blob = open(sys.argv[1]).read()
assert "MATTERMOST_OUTGOING_WEBHOOK_TOKEN:" not in blob
assert "MENTION_ROUTER_SIGNING_SECRET:" not in blob
print("mention router env ok")
PYMR
! render "${MR_BASE[@]}" \
  --set-json 'mentionRouter.rules=[{"name":"bad","mention":"hub-admin-assistant","route":{"type":"webhook","url":"http://hooks.example.test/grok"}}]' \
  >/dev/null 2>&1 || fail "a plain-http mention webhook must not render"
! render "${MR_BASE[@]}" \
  --set-json 'mentionRouter.rules=[{"name":"bad","mention":"hub-admin-assistant","route":{"type":"webhook","url":"https://user:pass@hooks.example.test/grok"}}]' \
  >/dev/null 2>&1 || fail "a mention webhook URL with credentials must not render"
! render "${CA_BASE[@]}" --set mentionRouter.enabled=true >/dev/null 2>&1 || fail "mentionRouter.enabled without chat must not render"

# Loop guard: an explicit empty assistant list renders empty (not the default), agent authors and the cap pass through.
render "${MR_BASE[@]}" \
  --set-json 'mentionRouter.assistantUsernames=[]' \
  --set-json 'mentionRouter.agentAuthors=["carlos-admin"]' \
  --set mentionRouter.loopGuard.maxExchanges=4 \
  > "$out"
python3 - "$out" <<'PYLG' || fail "mention loop guard env"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["MENTION_ROUTER_ASSISTANT_USERNAMES"]["value"] == "", env["MENTION_ROUTER_ASSISTANT_USERNAMES"]
assert env["MENTION_ROUTER_AGENT_AUTHORS"]["value"] == "carlos-admin"
assert env["MENTION_ROUTER_LOOP_GUARD_MAX"]["value"] == "4"
print("mention loop guard env ok")
PYLG
! render "${MR_BASE[@]}" --set mentionRouter.loopGuard.maxExchanges=0 >/dev/null 2>&1 || fail "a loop guard cap of 0 must not render"

# Fan-out: queue plus a webhook whose URL and Authorization value are Secret Manager keys.
# The rendered rule names the env vars. The secret values are not in the manifest.
render "${MR_BASE[@]}" \
  --set-json 'mentionRouter.rules=[{"name":"hub-admin-assistant","channel":"hub-ops","mention":"hub-admin-assistant","authors":["casey","carlos"],"routes":[{"type":"queue"},{"type":"webhook","urlSecretKey":"MENTION_ROUTER_HUB_ADMIN_ASSISTANT_URL","authHeader":{"name":"Authorization","secretKey":"MENTION_ROUTER_HUB_ADMIN_ASSISTANT_AUTHORIZATION"}}]}]' \
  > "$out"
python3 - "$out" <<'PYFAN' || fail "mention router fan-out secrets"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
rules = json.loads(env["MENTION_ROUTER_RULES"]["value"])
assert rules[0]["routes"][0] == {"type": "queue"}, rules
hook = rules[0]["routes"][1]
assert hook["urlEnv"] == "MENTION_ROUTER_HUB_ADMIN_ASSISTANT_URL", hook
assert hook["authHeader"] == {"name": "Authorization", "valueEnv": "MENTION_ROUTER_HUB_ADMIN_ASSISTANT_AUTHORIZATION"}, hook
assert "url" not in hook and "route" not in rules[0]
for key in ("MENTION_ROUTER_HUB_ADMIN_ASSISTANT_URL", "MENTION_ROUTER_HUB_ADMIN_ASSISTANT_AUTHORIZATION"):
    assert env[key]["valueFrom"]["secretKeyRef"]["key"] == key, env[key]
    assert "value" not in env[key]
callers = json.loads(env["MENTION_ROUTER_QUEUE_CALLERS"]["value"])
assert callers[0]["role"] == "hub-admin" and "mentions:read" in callers[0]["scopes"]
assert callers[1]["persona"] == "hub-admin-assistant"
blob = open(sys.argv[1]).read()
assert "platform--control-api--MENTION_ROUTER_HUB_ADMIN_ASSISTANT_URL" in blob
assert "platform--control-api--MENTION_ROUTER_HUB_ADMIN_ASSISTANT_AUTHORIZATION" in blob
assert "Bearer" not in env["MENTION_ROUTER_RULES"]["value"]
print("mention router fan-out ok")
PYFAN
! render "${MR_BASE[@]}" \
  --set-json 'mentionRouter.rules=[{"name":"bad","mention":"hub-admin-assistant","routes":[{"type":"webhook","url":"https://hooks.example.test/g","authHeader":{"name":"Authorization","value":"Bearer secret"}}]}]' \
  >/dev/null 2>&1 || fail "a literal mention webhook auth header must not render"

# Responders keep the legacy routes in the same JSON so an older image still fans out.
render "${MR_BASE[@]}" \
  --set-json 'mentionRouter.rules=[{"name":"hub-admin-assistant","channel":"hub-ops","mention":"hub-admin-assistant","authors":["casey","carlos"],"routes":[{"type":"queue"},{"type":"webhook","urlSecretKey":"MENTION_ROUTER_HUB_ADMIN_ASSISTANT_URL","authHeader":{"name":"Authorization","secretKey":"MENTION_ROUTER_HUB_ADMIN_ASSISTANT_AUTHORIZATION"}}],"responders":[{"name":"grok-bot","route":"webhook","priority":1,"urlSecretKey":"MENTION_ROUTER_HUB_ADMIN_ASSISTANT_URL","authHeader":{"name":"Authorization","secretKey":"MENTION_ROUTER_HUB_ADMIN_ASSISTANT_AUTHORIZATION"}},{"name":"claude-code","route":"queue","priority":2,"after":"120s"}]}]' \
  > "$out"
python3 - "$out" <<'PYRESP' || fail "mention responders render"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
rules = json.loads(env["MENTION_ROUTER_RULES"]["value"])
assert rules[0]["routes"][0] == {"type": "queue"}, rules
assert rules[0]["channel"] == "hub-ops", rules
assert rules[0]["responders"][0]["name"] == "grok-bot", rules
assert rules[0]["responders"][0]["route"]["urlEnv"] == "MENTION_ROUTER_HUB_ADMIN_ASSISTANT_URL"
assert rules[0]["responders"][1] == {"name": "claude-code", "priority": 2, "after": "120s", "route": {"type": "queue"}}, rules[0]["responders"][1]
assert "Bearer" not in env["MENTION_ROUTER_RULES"]["value"]
print("mention responders ok")
PYRESP

# Responder kinds schema accepts all 6 WORK_KINDS (including issue.watch and plan.finished) and rejects unknown kinds.
render "${MR_BASE[@]}" \
  --set-json 'mentionRouter.rules=[{"name":"hub-admin-assistant","mention":"hub-admin-assistant","responders":[{"name":"claude-code","route":"queue","priority":1,"kinds":["mention","routine","event","turn","issue.watch","plan.finished"]}]}]' \
  > "$out"
python3 - "$out" <<'PYKINDS' || fail "mention responder kinds render"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
rules = json.loads(env["MENTION_ROUTER_RULES"]["value"])
assert rules[0]["responders"][0]["kinds"] == ["mention", "routine", "event", "turn", "issue.watch", "plan.finished"], rules
print("mention responder kinds ok")
PYKINDS

! render "${MR_BASE[@]}" \
  --set-json 'mentionRouter.rules=[{"name":"hub-admin-assistant","mention":"hub-admin-assistant","responders":[{"name":"claude-code","route":"queue","priority":1,"kinds":["mention","unknown.kind"]}]}]' \
  >/dev/null 2>&1 || fail "unknown responder kind must fail schema validation"

# Optional work webhook: axle.work.v1 URL and HMAC secret are Secret Manager keys.
# Omitting them leaves the responder on the primary webhook only.
render "${MR_BASE[@]}" \
  --set-json 'mentionRouter.rules=[{"name":"hub-admin-assistant","mention":"hub-admin-assistant","responders":[{"name":"grok-bot","route":"webhook","priority":1,"urlSecretKey":"MENTION_ROUTER_HUB_ADMIN_ASSISTANT_URL","workUrlSecretKey":"MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_URL","workSecretKey":"MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_SECRET"},{"name":"claude-code","route":"queue","priority":2,"after":"120s"}]}]' \
  > "$out"
python3 - "$out" <<'PYWORK' || fail "mention work webhook secrets"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
rules = json.loads(env["MENTION_ROUTER_RULES"]["value"])
hook = rules[0]["responders"][0]["route"]
assert hook["urlEnv"] == "MENTION_ROUTER_HUB_ADMIN_ASSISTANT_URL", hook
assert hook["workUrlEnv"] == "MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_URL", hook
assert hook["workSecretEnv"] == "MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_SECRET", hook
assert "workUrl" not in hook and "workSecret" not in hook
for key in ("MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_URL", "MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_SECRET"):
    assert env[key]["valueFrom"]["secretKeyRef"]["key"] == key, env[key]
blob = open(sys.argv[1]).read()
assert "platform--control-api--MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_URL" in blob
assert "platform--control-api--MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_SECRET" in blob
print("mention work webhook ok")
PYWORK

# A rule-level work webhook is emitted once and mounted. Responders without their own keep the mentions URL.
render "${MR_BASE[@]}" \
  --set-json 'mentionRouter.rules=[{"name":"hub-admin-assistant","mention":"hub-admin-assistant","workUrlSecretKey":"MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_URL","workSecretKey":"MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_SECRET","responders":[{"name":"grok-bot","route":"webhook","priority":1,"urlSecretKey":"MENTION_ROUTER_HUB_ADMIN_ASSISTANT_URL"}]}]' \
  > "$out"
python3 - "$out" <<'PYRULEWORK' || fail "rule work webhook"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
rule = json.loads(env["MENTION_ROUTER_RULES"]["value"])[0]
assert rule["workUrlEnv"] == "MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_URL", rule
assert rule["workSecretEnv"] == "MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_SECRET", rule
assert "workUrl" not in rule["responders"][0]["route"], rule["responders"][0]
key = "MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_URL"
assert env[key]["valueFrom"]["secretKeyRef"]["key"] == key
print("rule work webhook ok")
PYRULEWORK

# Thread loop stays off in the default render. Enabling it publishes the digest clock and not a secret.
assert_not_grep 'THREAD_LOOP_ENABLED' "$out" "thread loop is off until controlApi.threadLoop.enabled"
render "${MR_BASE[@]}" --set controlApi.threadLoop.enabled=true --set controlApi.threadLoop.followup=wake --set controlApi.threadLoop.digest.hour=8 --set controlApi.threadLoop.digest.timezone=America/Chicago > "$out"
python3 - "$out" <<'PYLOOP' || fail "thread loop env"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["THREAD_LOOP_ENABLED"] == "true"
assert env["THREAD_LOOP_FOLLOWUP"] == "wake"
assert env["THREAD_LOOP_STALE_HOURS"] == "24"
assert env["THREAD_LOOP_DIGEST_HOUR"] == "8"
assert env["THREAD_LOOP_DIGEST_TIMEZONE"] == "America/Chicago"
assert env["THREAD_LOOP_DIGEST_WEEKDAYS"] == "true"
assert env["THREAD_LOOP_DIGEST_CHANNEL"] == "hub-ops"
print("thread loop env ok")
PYLOOP

render "${MR_BASE[@]}" \
  --set-json 'mentionRouter.rules=[{"name":"hub-admin-assistant","mention":"hub-admin-assistant","responders":[{"name":"grok-bot","route":"webhook","priority":1,"urlSecretKey":"MENTION_ROUTER_HUB_ADMIN_ASSISTANT_URL","authHeader":{"name":"Authorization","secretKey":"MENTION_ROUTER_HUB_ADMIN_ASSISTANT_AUTHORIZATION"},"workUrlSecretKey":"MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_URL","workAuthHeader":{"name":"Authorization","secretKey":"MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_AUTHORIZATION"}}]}]' \
  > "$out"
python3 - "$out" <<'PYWAUTH' || fail "mention work auth header"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
hook = json.loads(env["MENTION_ROUTER_RULES"]["value"])[0]["responders"][0]["route"]
assert hook["authHeader"] == {"name": "Authorization", "valueEnv": "MENTION_ROUTER_HUB_ADMIN_ASSISTANT_AUTHORIZATION"}, hook
assert hook["workAuthHeader"] == {"name": "Authorization", "valueEnv": "MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_AUTHORIZATION"}, hook
assert "value" not in hook["workAuthHeader"]
key = "MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_AUTHORIZATION"
assert env[key]["valueFrom"]["secretKeyRef"]["key"] == key
blob = open(sys.argv[1]).read()
assert "platform--control-api--" + key in blob
assert "Bearer" not in env["MENTION_ROUTER_RULES"]["value"]
print("mention work auth header ok")
PYWAUTH
! render "${MR_BASE[@]}" \
  --set-json 'mentionRouter.rules=[{"name":"hub-admin-assistant","mention":"hub-admin-assistant","responders":[{"name":"grok-bot","route":"webhook","priority":1,"url":"https://hooks.example.test/mentions","workUrl":"https://hooks.example.test/work","workAuthHeader":{"secretKey":"MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_AUTHORIZATION","value":"Bearer secret"}}]}]' \
  >/dev/null 2>&1 || fail "a literal work auth header must not render"
! render "${MR_BASE[@]}" \
  --set-json 'mentionRouter.rules=[{"name":"hub-admin-assistant","mention":"hub-admin-assistant","responders":[{"name":"grok-bot","route":"webhook","priority":1,"url":"https://hooks.example.test/mentions","workAuthHeader":{"secretKey":"MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_AUTHORIZATION"}}]}]' \
  >/dev/null 2>&1 || fail "workAuthHeader without a work url must not render"
! render "${MR_BASE[@]}" \
  --set-json 'mentionRouter.rules=[{"name":"hub-admin-assistant","mention":"hub-admin-assistant","responders":[{"name":"grok-bot","route":"webhook","priority":1,"url":"https://hooks.example.test/mentions","workUrl":"https://hooks.example.test/work","workSecret":"literal-secret-value"}]}]' \
  >/dev/null 2>&1 || fail "a literal work webhook secret must not render"
! render "${MR_BASE[@]}" \
  --set-json 'mentionRouter.rules=[{"name":"hub-admin-assistant","mention":"hub-admin-assistant","responders":[{"name":"claude-code","route":"queue","priority":1,"workUrlSecretKey":"MENTION_ROUTER_RESPONDER_CLAUDE_CODE_WORK_URL"}]}]' \
  >/dev/null 2>&1 || fail "a queue responder must not set a work webhook"

# channel * is every channel: the env JSON omits channel. A bad channel fails the render.
render "${MR_BASE[@]}" \
  --set-json 'mentionRouter.rules=[{"name":"hub-admin-assistant","channel":"*","mention":"hub-admin-assistant","authors":["casey","carlos"],"route":{"type":"queue"}}]' \
  > "$out"
python3 - "$out" <<'PYSTAR' || fail "mention rule channel star"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
rules = json.loads(env["MENTION_ROUTER_RULES"]["value"])
assert "channel" not in rules[0], rules
assert rules[0]["mention"] == "hub-admin-assistant"
print("mention channel star ok")
PYSTAR
render "${MR_BASE[@]}" --set mentionRouter.listener.enabled=false \
  --set-json 'mentionRouter.rules=[{"name":"hub-admin-assistant","mention":"hub-admin-assistant","route":{"type":"ignore"}}]' \
  > "$out"
python3 - "$out" <<'PYOFF' || fail "mention listener off"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["MENTION_ROUTER_LISTENER"]["value"] == "false", env["MENTION_ROUTER_LISTENER"]
print("mention listener off ok")
PYOFF
! render "${MR_BASE[@]}" \
  --set-json 'mentionRouter.rules=[{"name":"bad","channel":"not a channel","mention":"hub-admin-assistant","route":{"type":"ignore"}}]' \
  >/dev/null 2>&1 || fail "a mention rule channel with a space must not render"

# The listener bot is added to channel auto-join, once, beside the configured users.
render "${MR_BASE[@]}" \
  --set hubMattermost.channelAutoJoin.enabled=true \
  --set hubMattermost.channelAutoJoin.users[0]=hub-admin-assistant \
  --set hubMattermost.channelAutoJoin.includePrivate=true \
  --set 'hubMattermost.channelAutoJoin.network.apiServerCidrs[0]=172.16.0.0/28' \
  --set mentionRouter.listener.botUsername=axle-control \
  --set-json 'mentionRouter.rules=[{"name":"hub-admin-assistant","mention":"hub-admin-assistant","route":{"type":"ignore"}}]' \
  > "$out"
python3 - "$out" <<'PYJOIN' || fail "mention listener bot auto-join"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cron = [d for d in docs if d["kind"] == "CronJob" and d["metadata"]["name"] == "mattermost-channel-autojoin"]
assert len(cron) == 1, cron
env = {e["name"]: e.get("value") for e in cron[0]["spec"]["jobTemplate"]["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["MM_USERS"] == "hub-admin-assistant,axle-control", env["MM_USERS"]
assert env["MM_INCLUDE_PRIVATE"] == "true"
print("mention listener auto-join ok")
PYJOIN


# Conversation run-turn ceiling: unset by default (code default 600), rendered when set, refused past the directive timeout.
render "${CA_BASE[@]}" > "$out"
assert_not_grep 'RUN_TURN_MAX_TIMEOUT_SECONDS' "$out" "no run-turn ceiling env by default"
render "${CA_BASE[@]}" --set controlApi.directives.runTurnMaxTimeoutSeconds=840 > "$out"
assert_grep 'name: RUN_TURN_MAX_TIMEOUT_SECONDS' "$out" "run-turn ceiling env when set"
assert_grep 'value: "840"' "$out" "run-turn ceiling value"
! render "${CA_BASE[@]}" --set controlApi.directives.runTurnMaxTimeoutSeconds=880 >/dev/null 2>&1 || fail "a run-turn ceiling plus grace past the directive timeout must not render"
! render "${CA_BASE[@]}" --set controlApi.directives.runTurnMaxTimeoutSeconds=1200 --set controlApi.directives.timeoutSeconds=1500 >/dev/null 2>&1 || fail "a run-turn ceiling above the sidecar's 900 s must not render"

# Specialist roster: governed-gateway must be admitted to control-api. Same-namespace
# egress is already open; without this ingress the SYN is dropped and every MCP call
# waits out the client connect timeout. Off unless the roster is enabled (asserted above).
render "${CA_BASE[@]}" \
  --set governedGateway.enabled=true \
  --set governedGateway.image=registry.example.com/axle/governed-gateway@sha256:2222222222222222222222222222222222222222222222222222222222222222 \
  --set governedGateway.specialistRoster.enabled=true \
  --set governedGateway.specialistRoster.url=http://control-api.platform.svc:8080 \
  --set governedGateway.specialistRoster.tokenSecret=specialist-roster-token \
  > "$out"
assert_grep 'name: axle-ingress-control-api-gateway-roster' "$out" "roster ingress allow when specialistRoster.enabled"
python3 - "$out" <<'PYROSTER' || fail "roster ingress peers"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
pol = [d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"] == "axle-ingress-control-api-gateway-roster"]
assert len(pol) == 1, [d["metadata"]["name"] for d in docs if d["kind"] == "NetworkPolicy"]
spec = pol[0]["spec"]
assert spec["podSelector"]["matchLabels"]["app.kubernetes.io/name"] == "control-api", spec["podSelector"]
peer = spec["ingress"][0]["from"][0]["podSelector"]["matchLabels"]
assert peer["app.kubernetes.io/name"] == "governed-gateway", peer
assert spec["ingress"][0]["ports"] == [{"port": 8080, "protocol": "TCP"}], spec["ingress"][0]["ports"]
print("roster ingress ok")
PYROSTER

# Hub seats (#1194 follow-up): a hub-customer hub sets the triage and deployment seats to main.
render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set controlApi.hubSeats.triage=main --set controlApi.hubSeats.deployment=main \
  > "$out"
python3 - "$out" <<'PYSEATS2' || fail "hub seats from controlApi.hubSeats"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment")
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["HUB_TRIAGE_PERSONA"] == "main" and env["HUB_DEPLOYMENT_PERSONA"] == "main", env
PYSEATS2
if render --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set controlApi.hubSeats.triage=Not_A_Seat >/dev/null 2>&1; then
  fail "schema refuses a hub seat that is not a persona id"
fi

# Site review reads RUNNER_TENANT_REPOS even when the runner controller is off.
render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set runners.enabled=false \
  --set 'runners.tenantContentRepos.alpha=example-org/alpha-content' \
  > "$out"
assert_grep 'name: RUNNER_TENANT_REPOS' "$out" "content repos render with the runner controller off"
assert_grep 'example-org/alpha-content' "$out" "content repo value"
assert_not_grep 'RUNNER_JOB_TEMPLATE_PATH' "$out" "controller stays off"
assert_not_grep 'mcp-planka-egress-planka' "$out" "planka egress policy stays off until mcp.servers.planka is enabled"

on=$(mktemp)
render \
  --set controlApi.enabled=true \
  --set controlApi.resultDelivery=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 \
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com \
  --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set 'controlApi.tenants[0].slug=alpha' --set 'controlApi.tenants[0].profile=lite' \
  --set 'controlApi.network.apiServerCidrs[0]=172.16.0.0/28' \
  > "$on"
python3 - "$on" <<'PY' || fail "controlApi.resultDelivery=true sets RESULT_DELIVERY true"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment")
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env.get("RESULT_DELIVERY") == "true", env.get("RESULT_DELIVERY")
PY

# AX3, AX6 & AX7: assistantKit flags stay off by default; when enabled emit their env vars.
assert_not_grep 'ASSISTANT_KIT_ENABLED' "$on" "assistantKit.enabled stays off by default"
assert_not_grep 'ASSISTANT_KIT_HUMAN_ESCALATION' "$on" "assistantKit.humanEscalation stays off by default"
assert_not_grep 'ASSISTANT_KIT_PLANS_ENABLED' "$on" "assistantKit.plansEnabled stays off by default"
assert_not_grep 'PLANS_GITHUB_OIDC_AUDIENCE' "$on" "PLANS_GITHUB_OIDC_AUDIENCE stays off by default"
render "${MR_BASE[@]}" \
  --set assistantKit.enabled=true \
  --set assistantKit.humanEscalation=true \
  --set assistantKit.plansEnabled=true \
  --set-json 'mentionRouter.rules=[{"name":"hub-admin-assistant","mention":"hub-admin-assistant","requireHubAdmin":true,"approveGrammar":true,"rateLimit":{"perThreadPerHour":12,"perAuthorPerHour":30},"route":{"type":"queue"}}]' \
  > "$out"
python3 - "$out" <<'PYAX3' || fail "AX3/AX6/AX7/AX9 chart render"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = [d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api"][0]
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env.get("ASSISTANT_KIT_ENABLED") == "true", env.get("ASSISTANT_KIT_ENABLED")
assert env.get("ASSISTANT_KIT_HUMAN_ESCALATION") == "true", env.get("ASSISTANT_KIT_HUMAN_ESCALATION")
assert env.get("ASSISTANT_KIT_PLANS_ENABLED") == "true", env.get("ASSISTANT_KIT_PLANS_ENABLED")
assert env.get("PLANS_GITHUB_OIDC_AUDIENCE") == "axle-plan-envelopes", env.get("PLANS_GITHUB_OIDC_AUDIENCE")
rules = json.loads(env["MENTION_ROUTER_RULES"])
assert rules[0]["requireHubAdmin"] is True, rules[0]
assert rules[0]["approveGrammar"] is True, rules[0]
assert rules[0]["rateLimit"] == {"perThreadPerHour": 12, "perAuthorPerHour": 30}, rules[0]
print("AX3/AX6/AX7/AX9 chart render ok")
PYAX3
! render "${MR_BASE[@]}" \
  --set-json 'mentionRouter.rules=[{"name":"bad-ax3","mention":"hub-admin-assistant","requireHubAdmin":true,"payload":"full","route":{"type":"queue"}}]' \
  >/dev/null 2>&1 || fail "requireHubAdmin=true with payload=full must not render"

# RS31: control-api-roster includes fleet personas from governedGateway.tenants.<slug>.personas
# (omitted when absent), and governedGateway.tenants.<slug>.requirePersonaJwt defaults off and accepts boolean.
render \
  --set controlApi.enabled=true \
  --set governedGateway.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 \
  --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set 'controlApi.tenants[0].slug=alpha' --set 'controlApi.tenants[0].profile=standard' \
  --set 'controlApi.tenants[1].slug=beta' --set 'controlApi.tenants[1].profile=lite' \
  --set 'governedGateway.tenants.alpha.personas[0]=main' \
  --set 'governedGateway.tenants.alpha.personas[1]=engineering' \
  --set 'governedGateway.tenants.alpha.requirePersonaJwt=true' \
  > "$out"
python3 - "$out" <<'PYRS31' || fail "RS31 control-api-roster personas and requirePersonaJwt"
import sys, yaml, json
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "control-api-roster")
roster = yaml.safe_load(cm["data"]["roster.yaml"])["tenants"]
by_slug = {t["slug"]: t for t in roster}
assert by_slug["alpha"]["personas"] == ["main", "engineering"], by_slug["alpha"]
assert "personas" not in by_slug["beta"], by_slug["beta"]
gw_cm = next(d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "governed-gateway-policy")
policy = json.loads(gw_cm["data"]["policy.json"])
assert policy["tenants"]["alpha"]["requirePersonaJwt"] is True, policy["tenants"]["alpha"]
assert "requirePersonaJwt" not in policy["tenants"].get("beta", {}), policy["tenants"]
print("RS31 roster personas and requirePersonaJwt chart render ok")
PYRS31

# Phase 5B: controlApi.repos.spokeIssue.legacyControlApiOptOut defaults empty (env omitted) and renders SPOKE_LEGACY_GITHUB_ROUTE_OPT_OUT when set.
assert_not_grep 'SPOKE_LEGACY_GITHUB_ROUTE_OPT_OUT' "$out" "SPOKE_LEGACY_GITHUB_ROUTE_OPT_OUT omitted by default"
render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 \
  --set gcp.projectId=example-project --set gcp.cluster.name=c --set gcp.cluster.location=l --set domain=example.test \
  --set 'controlApi.repos.spokeIssue.legacyControlApiOptOut[0]=alpha' \
  --set 'controlApi.repos.spokeIssue.legacyControlApiOptOut[1]=beta' \
  > "$out"
python3 - "$out" <<'PYP5B' || fail "Phase 5B SPOKE_LEGACY_GITHUB_ROUTE_OPT_OUT chart render"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env.get("SPOKE_LEGACY_GITHUB_ROUTE_OPT_OUT") == "alpha,beta", env.get("SPOKE_LEGACY_GITHUB_ROUTE_OPT_OUT")
print("Phase 5B SPOKE_LEGACY_GITHUB_ROUTE_OPT_OUT chart render ok")
PYP5B
! render \
  --set controlApi.enabled=true \
  --set controlApi.image=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111 \
  --set controlApi.db.host=10.0.0.5 \
  --set 'controlApi.repos.spokeIssue.legacyControlApiOptOut[0]=Bad_Slug!' \
  >/dev/null 2>&1 || fail "schema accepted invalid legacyControlApiOptOut slug"

# GitHub webhook reconciliation & default-safe flags:
# - Default enabled=false renders no GITHUB_WEBHOOK_SECRET, no ExternalSecret, no HTTPRoute.
# - enabled=auto mounts GITHUB_WEBHOOK_SECRET optional without an ExternalSecret, and prWakesEnabled defaults false.
# - secretSource=existing references a pre-created cluster Secret without an ExternalSecret or Helm-rendered Secret.
# - Repeated helm template renders are 100% deterministic (no lookup/randAlphaNum Argo CD secret-rotation loop).
# - ingress.enabled=true publishes ONLY /api/github/webhooks and /api/hooks/github.
render "${CA_BASE[@]}" > "$out"
assert_not_grep 'GITHUB_WEBHOOK_SECRET' "$out" "github webhook stays off by default"
assert_not_grep 'kind: HTTPRoute' "$out" "no github webhook HTTPRoute by default"

render "${CA_BASE[@]}" --set controlApi.githubWebhook.enabled=auto > "$out"
assert_not_grep 'key: "platform--control-api--GITHUB_WEBHOOK_SECRET"' "$out" "auto does not create the vault ExternalSecret"
python3 - "$out" <<'PYGWAUTO' || fail "auto webhook env"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["GITHUB_WEBHOOK_MODE"]["value"] == "auto"
assert env["GITHUB_WEBHOOK_REPAIR_ON_START"]["value"] == "false"
assert env["GITHUB_WEBHOOK_PR_WAKES_ENABLED"]["value"] == "false"
assert env["GITHUB_WEBHOOK_SECRET"]["valueFrom"]["secretKeyRef"]["optional"] is True
print("github webhook auto mode ok")
PYGWAUTO

out2=$(mktemp)
trap 'rm -f "$out" "$out2"' EXIT
render "${CA_BASE[@]}" \
  --set controlApi.githubWebhook.enabled=true \
  --set controlApi.githubWebhook.secretSource=existing \
  --set controlApi.githubWebhook.secretName=operator-github-webhook \
  --set controlApi.githubWebhook.prWakesEnabled=true \
  > "$out"
render "${CA_BASE[@]}" \
  --set controlApi.githubWebhook.enabled=true \
  --set controlApi.githubWebhook.secretSource=existing \
  --set controlApi.githubWebhook.secretName=operator-github-webhook \
  --set controlApi.githubWebhook.prWakesEnabled=true \
  > "$out2"
diff -u "$out" "$out2" >/dev/null || fail "repeated helm template renders for githubWebhook must be deterministic"
assert_not_grep 'kind: Secret' "$out" "existing secretSource never renders a Secret"
assert_not_grep 'key: "platform--control-api--GITHUB_WEBHOOK_SECRET"' "$out" "existing source has no vault key"
python3 - "$out" <<'PYGWEXIST' || fail "existing secretSource env"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["GITHUB_WEBHOOK_PR_WAKES_ENABLED"]["value"] == "true"
assert env["GITHUB_WEBHOOK_SECRET"]["valueFrom"]["secretKeyRef"] == {
    "name": "operator-github-webhook",
    "key": "GITHUB_WEBHOOK_SECRET",
}, env["GITHUB_WEBHOOK_SECRET"]
print("github webhook existing secretSource deterministic ok")
PYGWEXIST

! render "${CA_BASE[@]}" \
  --set controlApi.githubWebhook.enabled=true \
  --set controlApi.githubWebhook.secretSource=generated \
  >/dev/null 2>&1 || fail "deprecated secretSource=generated must fail schema validation"

render "${CA_BASE[@]}" \
  --set controlApi.githubWebhook.enabled=true \
  --set controlApi.githubWebhook.ingress.enabled=true \
  --set controlApi.githubWebhook.ingress.hostname=hooks.example.test \
  --set 'controlApi.githubWebhook.ingress.edgeCidrs[0]=203.0.113.0/24' \
  --set 'controlApi.githubWebhook.botLogin=axle-hub[bot]' \
  --set 'controlApi.githubWebhook.repos=example-org/axle' \
  > "$out"
render "${CA_BASE[@]}" \
  --set controlApi.githubWebhook.enabled=true \
  --set controlApi.githubWebhook.ingress.enabled=true \
  --set controlApi.githubWebhook.ingress.hostname=hooks.example.test \
  --set 'controlApi.githubWebhook.ingress.edgeCidrs[0]=203.0.113.0/24' \
  --set 'controlApi.githubWebhook.botLogin=axle-hub[bot]' \
  --set 'controlApi.githubWebhook.repos=example-org/axle' \
  > "$out2"
diff -u "$out" "$out2" >/dev/null || fail "repeated helm template renders for githubWebhook ingress must be deterministic"
python3 - "$out" <<'PYGWING' || fail "github webhook ingress render"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["GITHUB_WEBHOOK_INGRESS"] == "true"
assert env["GITHUB_WEBHOOK_URL"] == "https://hooks.example.test/api/github/webhooks"
assert env["GITHUB_WEBHOOK_BOT_LOGIN"] == "axle-hub[bot]"
assert env["GITHUB_WEBHOOK_REPOS"] == "example-org/axle"
assert env["GITHUB_WEBHOOK_PR_WAKES_ENABLED"] == "false"
route = next(d for d in docs if d["kind"] == "HTTPRoute" and d["metadata"]["name"] == "control-api-github-webhook")
matches = route["spec"]["rules"][0]["matches"]
assert matches == [
    {"path": {"type": "Exact", "value": "/api/github/webhooks"}},
    {"path": {"type": "Exact", "value": "/api/hooks/github"}},
], matches
policy = next(d for d in docs if d["kind"] == "NetworkPolicy" and d["metadata"]["name"].endswith("github-webhook"))
assert policy["spec"]["ingress"][0]["from"][0]["ipBlock"]["cidr"] == "203.0.113.0/24"
print("github webhook ingress ok")
PYGWING

! render "${CA_BASE[@]}" \
  --set controlApi.githubWebhook.enabled=true \
  --set controlApi.githubWebhook.ingress.enabled=true \
  >/dev/null 2>&1 || fail "webhook ingress without a hostname must fail to render"

# Governed self-service automations (#2404): off by default, renders env vars only when enabled.
render "${CA_BASE[@]}" > "$out"
assert_not_grep 'AUTOMATIONS_SELF_SERVICE_ENABLED' "$out" "automations self-service is off by default"

render "${CA_BASE[@]}" \
  --set controlApi.automations.enabled=true \
  --set 'controlApi.automations.allowedTenants={alpha,hub}' \
  --set controlApi.automations.maxJobsPerPersona=6 \
  --set controlApi.automations.maxJobsPerTenant=30 \
  --set controlApi.automations.allowExternalSend=true \
  --set controlApi.automations.maxEstimatedMonthlyUsd=40 \
  --set controlApi.automations.minIntervalSeconds=600 \
  > "$out"
python3 - "$out" <<'PYAUTO' || fail "governed automations render"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["AUTOMATIONS_SELF_SERVICE_ENABLED"] == "true"
assert env["AUTOMATIONS_ALLOWED_TENANTS"] == "alpha,hub"
assert env["AUTOMATIONS_MAX_JOBS_PER_PERSONA"] == "6"
assert env["AUTOMATIONS_MAX_JOBS_PER_TENANT"] == "30"
assert env["AUTOMATIONS_ALLOW_EXTERNAL_SEND"] == "true"
assert "AUTOMATIONS_ALLOW_DESTRUCTIVE" not in env
assert env["AUTOMATIONS_MAX_ESTIMATED_MONTHLY_USD"] == "40"
assert env["AUTOMATIONS_MIN_INTERVAL_SECONDS"] == "600"
print("governed automations render ok")
PYAUTO

# Product director bounded issue decisions: off by default and when only one of tenant/persona is set;
# renders env vars + ExternalSecret when both are set.
render "${CA_BASE[@]}" > "$out"
assert_not_grep 'PRODUCT_DECISION_' "$out" "productDecision stays off by default"
assert_not_grep 'control-api-product-decision-github' "$out" "productDecision ExternalSecret omitted by default"

render "${CA_BASE[@]}" --set controlApi.repos.productDecision.tenant=acme > "$out"
assert_not_grep 'PRODUCT_DECISION_' "$out" "productDecision stays off when persona is unset"

render "${CA_BASE[@]}" --set controlApi.repos.productDecision.persona=product-lead > "$out"
assert_not_grep 'PRODUCT_DECISION_' "$out" "productDecision stays off when tenant is unset"

render "${CA_BASE[@]}" \
  --set controlApi.repos.productDecision.tenant=acme \
  --set controlApi.repos.productDecision.persona=product-lead \
  --set controlApi.repos.productDecision.dailyCap=12 \
  > "$out"
python3 - "$out" <<'PYPD' || fail "productDecision render"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
env = {e["name"]: e for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["PRODUCT_DECISION_TENANT"]["value"] == "acme"
assert env["PRODUCT_DECISION_PERSONA"]["value"] == "product-lead"
assert env["PRODUCT_DECISION_DAILY_CAP"]["value"] == "12"
for k in ("PRODUCT_DECISION_GITHUB_APP_ID", "PRODUCT_DECISION_GITHUB_APP_INSTALL_ID", "PRODUCT_DECISION_GITHUB_APP_PRIVATE_KEY"):
    assert env[k]["valueFrom"]["secretKeyRef"] == {"name": "control-api-product-decision-github", "key": k}, env[k]
es = next(d for d in docs if d["kind"] == "ExternalSecret" and d["metadata"]["name"] == "control-api-product-decision-github")
keys = [item["secretKey"] for item in es["spec"]["data"]]
assert keys == [
    "PRODUCT_DECISION_GITHUB_APP_ID",
    "PRODUCT_DECISION_GITHUB_APP_INSTALL_ID",
    "PRODUCT_DECISION_GITHUB_APP_PRIVATE_KEY",
], keys
print("productDecision render ok")
PYPD

# Opt-in GitHub App event routing to scoped maintenance-spoke personas (#2580):
# Default off (zero GITHUB_SPOKE_ROUTING_* env vars), dryRun defaults true, deterministic renders,
# and fail-closed schema/template validation.
render "${CA_BASE[@]}" > "$out"
assert_not_grep 'GITHUB_SPOKE_ROUTING_' "$out" "githubWebhook.spokeRouting stays off by default"

! render "${CA_BASE[@]}" \
  --set controlApi.githubWebhook.spokeRouting.enabled=true \
  >/dev/null 2>&1 || fail "spokeRouting.enabled without githubWebhook.enabled must fail to render"

render "${CA_BASE[@]}" \
  --set controlApi.githubWebhook.enabled=true \
  --set controlApi.githubWebhook.spokeRouting.enabled=true \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].installationId=7001' \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].repositoryId=9001001' \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].repository=example-org/example-platform' \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].tenantSlug=maint-spoke' \
  > "$out"
render "${CA_BASE[@]}" \
  --set controlApi.githubWebhook.enabled=true \
  --set controlApi.githubWebhook.spokeRouting.enabled=true \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].installationId=7001' \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].repositoryId=9001001' \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].repository=example-org/example-platform' \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].tenantSlug=maint-spoke' \
  > "$out2"
diff -u "$out" "$out2" >/dev/null || fail "repeated helm template renders for githubWebhook.spokeRouting must be deterministic"
python3 - "$out" <<'PYGSR' || fail "githubWebhook.spokeRouting dry-run default render"
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["GITHUB_SPOKE_ROUTING_ENABLED"] == "true"
assert env["GITHUB_SPOKE_ROUTING_DRY_RUN"] == "true", "dryRun must default true"
assert env["GITHUB_SPOKE_ROUTING_REPLAY_WINDOW_SECONDS"] == "86400"
assert env["GITHUB_SPOKE_ROUTING_TURN_TIMEOUT_SECONDS"] == "300"
bindings = json.loads(env["GITHUB_SPOKE_ROUTING_BINDINGS"])
assert bindings == [{
    "installationId": 7001,
    "repository": "example-org/example-platform",
    "repositoryId": 9001001,
    "tenantSlug": "maint-spoke",
}], bindings
routes = [d for d in docs if d["kind"] == "HTTPRoute" and d["metadata"]["name"] == "control-api-github-webhook"]
assert routes == [], "private dry-run renders no public HTTPRoute"
print("githubWebhook.spokeRouting dry-run default render ok")
PYGSR

render "${CA_BASE[@]}" \
  --set controlApi.githubWebhook.enabled=true \
  --set controlApi.githubWebhook.spokeRouting.enabled=true \
  --set controlApi.githubWebhook.spokeRouting.dryRun=false \
  --set controlApi.githubWebhook.spokeRouting.replayWindowSeconds=3600 \
  --set controlApi.githubWebhook.spokeRouting.turnTimeoutSeconds=180 \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].installationId=7001' \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].repositoryId=9001001' \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].repository=example-org/example-platform' \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].tenantSlug=maint-spoke' \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].dependencySignals.enabled=true' \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].dependencySignals.access=granted' \
  > "$out"
python3 - "$out" <<'PYGSRLIVE' || fail "githubWebhook.spokeRouting explicit live opt-in render"
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["GITHUB_SPOKE_ROUTING_ENABLED"] == "true"
assert env["GITHUB_SPOKE_ROUTING_DRY_RUN"] == "false"
assert env["GITHUB_SPOKE_ROUTING_REPLAY_WINDOW_SECONDS"] == "3600"
assert env["GITHUB_SPOKE_ROUTING_TURN_TIMEOUT_SECONDS"] == "180"
bindings = json.loads(env["GITHUB_SPOKE_ROUTING_BINDINGS"])
assert bindings[0]["dependencySignals"] == {"access": "granted", "enabled": True}, bindings
print("githubWebhook.spokeRouting explicit live opt-in render ok")
PYGSRLIVE

! render "${CA_BASE[@]}" \
  --set controlApi.githubWebhook.enabled=true \
  --set controlApi.githubWebhook.spokeRouting.enabled=true \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].installationId=7001' \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].repository=example-org/example-platform' \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].tenantSlug=maint-spoke' \
  >/dev/null 2>&1 || fail "spokeRouting binding missing immutable repositoryId must fail schema validation"

! render "${CA_BASE[@]}" \
  --set controlApi.githubWebhook.enabled=true \
  --set controlApi.githubWebhook.spokeRouting.enabled=true \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].installationId=7001' \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].repositoryId=9001001' \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].repository=example-org/example-platform' \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].tenantSlug=maint-spoke' \
  --set 'controlApi.githubWebhook.spokeRouting.bindings[0].dependencySignals.access=maybe' \
  >/dev/null 2>&1 || fail "spokeRouting binding with invalid dependencySignals.access must fail schema validation"

# testbedVerification: default off; production ignores enabled=true; testbed enables the lane and
# omits legacy observer write/auto-verify env vars (Phase 2 fail-closed lock); platformTestbedCallers
# renders on any hub tier when non-empty.
render "${CA_BASE[@]}" > "$out"
assert_not_grep 'TESTBED_VERIFICATION_' "$out" "testbedVerification stays off by default"
assert_not_grep 'PLATFORM_REPOS_TESTBED_CALLERS' "$out" "PLATFORM_REPOS_TESTBED_CALLERS omitted when empty"

render "${CA_BASE[@]}" \
  --set testbedVerification.enabled=true \
  --set testbedVerification.intervalSeconds=180 \
  --set testbedVerification.webhookWakeEnabled=true \
  --set testbedVerification.platformTestbedCallers=5151:testbed-a \
  --set observerTokens.enabled=true \
  --set observerTokens.testbedAutoVerify=true \
  --set observerTokens.allowWorkflowDispatch=true \
  --set observerTokens.allowRepoWrites=true \
  > "$out"
python3 - "$out" <<'PYTVP' || fail "testbedVerification must stay inactive on production hub"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert "TESTBED_VERIFICATION_ENABLED" not in env, env
assert "TESTBED_VERIFICATION_INTERVAL_SECONDS" not in env, env
assert "TESTBED_VERIFICATION_WEBHOOK_WAKE" not in env, env
assert env["PLATFORM_REPOS_TESTBED_CALLERS"] == "5151:testbed-a", env
assert "OBSERVER_TESTBED_AUTO_VERIFY" not in env, env
assert "OBSERVER_ALLOW_WORKFLOW_DISPATCH" not in env, env
assert "OBSERVER_ALLOW_REPO_WRITES" not in env, env
print("testbedVerification ignored on production (platformTestbedCallers rendered) ok")
PYTVP

render "${CA_BASE[@]}" \
  --set hub.deploymentTier=testbed \
  --set testbedVerification.enabled=true \
  --set testbedVerification.intervalSeconds=120 \
  --set testbedVerification.webhookWakeEnabled=true \
  --set observerTokens.enabled=true \
  --set observerTokens.testbedAutoVerify=true \
  --set observerTokens.allowWorkflowDispatch=true \
  --set observerTokens.allowRepoWrites=true \
  > "$out"
python3 - "$out" <<'PYTVT' || fail "testbedVerification active on testbed must omit legacy observer write/auto-verify env vars"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
env = {e["name"]: e.get("value") for e in dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env["TESTBED_VERIFICATION_ENABLED"] == "true", env
assert env["TESTBED_VERIFICATION_INTERVAL_SECONDS"] == "120", env
assert env["TESTBED_VERIFICATION_WEBHOOK_WAKE"] == "true", env
assert "OBSERVER_TESTBED_AUTO_VERIFY" not in env, env
assert "OBSERVER_ALLOW_WORKFLOW_DISPATCH" not in env, env
assert "OBSERVER_ALLOW_REPO_WRITES" not in env, env
print("testbedVerification active on testbed (phase 2 lock) ok")
PYTVT

pass
