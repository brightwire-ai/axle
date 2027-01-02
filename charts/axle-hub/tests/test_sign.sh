#!/usr/bin/env bash
source "$(dirname "$0")/lib.sh"
skip_without_helm
out=$(mktemp)
trap 'rm -f "$out"' EXIT
IMG=registry.example.com/axle/mcp-sign@sha256:0000000000000000000000000000000000000000000000000000000000000000
render --set governedGateway.enabled=true --set mcp.servers.sign.enabled=true --set mcp.servers.sign.image="$IMG" \
  --set 'mcp.servers.sign.tenants[0]=example' --set 'governedGateway.tenants.example.servers[0]=sign' > "$out"
assert_grep 'key: "tenant--example--DOCUMENSO_API_TOKEN"' "$out" 'existing module credential slot'
assert_not_grep 'key: "int--sign--' "$out" 'no duplicate credential slot'
assert_grep 'secretKey: example__DOCUMENSO_API_TOKEN' "$out" 'tenant credential file'
assert_grep 'name: mcp-sign' "$out" 'server deployment/service'
assert_grep '"sign_distribute":"identity"' "$out" 'distribution requires gateway approval'
assert_grep '"sign_add_recipient":"identity"' "$out" 'added recipients require gateway approval'
assert_grep '"sign_create_document":"write"' "$out" 'create stays write'
assert_grep '"sign_replace_pdf":"write"' "$out" 'replace stays write'
assert_grep '"sign_add_field":"write"' "$out" 'add field stays write'
assert_grep '"sign_list_documents":"read"' "$out" 'list is read only'
cmp "$CHART_DIR/files/mcp/sign/tools.yaml" "$CHART_DIR/../../services/mcp/sign/tools.yaml"
pass
