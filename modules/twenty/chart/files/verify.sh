#!/usr/bin/env bash
# PostSync verification suite for the Twenty module (M5, M10). Exit 0 = commissioned.
#   1. health: twenty-api /healthz answers 200
#   2. sso:    the oauth2-proxy front door answers 302 to the tenant realm authorization endpoint
#   3. tools:  governed gateway tools/list for server crm (CHECK_TOOLS=false until mcp-crm is ported)
# VERIFY_FORCE_FAIL=true fails after running every check (drill).
set -uo pipefail
: "${API_URL:?}" "${WEB_URL:?}" "${OIDC_ISSUER:?}"
CHECK_TOOLS="${CHECK_TOOLS:-false}"
fails=0
ok()  { printf '[verify] PASS %s\n' "$*"; }
bad() { printf '[verify] FAIL %s\n' "$*"; fails=$((fails+1)); }

for _ in $(seq 1 36); do
  code=$(curl -sS -o /dev/null -w '%{http_code}' "$API_URL/healthz" || true)
  [ "$code" = 200 ] && break
  sleep 5
done
# shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
[ "$code" = 200 ] && ok "health: GET $API_URL/healthz -> 200" || bad "health: GET /healthz -> $code"

out=$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' "$WEB_URL/" || true)
code=${out%% *}; loc=${out#* }
if [ "$code" = 302 ] && [[ "$loc" == "$OIDC_ISSUER"/protocol/openid-connect/auth* ]]; then
  ok "sso: GET / -> 302 to $OIDC_ISSUER/protocol/openid-connect/auth"
else
  bad "sso: GET / -> $code ${loc:0:200}"
fi

if [ "$CHECK_TOOLS" = true ]; then
  : "${GATEWAY_URL:?}" "${MCP_TOKEN:?}" "${MCP_SERVER:?}"
  resp=$(curl -sS -X POST "$GATEWAY_URL/mcp/$MCP_SERVER" -H "Authorization: Bearer $MCP_TOKEN" \
    -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' 2>/dev/null || true)
  n=$(printf '%s' "$resp" | grep -o '"name":"crm_[a-z_]*"' | sort -u | wc -l)
  if [ "$n" -gt 0 ]; then ok "tools: governed gateway lists $n crm tools"; else bad "tools: no crm tools: $(printf '%s' "$resp" | head -c 300)"; fi
else
  ok "tools: check skipped (mcp-crm not yet ported; CHECK_TOOLS=$CHECK_TOOLS)"
fi

if [ "${VERIFY_FORCE_FAIL:-false}" = true ]; then bad "forced failure (verify.forceFail=true, drill)"; fi
[ "$fails" = 0 ] && { printf "[verify] commissioned: all checks green\n"; exit 0; }
printf '[verify] %s check(s) failed\n' "$fails"; exit 1
