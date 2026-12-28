#!/usr/bin/env bash
# PostSync verification suite for the Planka module (M5, M10). Exit 0 = commissioned.
#   1. health: the Planka Service answers 200 on / and /api/bootstrap
#   2. sso:    /api/bootstrap advertises the tenant realm authorization URL (native OIDC wired)
#   3. tools:  the governed gateway lists the planka tools for this tenant's token
# VERIFY_FORCE_FAIL=true fails after running every check (upgrade/rollback drill).
set -uo pipefail
: "${PLANKA_URL:?}" "${OIDC_ISSUER:?}"
CHECK_TOOLS="${CHECK_TOOLS:-true}"
fails=0
ok()   { printf '[verify] PASS %s\n' "$*"; }
bad()  { printf '[verify] FAIL %s\n' "$*"; fails=$((fails+1)); }

for _ in $(seq 1 30); do
  code=$(curl -sS -o /dev/null -w '%{http_code}' "$PLANKA_URL/" || true)
  [ "$code" = 200 ] && break
  sleep 5
done
# shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
[ "$code" = 200 ] && ok "health: GET / -> 200" || bad "health: GET / -> $code"

# /api/bootstrap is Planka's public client bootstrap (version, OIDC authorization URL);
# /api/config is admin-only in 2.1.x.
cfg=$(curl -fsS "$PLANKA_URL/api/bootstrap" 2>/dev/null || true)
if [ -n "$cfg" ]; then
  ok "health: GET /api/bootstrap -> 200 (planka $(printf '%s' "$cfg" | jq -r '.item.version // "?"'))"
  if printf '%s' "$cfg" | jq -e --arg iss "$OIDC_ISSUER" '.item.oidc.authorizationUrl // "" | startswith($iss + "/protocol/openid-connect/auth")' >/dev/null 2>&1; then
    ok "sso: oidc.authorizationUrl points at $OIDC_ISSUER (enforced=$(printf '%s' "$cfg" | jq -r '.item.oidc.isEnforced'))"
  else
    bad "sso: /api/bootstrap has no oidc.authorizationUrl for $OIDC_ISSUER: $(printf '%s' "$cfg" | jq -c '.item.oidc // empty' 2>/dev/null | head -c 300)"
  fi
else
  bad "health: GET /api/bootstrap failed"
fi

if [ "$CHECK_TOOLS" = true ]; then
  : "${GATEWAY_URL:?}" "${MCP_TOKEN:?}" "${MCP_SERVER:?}"
  resp=$(curl -sS -X POST "$GATEWAY_URL/mcp/$MCP_SERVER" \
    -H "Authorization: Bearer $MCP_TOKEN" -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' 2>/dev/null || true)
  n=$(printf '%s' "$resp" | grep -o '"name":"planka_[a-z_]*"' | sort -u | wc -l)
  if [ "$n" -gt 0 ]; then ok "tools: governed gateway lists $n planka tools for this tenant"; else bad "tools: governed gateway tools/list returned no planka tools: $(printf '%s' "$resp" | head -c 300)"; fi
else
  ok "tools: check skipped (CHECK_TOOLS=$CHECK_TOOLS)"
fi

if [ "${VERIFY_FORCE_FAIL:-false}" = true ]; then bad "forced failure (verify.forceFail=true, drill)"; fi
[ "$fails" = 0 ] && { printf "[verify] commissioned: all checks green\n"; exit 0; }
printf '[verify] %s check(s) failed\n' "$fails"; exit 1
