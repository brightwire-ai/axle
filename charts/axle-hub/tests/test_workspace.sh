#!/usr/bin/env bash
# Opt-in Workspace authority reaches runtime intact; future/unknown grants fail schema validation.
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
values=$(mktemp)
trap 'rm -f "$out" "$values"' EXIT
cat > "$values" <<'YAML'
governedGateway:
  enabled: true
  workspaceCapabilities: [connection.inspect]
  tenants:
    example:
      policySet: default
      servers: []
      workspace:
        version: 1
        enabled: true
        revision: r1
        connections:
          provider:
            provider: google
            providerTenantId: C012345
            state: setup
        actors:
          enrollment:
            kind: workload
            connections: [provider]
            capabilities: [connection.inspect]
            purposes: [diagnostics]
YAML
render -f "$values" > "$out"
policy=$(awk '/policy.json: \|-/{getline; print; exit}' "$out")
python3 - "$policy" <<'PY'
import json, sys
p = json.loads(sys.argv[1])
assert p['workspaceCapabilities'] == ['connection.inspect']
w = p['tenants']['example']['workspace']
assert w['version'] == 1 and w['enabled'] is True
assert w['connections']['provider']['state'] == 'setup'
assert w['actors']['enrollment']['purposes'] == ['diagnostics']
PY
if render -f "$values" --set 'governedGateway.workspaceCapabilities[0]=mail.send' > "$out" 2>&1; then
  fail 'unknown hub capability must fail schema validation'
fi
if render -f "$values" --set 'governedGateway.tenants.example.workspace.version=2' > "$out" 2>&1; then
  fail 'unknown Workspace version must fail schema validation'
fi
if render -f "$values" --set 'governedGateway.tenants.example.workspace.actors.enrollment.capabilities[0]=mail.send' > "$out" 2>&1; then
  fail 'unknown actor capability must fail schema validation'
fi
pass
