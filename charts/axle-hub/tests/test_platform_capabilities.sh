#!/usr/bin/env bash
# Opt-in platform capabilities chart render and schema tests (#2506):
# - githubPlatformExtensions (#2493)
# - antigravityDispatch (#2495 / #2323)
# - githubGovernance (#2497 / #2325)
# shellcheck source=charts/axle-hub/tests/lib.sh
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
trap 'rm -f "$out"' EXIT

DIGEST=sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
CA_BASE=(
  --set controlApi.enabled=true
  --set "controlApi.image=registry.example.com/axle/control-api@$DIGEST"
  --set controlApi.db.host=10.0.0.1
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com
  --set keycloak.hostname=auth.example.test
)
MCP_ON=(
  --set mcpAxle.enabled=true
  --set "mcpAxle.image=registry.example.com/axle/mcp-axle@$DIGEST"
  --set mcpAxle.hostname=mcp.example.test
  --set-json 'mcpAxle.network.edgeCidrs=["130.211.0.0/22","35.191.0.0/16"]'
)

# 1. Default off: none of the three capabilities emit env vars on control-api or mcp-axle.
render "${CA_BASE[@]}" "${MCP_ON[@]}" > "$out"
python3 - "$out" <<'PY' || fail "platform capabilities default off"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
mcp_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
mcp_env = {e["name"]: e for e in mcp_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
for k in [
    "GITHUB_PLATFORM_EXTENSIONS_ENABLED",
    "GITHUB_PLATFORM_EXTENSIONS_SUB_ISSUES_LINK_ENABLED",
    "ANTIGRAVITY_BRIDGE_ENABLED",
    "ANTIGRAVITY_BRIDGE_SPOKE_SLUG",
    "ANTIGRAVITY_BRIDGE_ALLOWED_REPOS",
    "ANTIGRAVITY_BRIDGE_WEBHOOK_URL",
    "ANTIGRAVITY_BRIDGE_WEBHOOK_SECRET",
    "GITHUB_GOVERNANCE_ENABLED",
    "GITHUB_GOVERNANCE_REPOS",
    "GITHUB_GOVERNANCE_POLICY_REPO",
    "GITHUB_GOVERNANCE_POLICY_PATH",
    "GITHUB_GOVERNANCE_OWNER_EMAILS",
    "GITHUB_GOVERNANCE_SPOKE_SLUGS",
    "GITHUB_GOVERNANCE_STALLED_HOURS",
]:
    assert k not in ca_env, f"{k} must not be emitted when disabled: {ca_env}"
assert "MCP_AXLE_GITHUB_PLATFORM_EXTENSIONS_ENABLED" not in mcp_env, mcp_env
print("platform capabilities default off ok")
PY

# 2. Sub-flags stay fail-closed when parent enabled=false.
render "${CA_BASE[@]}" "${MCP_ON[@]}" \
  --set githubPlatformExtensions.enabled=false \
  --set githubPlatformExtensions.subIssuesLinkEnabled=true \
  --set antigravityDispatch.enabled=false \
  --set-json 'antigravityDispatch.allowedRepos=["example-org/example-repo"]' \
  --set antigravityDispatch.webhookUrl=https://bridge.example.test/dispatch \
  --set antigravityDispatch.webhookSecretName=bridge-secret \
  --set githubGovernance.enabled=false \
  --set-json 'githubGovernance.trackedRepos=["example-org/example-repo"]' \
  --set-json 'githubGovernance.ownerEmails=["owner@example.test"]' > "$out"
python3 - "$out" <<'PY' || fail "sub-flags must stay fail-closed when parent enabled=false"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
mcp_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
mcp_env = {e["name"]: e for e in mcp_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
for k in [
    "GITHUB_PLATFORM_EXTENSIONS_ENABLED",
    "GITHUB_PLATFORM_EXTENSIONS_SUB_ISSUES_LINK_ENABLED",
    "ANTIGRAVITY_BRIDGE_ENABLED",
    "ANTIGRAVITY_BRIDGE_ALLOWED_REPOS",
    "ANTIGRAVITY_BRIDGE_WEBHOOK_URL",
    "ANTIGRAVITY_BRIDGE_WEBHOOK_SECRET",
    "GITHUB_GOVERNANCE_ENABLED",
    "GITHUB_GOVERNANCE_REPOS",
    "GITHUB_GOVERNANCE_OWNER_EMAILS",
]:
    assert k not in ca_env, f"{k} leaked while parent disabled"
assert "MCP_AXLE_GITHUB_PLATFORM_EXTENSIONS_ENABLED" not in mcp_env
print("sub-flags fail-closed ok")
PY

# 3. Enabling all three wires control-api and mcp-axle env vars cleanly.
render "${CA_BASE[@]}" "${MCP_ON[@]}" \
  --set githubPlatformExtensions.enabled=true \
  --set githubPlatformExtensions.subIssuesLinkEnabled=true \
  --set antigravityDispatch.enabled=true \
  --set antigravityDispatch.maintenanceSpokeSlug=axle-maint \
  --set-json 'antigravityDispatch.allowedRepos=["example-org/example-platform","example-org/example-fleet"]' \
  --set antigravityDispatch.transport=webhook \
  --set antigravityDispatch.webhookUrl=https://bridge.example.test/dispatch \
  --set antigravityDispatch.webhookSecretName=control-api-antigravity-bridge \
  --set antigravityDispatch.webhookSecretKey=WEBHOOK_HMAC_SECRET \
  --set githubGovernance.enabled=true \
  --set-json 'githubGovernance.trackedRepos=["example-org/example-platform","example-org/example-fleet"]' \
  --set githubGovernance.policyRepo=example-org/example-platform \
  --set githubGovernance.policyPath=.github/maintainer-policy.yml \
  --set-json 'githubGovernance.ownerEmails=["owner@example.test","backup@example.test"]' \
  --set-json 'githubGovernance.spokeOptInSlugs=["acme"]' \
  --set githubGovernance.stalledHours=6 > "$out"
python3 - "$out" <<'PY' || fail "platform capabilities enabled wiring"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
mcp_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
mcp_env = {e["name"]: e for e in mcp_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}

# Phase 3 GitHub platform extensions
assert ca_env["GITHUB_PLATFORM_EXTENSIONS_ENABLED"]["value"] == "true", ca_env
assert ca_env["GITHUB_PLATFORM_EXTENSIONS_SUB_ISSUES_LINK_ENABLED"]["value"] == "true", ca_env
assert mcp_env["MCP_AXLE_GITHUB_PLATFORM_EXTENSIONS_ENABLED"]["value"] == "true", mcp_env

# Antigravity spoke bridge
assert ca_env["ANTIGRAVITY_BRIDGE_ENABLED"]["value"] == "true", ca_env
assert ca_env["ANTIGRAVITY_BRIDGE_SPOKE_SLUG"]["value"] == "axle-maint", ca_env
assert ca_env["ANTIGRAVITY_BRIDGE_ALLOWED_REPOS"]["value"] == "example-org/example-platform,example-org/example-fleet", ca_env
assert ca_env["ANTIGRAVITY_BRIDGE_WEBHOOK_URL"]["value"] == "https://bridge.example.test/dispatch", ca_env
assert ca_env["ANTIGRAVITY_BRIDGE_WEBHOOK_SECRET"]["valueFrom"]["secretKeyRef"] == {
    "name": "control-api-antigravity-bridge",
    "key": "WEBHOOK_HMAC_SECRET",
}, ca_env["ANTIGRAVITY_BRIDGE_WEBHOOK_SECRET"]

# Pulse GitHub Governance
assert ca_env["GITHUB_GOVERNANCE_ENABLED"]["value"] == "true", ca_env
assert ca_env["GITHUB_GOVERNANCE_REPOS"]["value"] == "example-org/example-platform,example-org/example-fleet", ca_env
assert ca_env["GITHUB_GOVERNANCE_POLICY_REPO"]["value"] == "example-org/example-platform", ca_env
assert ca_env["GITHUB_GOVERNANCE_POLICY_PATH"]["value"] == ".github/maintainer-policy.yml", ca_env
assert ca_env["GITHUB_GOVERNANCE_OWNER_EMAILS"]["value"] == "owner@example.test,backup@example.test", ca_env
assert ca_env["GITHUB_GOVERNANCE_SPOKE_SLUGS"]["value"] == "acme", ca_env
assert ca_env["GITHUB_GOVERNANCE_STALLED_HOURS"]["value"] == "6", ca_env
print("platform capabilities enabled wiring ok")
PY

# 4. antigravityDispatch.transport=queue omits webhook URL/secret even if set.
render "${CA_BASE[@]}" "${MCP_ON[@]}" \
  --set antigravityDispatch.enabled=true \
  --set antigravityDispatch.transport=queue \
  --set-json 'antigravityDispatch.allowedRepos=["example-org/example-platform"]' \
  --set antigravityDispatch.webhookUrl=https://bridge.example.test/dispatch \
  --set antigravityDispatch.webhookSecretName=control-api-antigravity-bridge > "$out"
python3 - "$out" <<'PY' || fail "antigravityDispatch queue transport omits webhook env vars"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert ca_env["ANTIGRAVITY_BRIDGE_ENABLED"]["value"] == "true", ca_env
assert ca_env["ANTIGRAVITY_BRIDGE_ALLOWED_REPOS"]["value"] == "example-org/example-platform", ca_env
assert "ANTIGRAVITY_BRIDGE_WEBHOOK_URL" not in ca_env, ca_env
assert "ANTIGRAVITY_BRIDGE_WEBHOOK_SECRET" not in ca_env, ca_env
print("antigravityDispatch queue transport ok")
PY

# 5. Schema rejects invalid types, patterns, enums, and unknown keys.
bad_cases=(
  "--set" "githubPlatformExtensions.enabled=yes"
  "--set" "githubPlatformExtensions.unknownKey=true"
  "--set" "antigravityDispatch.transport=grpc"
  "--set-json" 'antigravityDispatch.allowedRepos=["not-a-repo"]'
  "--set" "antigravityDispatch.unknownKey=true"
  "--set" "githubGovernance.stalledHours=0"
  "--set-json" 'githubGovernance.ownerEmails=["not-an-email"]'
  "--set-json" 'githubGovernance.trackedRepos=["badrepo"]'
  "--set" "githubGovernance.unknownKey=true"
)
for ((i = 0; i < ${#bad_cases[@]}; i += 2)); do
  flag="${bad_cases[i]}"
  arg="${bad_cases[i + 1]}"
  if render "${CA_BASE[@]}" "${MCP_ON[@]}" "$flag" "$arg" >/dev/null 2>&1; then
    fail "schema accepted invalid input: $flag $arg"
  fi
done

pass
