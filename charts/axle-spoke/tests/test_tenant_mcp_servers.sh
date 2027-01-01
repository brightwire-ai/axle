#!/usr/bin/env bash
# Tenant MCP registration is default-empty. A valid fixture renders a loopback
# client. A manifest missing risk, egress, or a signature fails the render.
# Registration must not add NetworkPolicy objects, ExternalSecrets, or a remote URL.
source "$(dirname "$0")/lib.sh"
skip_without_helm

DIGEST="sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
IMAGE="registry.example.com/mcp/ledger@${DIGEST}"

out=$(mktemp)
vals=$(mktemp)
trap 'rm -f "$out" "$vals"' EXIT

render > "$out"
extract_base_config "$out" "$out.json"
assert_not_grep '"ledger"' "$out.json" "default values register no tenant MCP server"
np_default=$(count_kind NetworkPolicy < "$out")
es_default=$(count_kind ExternalSecret < "$out")

cat > "$vals" <<EOF
tenantMcpServers:
  - name: ledger
    image: ${IMAGE}
    signatureRef: cosign:${IMAGE}
    identityMode: service
    egress:
      - description: In-cluster ledger
        hosts: []
    tools:
      - name: ledger_status
        tier: read
      - name: ledger_list
        tier: read
EOF

render -f "$vals" > "$out"
extract_base_config "$out" "$out.json"
assert_grep '"ledger"' "$out.json" "registered tenant server is an mcp client"
assert_grep '127.0.0.1:8090/mcp/ledger' "$out.json" "tenant server uses the loopback JWT proxy"
assert_not_grep 'https://mcp.example.com' "$out.json" "spoke config does not dial a remote tenant MCP URL"
assert_eq "$(count_kind NetworkPolicy < "$out")" "$np_default" "registration does not add NetworkPolicy"
assert_eq "$(count_kind ExternalSecret < "$out")" "$es_default" "registration does not add credentials"

# Missing risk tier
cat > "$vals" <<EOF
tenantMcpServers:
  - name: ledger
    image: ${IMAGE}
    signatureRef: cosign:${IMAGE}
    identityMode: service
    egress:
      - description: Ledger API
        hosts: []
    tools:
      - name: ledger_status
      - name: ledger_list
        tier: read
EOF
if render -f "$vals" > "$out" 2>"$out.err"; then
  fail "manifest without a per-tool risk tier must fail render"
fi
grep -qiE 'tier|risk' "$out.err" || fail "missing risk tier error names the rule"

# Missing egress
cat > "$vals" <<EOF
tenantMcpServers:
  - name: ledger
    image: ${IMAGE}
    signatureRef: cosign:${IMAGE}
    identityMode: service
    tools:
      - name: ledger_status
        tier: read
EOF
if render -f "$vals" > "$out" 2>"$out.err"; then
  fail "manifest without declared egress must fail render"
fi
grep -qi egress "$out.err" || fail "missing egress error names the rule"

# Missing signature
cat > "$vals" <<EOF
tenantMcpServers:
  - name: ledger
    image: ${IMAGE}
    identityMode: service
    egress:
      - description: Ledger API
        hosts: []
    tools:
      - name: ledger_status
        tier: read
EOF
if render -f "$vals" > "$out" 2>"$out.err"; then
  fail "manifest without a signature reference must fail render"
fi
grep -qiE 'sign' "$out.err" || fail "missing signature error names the rule"

# Remote URL that fails existing remote MCP rules
cat > "$vals" <<EOF
tenantMcpServers:
  - name: ledger
    image: ${IMAGE}
    signatureRef: cosign:${IMAGE}
    identityMode: service
    url: http://mcp.example.com/mcp
    egress:
      - description: Ledger API
        hosts: []
    tools:
      - name: ledger_status
        tier: read
EOF
if render -f "$vals" > "$out" 2>"$out.err"; then
  fail "http remote tenant MCP URL must fail render"
fi
grep -qiE 'https|url' "$out.err" || fail "unsafe URL error names the rule"

# Delegated token must not be stored on the values
cat > "$vals" <<EOF
tenantMcpServers:
  - name: ledger
    image: ${IMAGE}
    signatureRef: cosign:${IMAGE}
    identityMode: delegated-user
    userToken: fixture-not-a-secret
    egress:
      - description: Ledger API
        hosts: []
    tools:
      - name: ledger_status
        tier: read
EOF
if render -f "$vals" > "$out" 2>"$out.err"; then
  fail "delegated-user registration must not accept a stored user token"
fi

# Built-in name collision
cat > "$vals" <<EOF
tenantMcpServers:
  - name: planka
    image: ${IMAGE}
    signatureRef: cosign:${IMAGE}
    identityMode: service
    egress:
      - description: In-cluster ledger
        hosts: []
    tools:
      - name: planka_status
        tier: read
EOF
if render -f "$vals" > "$out" 2>"$out.err"; then
  fail "tenant server name planka must fail render"
fi
grep -qiE 'collides|built-in' "$out.err" || fail "built-in name collision error names the rule"

# Signature must name the image digest
cat > "$vals" <<EOF
tenantMcpServers:
  - name: ledger
    image: ${IMAGE}
    signatureRef: cosign:registry.example.com/mcp/ledger@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
    identityMode: service
    egress:
      - description: In-cluster ledger
        hosts: []
    tools:
      - name: ledger_status
        tier: read
EOF
if render -f "$vals" > "$out" 2>"$out.err"; then
  fail "signature reference that does not name the image digest must fail render"
fi
grep -qiE 'signature|digest' "$out.err" || fail "unbound signature error names the rule"

# Declared egress host must already be on the spoke allowlist
cat > "$vals" <<EOF
tenantMcpServers:
  - name: ledger
    image: ${IMAGE}
    signatureRef: cosign:${IMAGE}
    identityMode: service
    egress:
      - description: Ledger API
        hosts: [api.example.com]
    tools:
      - name: ledger_status
        tier: read
EOF
if render -f "$vals" > "$out" 2>"$out.err"; then
  fail "egress host that is not on the spoke allowlist must fail render"
fi
grep -qiE 'allowlist|egress' "$out.err" || fail "egress allowlist error names the rule"

# IPv6 loopback and mapped private addresses
for url in 'https://[::1]/mcp' 'https://[::ffff:127.0.0.1]/mcp' 'https://[::ffff:7f00:1]/mcp' 'https://[fe80::1]/mcp'; do
  cat > "$vals" <<EOF
tenantMcpServers:
  - name: ledger
    image: ${IMAGE}
    signatureRef: cosign:${IMAGE}
    identityMode: service
    url: ${url}
    egress:
      - description: In-cluster ledger
        hosts: []
    tools:
      - name: ledger_status
        tier: read
EOF
  if render -f "$vals" > "$out" 2>"$out.err"; then
    fail "private or loopback tenant MCP URL ${url} must fail render"
  fi
done

pass
