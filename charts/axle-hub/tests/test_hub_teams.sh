#!/usr/bin/env bash
# Hub on Teams (plan unit A11, PRD D9): controlApi.chat.provider teams renders the hub bot ExternalSecret from
# platform--hub-msteams--{APP_ID,APP_PASSWORD,TENANT_ID} (in-vault dashes on azure), the HUB_CHAT_* / HUB_MSTEAMS_* env
# and the mcp-axle MCP_AXLE_HUB_CHAT_* env, with chat, hubMattermost and mentionRouter off and no Mattermost env,
# ExternalSecret or hub-realm mattermost client. The ClusterSecretStore serves `hub` through
# platformSecrets.extraNamespaces. Mixing teams with the Mattermost features refuses to render. provider mattermost
# (the default) renders nothing new: the default render is byte-identical with and without the key.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
skip_without_helm
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
DIGEST=sha256:1111111111111111111111111111111111111111111111111111111111111111
OPS='19:hubops0123456789@thread.tacv2'
ALERTS='19:hubalerts0123456789@thread.tacv2'
capi=(--set controlApi.enabled=true --set "controlApi.image=registry.example.com/axle/control-api@$DIGEST"
  --set controlApi.db.host=10.0.0.5 --set 'controlApi.tenants[0].slug=alpha' --set 'controlApi.tenants[0].profile=lite'
  --set-string 'controlApi.db.sslCa=-----BEGIN CERTIFICATE-----' --set keycloak.hostname=auth.example.test
  --set mcpAxle.enabled=true --set "mcpAxle.image=registry.example.com/axle/mcp-axle@$DIGEST" --set mcpAxle.hostname=mcp.example.test)
azure=(--set cloud.provider=azure --set cloud.azure.platformVaultUrl=https://kv-ax1-platform.vault.azure.net
  --set cloud.azure.tenantId=00000000-0000-0000-0000-000000000000 --set cloud.azure.keyVaultPrefix=ax1
  --set cloud.azure.externalSecretsClientId=22222222-2222-2222-2222-222222222222 --set cloud.azure.controlApiClientId=33333333-3333-3333-3333-333333333333
  --set cloud.azure.clientIds.llmProxy=44444444-4444-4444-4444-444444444444)
teams=(--set controlApi.chat.provider=teams
  --set controlApi.chat.teams.serviceUrl=https://smba.trafficmanager.net/emea/
  --set-string "controlApi.chat.teams.opsConversationId=$OPS" --set-string "controlApi.chat.teams.alertsConversationId=$ALERTS"
  --set controlApi.chat.teams.teamId=9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d --set controlApi.chat.teams.hubHostname=hub.example.test  # gitleaks:allow (placeholder ids, not credentials)
  --set controlApi.chat.teams.tools.enabled=true --set controlApi.chat.teams.tools.allowWrites=true
  --set 'platformSecrets.extraNamespaces={hub}')

render "${capi[@]}" "${azure[@]}" "${teams[@]}" > "$tmp/teams.yaml"
python3 - "$tmp/teams.yaml" "$OPS" "$ALERTS" <<'PY'
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
ops, alerts = sys.argv[2], sys.argv[3]
by = {(d["kind"], d["metadata"]["name"]): d for d in docs}
es = by[("ExternalSecret", "control-api-hub-teams")]
assert es["metadata"]["namespace"] == "platform"
assert [(x["secretKey"], x["remoteRef"]["key"]) for x in es["spec"]["data"]] == [
    ("APP_ID", "platform--hub-msteams--APP-ID"), ("APP_PASSWORD", "platform--hub-msteams--APP-PASSWORD"), ("TENANT_ID", "platform--hub-msteams--TENANT-ID")], es["spec"]["data"]
assert ("ExternalSecret", "control-api-mattermost") not in by
store = next(d for d in docs if d["kind"] == "ClusterSecretStore")
nss = store["spec"]["conditions"][0]["namespaces"]
assert "hub" in nss and "platform" in nss, nss
def env_of(name, container):
    dep = by[("Deployment", name)]
    c = next(c for c in dep["spec"]["template"]["spec"]["containers"] if c["name"] == container)
    return {e["name"]: e for e in c["env"]}
env = env_of("control-api", "control-api")
val = lambda k: env[k].get("value")
assert val("HUB_CHAT_PROVIDER") == "teams"
assert val("HUB_CHAT_TEAMS_SERVICE_URL") == "https://smba.trafficmanager.net/emea/"
assert val("HUB_CHAT_TEAMS_OPS_CONVERSATION_ID") == ops and val("HUB_CHAT_TEAMS_ALERTS_CONVERSATION_ID") == alerts
assert val("HUB_CHAT_TEAMS_TEAM_ID") == "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d" and val("HUB_HOSTNAME") == "hub.example.test"
assert val("HUB_CHAT_TOOLS_ENABLED") == "true" and val("HUB_CHAT_TOOLS_ALLOW_WRITES") == "true"
for k in ("APP_ID", "APP_PASSWORD", "TENANT_ID"):
    ref = env[f"HUB_MSTEAMS_{k}"]["valueFrom"]["secretKeyRef"]
    assert ref == {"name": "control-api-hub-teams", "key": k}, ref
for k in ("MATTERMOST_URL", "MATTERMOST_BOT_TOKEN", "MATTERMOST_TEAM", "MENTION_ROUTER_ENABLED", "HUB_MATTERMOST_ASSISTANT_TOKEN"):
    assert k not in env, k
assert val("HUB_MATTERMOST_ENABLED") == "false"
edge = env_of("mcp-axle", "mcp-axle")
assert edge["MCP_AXLE_HUB_CHAT_PROVIDER"]["value"] == "teams"
assert edge["MCP_AXLE_HUB_CHAT_ENABLED"]["value"] == "true" and edge["MCP_AXLE_HUB_CHAT_ALLOW_WRITES"]["value"] == "true"
assert edge["MCP_AXLE_MATTERMOST_ENABLED"]["value"] == "false" and edge["MCP_AXLE_MENTION_QUEUE_ENABLED"]["value"] == "false"
# No hub Mattermost at all: no chat namespace glue, no mention router, no hub-realm mattermost client.
assert not [d for d in docs if d["metadata"].get("labels", {}).get("axle.dev/component") in ("chat", "chat-hook")]
realm = next(d for d in docs if d["kind"] == "ConfigMap" and "realms.json" in d.get("data", {}))
hub = json.loads(realm["data"]["realms.json"])["hubRealm"]
assert "mattermost" not in [c["clientId"] for c in hub["clients"]]
PY

# gcp: remoteRef keeps the logical names.
render "${capi[@]}" --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com "${teams[@]}" > "$tmp/gcp.yaml"
assert_grep 'key: "platform--hub-msteams--APP_PASSWORD"' "$tmp/gcp.yaml" "gcp remoteRef keeps the logical name"

# provider none: no hub chat env beyond the provider, no secret.
render "${capi[@]}" --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com --set controlApi.chat.provider=none > "$tmp/none.yaml"
assert_grep 'value: "none"' "$tmp/none.yaml" "HUB_CHAT_PROVIDER none"
assert_not_grep 'control-api-hub-teams|HUB_MSTEAMS_' "$tmp/none.yaml" "no Teams secret with provider none"

# Refusals: teams with the Mattermost features, missing ops channel or service URL, a bad conversation id,
# and a hub-realm mattermost client with chat off.
refuse() {
  local why="$1" want="$2"; shift 2
  if render "${capi[@]}" "${azure[@]}" "$@" >/dev/null 2>"$tmp/err"; then fail "$why must not render"; fi
  grep -q -- "$want" "$tmp/err" || fail "$why: expected '$want' in: $(cat "$tmp/err")"
}
refuse "teams with controlApi.chat.enabled" "needs controlApi.chat.provider mattermost" "${teams[@]}" --set controlApi.chat.enabled=true --set controlApi.chat.team=t
refuse "teams with hubMattermost" "hubMattermost.enabled needs controlApi.chat.provider mattermost" "${teams[@]}" --set hubMattermost.enabled=true
refuse "teams with the mention router" "Mattermost-only" "${teams[@]}" --set mentionRouter.enabled=true
refuse "teams without ops channel" "opsConversationId is required" --set controlApi.chat.provider=teams --set controlApi.chat.teams.serviceUrl=https://smba.trafficmanager.net/emea/
refuse "teams without service URL" "serviceUrl is required" --set controlApi.chat.provider=teams --set-string "controlApi.chat.teams.opsConversationId=$OPS"
if render "${capi[@]}" "${azure[@]}" "${teams[@]}" --set-string controlApi.chat.teams.opsConversationId=hub-ops >/dev/null 2>&1; then fail "schema must reject a channel name as the ops conversation id"; fi
refuse "hub-realm mattermost client with chat off" "the hub chat OIDC client" "${teams[@]}" \
  --set-json 'keycloak.realmBootstrap.hubRealm.clients=[{"clientId":"mattermost","secretName":"keycloak-client-mattermost","namespace":"hub","redirectUris":[],"webOrigins":[]}]'

# Default (mattermost) is unchanged: the provider key set explicitly renders the same bytes as the default.
render > "$tmp/a.yaml"
render --set controlApi.chat.provider=mattermost > "$tmp/b.yaml"
cmp -s "$tmp/a.yaml" "$tmp/b.yaml" || fail "provider mattermost must render byte-identical to the default"
render "${capi[@]}" --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com > "$tmp/c.yaml"
assert_not_grep 'HUB_CHAT_|HUB_MSTEAMS_|MCP_AXLE_HUB_CHAT_|hub-msteams' "$tmp/c.yaml" "Mattermost hub renders no hub chat env"
pass
