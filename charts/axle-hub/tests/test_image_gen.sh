#!/usr/bin/env bash
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
trap 'rm -f "$out"' EXIT
render --set mcp.servers.image-gen.enabled=true \
 --set mcp.servers.image-gen.image=registry.example.com/image-gen@sha256:0000000000000000000000000000000000000000000000000000000000000000 \
 --set 'mcp.servers.image-gen.handoffTenants[0]=example' > "$out"
assert_eq "$(count_kind SecretStore < "$out")" 0 'no unused tenant SecretStore requiring a GSA'
assert_grep 'name: mcp-image-gen' "$out" 'service/deployment'
assert_grep 'name: mcp-image-gen-egress' "$out" 'egress'
assert_grep 'kubernetes.io/metadata.name: spoke-example' "$out" 'tenant-constrained handoff'
assert_grep 'name: llm-proxy-ingress-image-gen' "$out" 'proxy ingress'
python3 - "$out" <<'PY'
import sys, yaml
deployment = next(d for d in yaml.safe_load_all(open(sys.argv[1]))
                  if d and d['kind'] == 'Deployment' and d['metadata']['name'] == 'mcp-image-gen')
creds = next(v for v in deployment['spec']['template']['spec']['volumes'] if v['name'] == 'tenant-creds')
assert creds == {'name': 'tenant-creds', 'emptyDir': {}}, creds
PY
cmp "$CHART_DIR/files/mcp/image-gen/tools.yaml" "$CHART_DIR/../../services/mcp/image-gen/tools.yaml"
pass
