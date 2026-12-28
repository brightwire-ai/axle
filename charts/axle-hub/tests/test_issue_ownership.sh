#!/usr/bin/env bash
# #2575: Issue ownership guard Helm deployment settings and default-off contract.
# Proves runners.issueOwnership stays off by default, opt-in reaches control-api and mcp-planka
# with 4-hour default claim TTL (14400s), custom TTLs/tenants/boards render cleanly,
# controlApi.mcpPlanka mounts the dedicated secret and NetworkPolicy, and invalid values fail.
source "$(dirname "$0")/lib.sh"
skip_without_helm

out_default=$(mktemp)
out_on=$(mktemp)
out_custom=$(mktemp)
trap 'rm -f "$out_default" "$out_on" "$out_custom"' EXIT

PUB=$'-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAqaff4WwR5q1uo+18+k7lm+huZVtWKcRog/m3KwNOG0I=\n-----END PUBLIC KEY-----'
CA_IMG=registry.example.com/axle/control-api@sha256:1111111111111111111111111111111111111111111111111111111111111111
PLANKA_IMG=registry.example.com/axle/mcp-planka@sha256:2222222222222222222222222222222222222222222222222222222222222222
RUNNER_IMG=registry.example.com/axle/runner@sha256:3333333333333333333333333333333333333333333333333333333333333333

base=(
  --set controlApi.enabled=true
  --set controlApi.image="$CA_IMG"
  --set controlApi.db.host=10.0.0.5
  --set controlApi.serviceAccount.gsaEmail=control-api@example-project.iam.gserviceaccount.com
  --set 'controlApi.tenants[0].slug=alpha'
  --set governedGateway.enabled=true
  --set governedGateway.serviceAccount.gsaEmail=governed-gateway@example-project.iam.gserviceaccount.com
  --set governedGateway.signing.enabled=true --set "governedGateway.signing.publicKey=$PUB"
  --set 'governedGateway.tenants.alpha.policySet=default'
  --set 'governedGateway.tenants.alpha.servers[0]=planka'
  --set mcp.servers.planka.enabled=true
  --set mcp.servers.planka.image="$PLANKA_IMG"
  --set mcp.servers.planka.gsaEmail=mcp-planka@example-project.iam.gserviceaccount.com
  --set 'mcp.servers.planka.tenants[0]=alpha'
)

# 1. Default-off: no issue ownership env vars, no mcp-planka control-api token/policy.
render "${base[@]}" > "$out_default"
assert_not_grep 'RUNNER_ISSUE_OWNERSHIP_ENABLED' "$out_default" "issue ownership off by default in control-api"
assert_not_grep 'RUNNER_ISSUE_CLAIM_TTL_SECONDS' "$out_default" "claim TTL absent when issue ownership is off"
assert_not_grep 'RUNNER_ISSUE_RESERVATION_TTL_SECONDS' "$out_default" "reservation TTL absent when issue ownership is off"
assert_not_grep 'MCP_PLANKA_ISSUE_OWNERSHIP_ENABLED' "$out_default" "mcp-planka issue ownership off by default"
assert_not_grep 'MCP_PLANKA_TOKEN_FILE' "$out_default" "mcp-planka token file absent when disabled"
assert_not_grep 'axle-ingress-control-api-mcp-planka' "$out_default" "mcp-planka ingress policy absent when disabled"

# 2. Opt-in with defaults: 4h claim TTL (14400s), 300s reservation TTL, token wiring, NetworkPolicy.
render "${base[@]}" \
  --set runners.enabled=true \
  --set runners.image="$RUNNER_IMG" \
  --set runners.serviceAccount.gsaEmail=runner@example-project.iam.gserviceaccount.com \
  --set runners.issueOwnership.enabled=true \
  --set controlApi.mcpPlanka.enabled=true \
  --set controlApi.mcpPlanka.tokenSecret=control-api-mcp-planka-token \
  > "$out_on"

python3 - "$out_on" <<'PY'
import sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by_kind_name = {(d["kind"], d["metadata"]["name"]): d for d in docs}

ca = by_kind_name[("Deployment", "control-api")]
ca_env = {e["name"]: e.get("value") for e in ca["spec"]["template"]["spec"]["containers"][0]["env"]}
assert ca_env.get("RUNNER_ISSUE_OWNERSHIP_ENABLED") == "true", ca_env
assert ca_env.get("RUNNER_ISSUE_CLAIM_TTL_SECONDS") == "14400", ca_env
assert ca_env.get("RUNNER_ISSUE_RESERVATION_TTL_SECONDS") == "300", ca_env
assert ca_env.get("MCP_PLANKA_TOKEN_FILE") == "/etc/axle/mcp-planka/token", ca_env

ca_vols = {v["name"]: v for v in ca["spec"]["template"]["spec"]["volumes"]}
assert ca_vols["mcp-planka-token"]["secret"]["secretName"] == "control-api-mcp-planka-token"

mp = by_kind_name[("Deployment", "mcp-planka")]
mp_env = {e["name"]: e.get("value") for e in mp["spec"]["template"]["spec"]["containers"][0]["env"]}
assert mp_env.get("MCP_PLANKA_ISSUE_OWNERSHIP_ENABLED") == "true", mp_env
assert mp_env.get("CONTROL_API_URL") == "http://control-api.platform.svc.cluster.local:8080", mp_env
assert mp_env.get("CONTROL_API_TOKEN_FILE") == "/etc/mcp/control-api/token", mp_env

mp_vols = {v["name"]: v for v in mp["spec"]["template"]["spec"]["volumes"]}
assert mp_vols["control-api-token"]["secret"]["secretName"] == "control-api-mcp-planka-token"

np = by_kind_name.get(("NetworkPolicy", "axle-ingress-control-api-mcp-planka"))
assert np is not None, "missing NetworkPolicy/axle-ingress-control-api-mcp-planka"
assert np["spec"]["podSelector"]["matchLabels"]["app.kubernetes.io/name"] == "control-api"
from_sel = np["spec"]["ingress"][0]["from"][0]["podSelector"]["matchLabels"]
assert from_sel == {"app.kubernetes.io/name": "mcp-planka", "axle.dev/component": "mcp-server"}
assert np["spec"]["ingress"][0]["ports"][0]["port"] == 8080
PY

# 3. Custom TTLs, tenant list, and board list reach both control-api and mcp-planka.
render "${base[@]}" \
  --set runners.issueOwnership.enabled=true \
  --set runners.issueOwnership.claimTtlSeconds=21600 \
  --set runners.issueOwnership.reservationTtlSeconds=600 \
  --set 'runners.issueOwnership.tenants[0]=alpha' \
  --set 'runners.issueOwnership.boards[0]=Maintainer Board' \
  --set controlApi.mcpPlanka.enabled=true \
  --set controlApi.mcpPlanka.tokenSecret=control-api-mcp-planka-token \
  > "$out_custom"

python3 - "$out_custom" <<'PY'
import sys, yaml

docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
by_kind_name = {(d["kind"], d["metadata"]["name"]): d for d in docs}

ca_env = {e["name"]: e.get("value") for e in by_kind_name[("Deployment", "control-api")]["spec"]["template"]["spec"]["containers"][0]["env"]}
assert ca_env.get("RUNNER_ISSUE_CLAIM_TTL_SECONDS") == "21600", ca_env
assert ca_env.get("RUNNER_ISSUE_RESERVATION_TTL_SECONDS") == "600", ca_env
assert ca_env.get("RUNNER_ISSUE_OWNERSHIP_TENANTS") == "alpha", ca_env
assert ca_env.get("RUNNER_ISSUE_OWNERSHIP_BOARDS") == "Maintainer Board", ca_env

mp_env = {e["name"]: e.get("value") for e in by_kind_name[("Deployment", "mcp-planka")]["spec"]["template"]["spec"]["containers"][0]["env"]}
assert mp_env.get("MCP_PLANKA_ISSUE_OWNERSHIP_ENABLED") == "true", mp_env
assert mp_env.get("MCP_PLANKA_ISSUE_OWNERSHIP_TENANTS") == "alpha", mp_env
assert mp_env.get("MCP_PLANKA_ISSUE_OWNERSHIP_BOARDS") == "Maintainer Board", mp_env
PY

# 4. Schema and distinct-secret guards reject invalid settings.
! render "${base[@]}" --set runners.issueOwnership.claimTtlSeconds=30 >/dev/null 2>&1 \
  || fail "claimTtlSeconds < 60 must fail schema validation"
! render "${base[@]}" --set runners.issueOwnership.reservationTtlSeconds=10 >/dev/null 2>&1 \
  || fail "reservationTtlSeconds < 30 must fail schema validation"
! render "${base[@]}" --set controlApi.mcpPlanka.enabled=true --set controlApi.mcpPlanka.tokenSecret=control-api-hub-token >/dev/null 2>&1 \
  || fail "mcpPlanka.tokenSecret must not reuse hubTokenSecretName"

# 5. Decoupled flags guard: enabling runners.issueOwnership with mcp-planka enabled but no Control API token fails template render.
! render "${base[@]}" --set runners.issueOwnership.enabled=true >/dev/null 2>&1 \
  || fail "runners.issueOwnership.enabled=true without controlApi.mcpPlanka.enabled or CONTROL_API_TOKEN(_FILE) must fail render"
render "${base[@]}" \
  --set runners.issueOwnership.enabled=true \
  --set mcp.servers.planka.env.CONTROL_API_TOKEN_FILE=/custom/path/token \
  >/dev/null

pass
