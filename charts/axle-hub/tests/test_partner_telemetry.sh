#!/usr/bin/env bash
# Opt-in partnerTelemetry chart render and schema tests (isolated from observerTokens).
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

# 1. Default off: neither PARTNER_TELEMETRY_ENABLED nor MCP_AXLE_PARTNER_TELEMETRY_ENABLED is emitted.
render "${CA_BASE[@]}" "${MCP_ON[@]}" > "$out"
python3 - "$out" <<'PY' || fail "partnerTelemetry default off"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
mcp_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
mcp_env = {e["name"]: e for e in mcp_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert "PARTNER_TELEMETRY_ENABLED" not in ca_env, ca_env
assert "MCP_AXLE_PARTNER_TELEMETRY_ENABLED" not in mcp_env, mcp_env
print("partnerTelemetry default off ok")
PY

# 2. Enabling observerTokens (even on testbed with all flags) must NOT enable partnerTelemetry.
render "${CA_BASE[@]}" "${MCP_ON[@]}" \
  --set hub.deploymentTier=testbed \
  --set observerTokens.enabled=true \
  --set observerTokens.handoffEnabled=true \
  --set observerTokens.testbedAutoVerify=true \
  --set observerTokens.testbedLeaseEnabled=true \
  --set observerTokens.allowWorkflowDispatch=true \
  --set observerTokens.allowRepoWrites=true > "$out"
python3 - "$out" <<'PY' || fail "observerTokens must not enable partnerTelemetry"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
mcp_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
mcp_env = {e["name"]: e for e in mcp_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert "PARTNER_TELEMETRY_ENABLED" not in ca_env, ca_env
assert "MCP_AXLE_PARTNER_TELEMETRY_ENABLED" not in mcp_env, mcp_env
print("partnerTelemetry isolated from observerTokens ok")
PY

# 3. Enabling partnerTelemetry.enabled=true wires both control-api and mcp-axle,
#    without enabling observerTokens or any testbed/handoff flags.
render "${CA_BASE[@]}" "${MCP_ON[@]}" --set partnerTelemetry.enabled=true > "$out"
python3 - "$out" <<'PY' || fail "partnerTelemetry enabled wired"
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
mcp_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "mcp-axle")
ca_dep = next(d for d in docs if d["kind"] == "Deployment" and d["metadata"]["name"] == "control-api")
mcp_env = {e["name"]: e for e in mcp_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
ca_env = {e["name"]: e for e in ca_dep["spec"]["template"]["spec"]["containers"][0]["env"]}
assert ca_env["PARTNER_TELEMETRY_ENABLED"]["value"] == "true", ca_env
assert mcp_env["MCP_AXLE_PARTNER_TELEMETRY_ENABLED"]["value"] == "true", mcp_env
assert "OBSERVER_TOKENS_ENABLED" not in ca_env, ca_env
assert "MCP_AXLE_OBSERVER_TOKENS_ENABLED" not in mcp_env, mcp_env
print("partnerTelemetry enabled wired ok")
PY

# 4. Schema rejects non-boolean enabled and unknown keys.
if render "${CA_BASE[@]}" "${MCP_ON[@]}" --set partnerTelemetry.enabled=sometimes >/dev/null 2>&1; then
  fail "schema accepted non-boolean partnerTelemetry.enabled"
fi
if render "${CA_BASE[@]}" "${MCP_ON[@]}" --set partnerTelemetry.unknownFlag=true >/dev/null 2>&1; then
  fail "schema accepted unknown partnerTelemetry key"
fi

pass
