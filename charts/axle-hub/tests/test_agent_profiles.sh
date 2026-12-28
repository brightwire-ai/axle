#!/usr/bin/env bash
# Opt-in versioned agentProfiles & branch-scoped git push tokens chart tests (#2328).
# shellcheck disable=SC1091
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
trap 'rm -f "$out"' EXIT

DIGEST=sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
BASE=(
  --set controlApi.enabled=true
  --set "controlApi.image=registry.example.com/axle/control-api@$DIGEST"
  --set controlApi.db.host=10.0.0.1
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com
  --set keycloak.hostname=auth.example.test
  --set mcpAxle.enabled=true
  --set "mcpAxle.image=registry.example.com/axle/mcp-axle@$DIGEST"
  --set mcpAxle.hostname=mcp.example.test
  --set-json 'mcpAxle.network.edgeCidrs=["130.211.0.0/22","35.191.0.0/16"]'
)

# Default off: neither control-api nor mcp-axle renders AGENT_PROFILES_* or CODING_AGENT_CLIENTS.
render "${BASE[@]}" > "$out"
assert_not_grep 'AGENT_PROFILES_ENABLED' "$out" "AGENT_PROFILES_ENABLED rendered while disabled"
assert_not_grep 'AGENT_GIT_PUSH_ENABLED' "$out" "AGENT_GIT_PUSH_ENABLED rendered while disabled"
assert_not_grep 'CODING_AGENT_CLIENTS' "$out" "CODING_AGENT_CLIENTS rendered while disabled"

# Enabled with clients + gitPushEnabled renders exact env vars on control-api and mcp-axle.
render "${BASE[@]}" \
  --set agentProfiles.enabled=true \
  --set agentProfiles.gitPushEnabled=true \
  --set-json 'agentProfiles.allowedRepos=["example-org/axle"]' \
  --set agentProfiles.maxMintsPerHour=15 \
  --set-json 'agentProfiles.clients=[{"clientId":"axle-coder-claude","lane":"coding-agent","tool":"claude-code"},{"clientId":"axle-auditor-grok","lane":"auditor","tool":"grok-bot"}]' \
  > "$out"

python3 - "$out" <<'PY' || fail "agentProfiles env assertions"
import json, sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
deps = {d["metadata"]["name"]: d for d in docs if d.get("kind") == "Deployment"}

ca_env = {e["name"]: e["value"] for e in deps["control-api"]["spec"]["template"]["spec"]["containers"][0]["env"] if "value" in e}
assert ca_env["AGENT_PROFILES_ENABLED"] == "true", ca_env
assert ca_env["AGENT_GIT_PUSH_ENABLED"] == "true", ca_env
assert ca_env["AGENT_GIT_ALLOWED_REPOS"] == "example-org/axle", ca_env
assert ca_env["AGENT_GIT_MAX_MINTS_PER_HOUR"] == "15", ca_env
clients = json.loads(ca_env["CODING_AGENT_CLIENTS"])
assert len(clients) == 2 and clients[0]["tool"] == "claude-code" and clients[1]["lane"] == "auditor", clients

mcp_env = {e["name"]: e["value"] for e in deps["mcp-axle"]["spec"]["template"]["spec"]["containers"][0]["env"] if "value" in e}
assert mcp_env["MCP_AXLE_AGENT_PROFILES_ENABLED"] == "true", mcp_env
assert mcp_env["MCP_AXLE_AGENT_GIT_PUSH_ENABLED"] == "true", mcp_env
assert json.loads(mcp_env["MCP_AXLE_CODING_AGENT_CLIENTS"]) == clients
PY

# Schema rejects invalid lane or unknown keys.
! render "${BASE[@]}" \
  --set-json 'agentProfiles.clients=[{"clientId":"c1","lane":"hub-admin","tool":"claude-code"}]' \
  >/dev/null 2>&1 || fail "schema accepted invalid agentProfiles lane"
! render "${BASE[@]}" --set agentProfiles.bogus=1 >/dev/null 2>&1 \
  || fail "schema accepted unknown agentProfiles key"

pass "agentProfiles chart defaults, opt-in env wiring, and schema guards"
