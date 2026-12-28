#!/usr/bin/env bash
# Actor policies (Q1/Q2) and tenant actor settings survive Helm rendering; invalid scopes fail rendering.
source "$(dirname "$0")/lib.sh"
skip_without_helm
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cat > "$work/values.yaml" <<'YAML'
governedGateway:
  enabled: true
  policySets:
    default:
      actorPolicies:
        - servers: [github]
          autonomousCeiling: read
        - servers: [github]
          tiers: [destructive]
          tools: [github_pull_merge, github/*]
          requireHuman: true
          allowedGroups: [release-managers, spoke-admins, "Finance Team"]
          deniedGroups: [contractors]
          allowedRoles: [hub-admins, spoke-admins]
          message: "Human release manager approval required."
  tenants:
    alpha:
      policySet: default
      servers: [github]
      personas: [engineering]
      allowHubAdmins: true
      requiredGroups: [eng-team, "Finance Team"]
    confidential:
      policySet: default
      servers: [github]
      personas: [counsel]
      allowHubAdmins: false
      realm: client-confidential
      requiredGroups: [legal-staff]
mcp:
  servers:
    github:
      enabled: true
      image: registry.example.com/axle/mcp-github@sha256:0000000000000000000000000000000000000000000000000000000000000000
YAML

render -f "$work/values.yaml" > "$work/rendered"
awk '/policy.json: \|-/{getline; print; exit}' "$work/rendered" | python3 -c '
import json, sys
p = json.load(sys.stdin)
rules = p["policySets"]["default"]["actorPolicies"]
assert len(rules) == 2
assert rules[0] == {"servers": ["github"], "autonomousCeiling": "read"}
assert rules[1]["requireHuman"] is True
assert rules[1]["allowedGroups"] == ["release-managers", "spoke-admins", "Finance Team"]
assert rules[1]["deniedGroups"] == ["contractors"]
assert rules[1]["allowedRoles"] == ["hub-admins", "spoke-admins"]
assert p["tenants"]["alpha"]["allowHubAdmins"] is True
assert p["tenants"]["alpha"]["requiredGroups"] == ["eng-team", "Finance Team"]
assert p["tenants"]["confidential"]["allowHubAdmins"] is False
assert p["tenants"]["confidential"]["realm"] == "client-confidential"
assert p["tenants"]["confidential"]["requiredGroups"] == ["legal-staff"]
'

# Unknown or disabled MCP server in actorPolicies.servers must fail render via axle-hub.checkActorPolicies.
for server in unknown planka; do
  if render -f "$work/values.yaml" --set "governedGateway.policySets.default.actorPolicies[0].servers[0]=$server" > /dev/null 2> "$work/error"; then
    fail "actorPolicies for unknown/disabled server rendered: $server"
  fi
  assert_grep 'must name an enabled MCP server' "$work/error" 'actorPolicies server scope error'
done

# Schema rejections: unknown keys, bad tier/ceiling/role/group/realm/allowHubAdmins.
for bad in \
  'governedGateway.policySets.default.actorPolicies[0].unknownKey=true' \
  'governedGateway.policySets.default.actorPolicies[0].autonomousCeiling=bogus' \
  'governedGateway.policySets.default.actorPolicies[1].tiers[0]=bogus' \
  'governedGateway.policySets.default.actorPolicies[1].allowedRoles[0]=super-root' \
  'governedGateway.policySets.default.actorPolicies[1].allowedGroups[0]= leading-space' \
  'governedGateway.policySets.default.actorPolicies[1].deniedGroups[0]=bad,group' \
  'governedGateway.policySets.default.actorPolicies[1].requireHuman=yes' \
  'governedGateway.tenants.alpha.allowHubAdmins=yes' \
  'governedGateway.tenants.confidential.realm=BAD_REALM' \
  'governedGateway.tenants.alpha.requiredGroups[0]=bad;group'; do
  if render -f "$work/values.yaml" --set "$bad" > /dev/null 2>&1; then
    fail "invalid actorPolicies / tenant actor config rendered: $bad"
  fi
done

if render -f "$work/values.yaml" --set-json 'governedGateway.policySets.default.actorPolicies[0]={}' > /dev/null 2>&1; then
  fail 'empty actorPolicies rule rendered'
fi
if render -f "$work/values.yaml" --set-json 'governedGateway.tenants.alpha.requiredGroups=[]' > /dev/null 2>&1; then
  fail 'empty tenant requiredGroups rendered'
fi

# Rolling-upgrade toggle: GOVERNED_GATEWAY_PLANKA_H2_ENABLED defaults to "false", flips to "true" on opt-in, rejects non-booleans.
python3 - "$work/rendered" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
deps = [d for d in docs if d.get("kind") == "Deployment" and d.get("metadata", {}).get("name") == "governed-gateway"]
assert len(deps) == 1, f"expected 1 governed-gateway Deployment, got {len(deps)}"
env = {e["name"]: e.get("value") for e in deps[0]["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env.get("GOVERNED_GATEWAY_PLANKA_H2_ENABLED") == "false", f"expected default false, got {env.get('GOVERNED_GATEWAY_PLANKA_H2_ENABLED')!r}"
PY

render -f "$work/values.yaml" --set governedGateway.plankaH2Enabled=true > "$work/rendered-planka-h2"
python3 - "$work/rendered-planka-h2" <<'PY'
import sys, yaml
docs = [d for d in yaml.safe_load_all(open(sys.argv[1])) if d]
deps = [d for d in docs if d.get("kind") == "Deployment" and d.get("metadata", {}).get("name") == "governed-gateway"]
assert len(deps) == 1
env = {e["name"]: e.get("value") for e in deps[0]["spec"]["template"]["spec"]["containers"][0]["env"]}
assert env.get("GOVERNED_GATEWAY_PLANKA_H2_ENABLED") == "true", f"expected true, got {env.get('GOVERNED_GATEWAY_PLANKA_H2_ENABLED')!r}"
PY

if render -f "$work/values.yaml" --set governedGateway.plankaH2Enabled=yes > /dev/null 2>&1; then
  fail 'non-boolean governedGateway.plankaH2Enabled rendered'
fi

pass
