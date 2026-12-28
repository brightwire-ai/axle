#!/usr/bin/env bash
# Persona/server-scoped policy survives the chart; invalid scopes fail rendering.
source "$(dirname "$0")/lib.sh"
skip_without_helm
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cat > "$work/values.yaml" <<'YAML'
governedGateway:
  enabled: true
  policySets:
    default:
      guards:
        mode: enforce
        rules:
          - id: spoke-repos
            type: repo-in-spoke-allowlist
      personaOverrides:
        accounting:
          tiers:
            destructive:
              decision: allow
              audit: true
              servers: [akaunting]
        reviewer:
          servers: [akaunting]
          tools:
            allow: [akaunting_list_invoices, akaunting/*]
            deny: [akaunting_delete_invoice]
          repoAllowlist: [example-org/alpha-app]
  tenants:
    alpha:
      policySet: default
      servers: [akaunting]
      personas: [accounting, reviewer]
      repoAllowlist: [example-org/alpha-app, example-org/alpha-docs]
mcp:
  servers:
    akaunting:
      enabled: true
      image: registry.example.com/axle/mcp@sha256:0000000000000000000000000000000000000000000000000000000000000000
YAML
render -f "$work/values.yaml" > "$work/rendered"
awk '/policy.json: \|-/{getline; print; exit}' "$work/rendered" | python3 -c '
import json, sys
p = json.load(sys.stdin)
assert p["policySets"]["default"]["personaOverrides"]["accounting"]["tiers"]["destructive"] == {"decision": "allow", "audit": True, "servers": ["akaunting"]}
assert p["policySets"]["default"]["personaOverrides"]["reviewer"] == {
    "servers": ["akaunting"],
    "tools": {"allow": ["akaunting_list_invoices", "akaunting/*"], "deny": ["akaunting_delete_invoice"]},
    "repoAllowlist": ["example-org/alpha-app"],
}
assert p["policySets"]["default"]["guards"] == {"mode": "enforce", "rules": [{"id": "spoke-repos", "type": "repo-in-spoke-allowlist"}]}
assert p["tenants"]["alpha"]["repoAllowlist"] == ["example-org/alpha-app", "example-org/alpha-docs"]
assert p["policySets"]["default"]["tiers"]["destructive"]["decision"] == "require-approval"
assert "akaunting" in p["servers"]
'
key=governedGateway.policySets.default.personaOverrides.accounting.tiers.destructive
for server in unknown planka; do
  if render -f "$work/values.yaml" --set "$key.servers[0]=$server" > /dev/null 2> "$work/error"; then
    fail "override for unknown/disabled server rendered"
  fi
  assert_grep 'must name an enabled MCP server' "$work/error" 'override scope error'
  if render -f "$work/values.yaml" --set "governedGateway.policySets.default.personaOverrides.reviewer.servers[0]=$server" > /dev/null 2> "$work/error"; then
    fail "persona servers override for unknown/disabled server rendered"
  fi
  assert_grep 'must name an enabled MCP server' "$work/error" 'persona servers scope error'
done
for bad in "$key.decision=yes" "$key.audit=yes" "$key.unknown=true" \
  'governedGateway.policySets.default.personaOverrides.accounting.unknown=true' \
  'governedGateway.policySets.default.personaOverrides.accounting.tiers.unknown.decision=allow' \
  'governedGateway.policySets.default.personaOverrides.BadPersona.tiers.read.decision=allow' \
  'governedGateway.policySets.default.personaOverrides.reviewer.tools.allow[0]=BAD TOOL' \
  'governedGateway.policySets.default.personaOverrides.reviewer.tools.unknown[0]=foo' \
  'governedGateway.policySets.default.personaOverrides.reviewer.repoAllowlist[0]=not-a-repo' \
  'governedGateway.policySets.default.personaOverrides.reviewer.repoAllowlist[0]=../secret/repo' \
  'governedGateway.policySets.default.personaOverrides.reviewer.repoAllowlist[0]=example-org/..' \
  'governedGateway.policySets.default.personaOverrides.reviewer.repoAllowlist[0]=./repo' \
  'governedGateway.policySets.default.personaOverrides.reviewer.repoAllowlist[0]=https://github.com/example-org/repo' \
  'governedGateway.tenants.alpha.repoAllowlist[0]=not-a-repo' \
  'governedGateway.tenants.alpha.repoAllowlist[0]=../secret/repo'; do
  if render -f "$work/values.yaml" --set "$bad" >/dev/null 2>&1; then fail "invalid override rendered: $bad"; fi
done
if render -f "$work/values.yaml" --set-json "$key.servers=[]" >/dev/null 2>&1; then fail 'empty tier server scope rendered'; fi
if render -f "$work/values.yaml" --set-json 'governedGateway.policySets.default.personaOverrides.reviewer.servers=[]' >/dev/null 2>&1; then fail 'empty persona server scope rendered'; fi
if render -f "$work/values.yaml" --set-json 'governedGateway.policySets.default.personaOverrides.empty={}' >/dev/null 2>&1; then fail 'empty persona override rendered'; fi
# Verify `repository` effect kind is accepted by axle-hub.checkToolEffects.
cp -R "$CHART_DIR" "$work/chart"
python3 - "$work/chart/files/mcp/akaunting/tools.yaml" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read()
anchor = "    - name: akaunting_list_invoices\n      tier: read\n"
assert anchor in s
open(p, "w").write(s.replace(anchor, anchor + "      effects:\n        repository: [repo]\n", 1))
PY
CHART_DIR="$work/chart" render -f "$work/values.yaml" > "$work/repo-effect-rendered" \
  || fail 'repository effect kind failed to render'
awk '/policy.json: \|-/{getline; print; exit}' "$work/repo-effect-rendered" | python3 -c '
import json, sys
p = json.load(sys.stdin)
assert p["servers"]["akaunting"]["effects"]["akaunting_list_invoices"] == {"repository": ["repo"]}
'
pass
