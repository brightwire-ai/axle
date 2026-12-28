#!/usr/bin/env bash
# PostSync verification suite for the Open WebUI module (M5, M10). Exit 0 = commissioned.
#   1. health: the Service answers 200 on /health and /health/db (schema migrated, database reachable)
#   2. sso:    /api/config advertises exactly one OAuth provider (oidc, the tenant realm client) and
#              no local signup or login form
#   3. models: LiteLLM's OpenAI-compatible /v1/models answers 200 for the tenant's chat key with at
#              least one model (backend path and key allowlist)
#   4. agents: with CHECK_AGENTS=true (agents.enabled), the spoke gateway's /v1/models answers 200
#              for the gateway token with at least one openclaw/<agentId> model (second connection)
# VERIFY_FORCE_FAIL=true fails after running every check (upgrade/rollback drill).
set -uo pipefail
: "${APP_URL:?}" "${OIDC_ISSUER:?}"
CHECK_MODELS="${CHECK_MODELS:-true}"
CHECK_AGENTS="${CHECK_AGENTS:-false}"
fails=0
ok()  { printf '[verify] PASS %s\n' "$*"; }
bad() { printf '[verify] FAIL %s\n' "$*"; fails=$((fails+1)); }

for _ in $(seq 1 36); do
  code=$(curl -sS -o /dev/null -w '%{http_code}' "$APP_URL/health" || true)
  [ "$code" = 200 ] && break
  sleep 5
done
# shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
[ "$code" = 200 ] && ok "health: GET /health -> 200" || bad "health: GET /health -> $code"
code=$(curl -sS -o /dev/null -w '%{http_code}' "$APP_URL/health/db" || true)
# shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
[ "$code" = 200 ] && ok "health: GET /health/db -> 200 (database reachable)" || bad "health: GET /health/db -> $code"

cfg=$(curl -fsS "$APP_URL/api/config" 2>/dev/null || true)
if [ -n "$cfg" ]; then
  ver=$(printf '%s' "$cfg" | jq -r '.version // "?"')
  providers=$(printf '%s' "$cfg" | jq -c '.oauth.providers // {}')
  if printf '%s' "$cfg" | jq -e '(.oauth.providers // {}) | has("oidc") and (keys | length == 1)' >/dev/null 2>&1; then
    ok "sso: /api/config (open-webui $ver) advertises the oidc provider only: $providers"
  else
    bad "sso: /api/config providers unexpected: $providers"
  fi
  if printf '%s' "$cfg" | jq -e '.features.enable_signup == false and .features.enable_login_form == false' >/dev/null 2>&1; then
    ok "sso: local signup and login form are off"
  else
    bad "sso: local signup/login form not both off: $(printf '%s' "$cfg" | jq -c '.features | {enable_signup, enable_login_form}')"
  fi
else
  bad "health: GET /api/config failed"
fi

if [ "$CHECK_MODELS" = true ]; then
  : "${LLM_PROXY_URL:?}" "${LLM_KEY:?}"
  resp=$(curl -sS -o /tmp/models.json -w '%{http_code}' -H "Authorization: Bearer $LLM_KEY" "$LLM_PROXY_URL/v1/models" || true)
  n=$(jq -r '.data | length' /tmp/models.json 2>/dev/null || echo 0)
  if [ "$resp" = 200 ] && [ "${n:-0}" -gt 0 ]; then
    ok "models: LiteLLM /v1/models -> 200 with $n model(s) for the tenant chat key: $(jq -c '[.data[].id]' /tmp/models.json)"
  else
    bad "models: LiteLLM /v1/models -> HTTP $resp, $(head -c 200 /tmp/models.json 2>/dev/null)"
  fi
  rm -f /tmp/models.json
else
  ok "models: check skipped (CHECK_MODELS=$CHECK_MODELS)"
fi

if [ "$CHECK_AGENTS" = true ]; then
  : "${AGENTS_URL:?}" "${AGENTS_TOKEN:?}"
  resp=$(curl -sS -o /tmp/agents.json -w '%{http_code}' -H "Authorization: Bearer $AGENTS_TOKEN" "$AGENTS_URL/v1/models" || true)
  n=$(jq -r '[.data[].id | select(startswith("openclaw/"))] | length' /tmp/agents.json 2>/dev/null || echo 0)
  if [ "$resp" = 200 ] && [ "${n:-0}" -gt 0 ]; then
    ok "agents: gateway /v1/models -> 200 with $n agent model(s) for the gateway token: $(jq -c '[.data[].id]' /tmp/agents.json)"
  else
    bad "agents: gateway /v1/models -> HTTP $resp, $(head -c 200 /tmp/agents.json 2>/dev/null) (is axle-spoke gateway.openaiCompat.enabled on for this spoke?)"
  fi
  rm -f /tmp/agents.json
else
  ok "agents: check skipped (CHECK_AGENTS=$CHECK_AGENTS)"
fi

if [ "${VERIFY_FORCE_FAIL:-false}" = true ]; then bad "forced failure (verify.forceFail=true, drill)"; fi
[ "$fails" = 0 ] && { printf "[verify] commissioned: all checks green\n"; exit 0; }
printf '[verify] %s check(s) failed\n' "$fails"; exit 1
