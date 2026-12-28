#!/usr/bin/env bash
# PostSync verification suite for the docs module (M5, M10). Exit 0 = commissioned.
#   1. served: nginx answers 200 on /healthz and serves the built site (200 on /, HTML)
#   2. sso:    the oauth2-proxy front door answers 302 to the tenant realm authorization endpoint
#   3. public: when enabled, docs-public serves 200 on / without a redirect
# VERIFY_FORCE_FAIL=true fails after running every check (drill).
set -uo pipefail
: "${DOCS_URL:?}" "${NGINX_URL:?}" "${OIDC_ISSUER:?}"
SSO_ENABLED="${SSO_ENABLED:-true}"
fails=0
ok()  { printf '[verify] PASS %s\n' "$*"; }
bad() { printf '[verify] FAIL %s\n' "$*"; fails=$((fails+1)); }

for _ in $(seq 1 36); do
  code=$(curl -sS -o /dev/null -w '%{http_code}' "$NGINX_URL/healthz" || true)
  [ "$code" = 200 ] && break
  sleep 5
done
# shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
[ "$code" = 200 ] && ok "served: GET $NGINX_URL/healthz -> 200" || bad "served: GET /healthz -> $code"
code=$(curl -sS -o /tmp/index.html -w '%{http_code}' "$NGINX_URL/" || true)
if [ "$code" = 200 ] && grep -qi '<html' /tmp/index.html; then
  ok "served: GET / -> 200, $(wc -c < /tmp/index.html) bytes, title $(sed -n 's:.*<title>\(.*\)</title>.*:\1:p' /tmp/index.html | head -1 | head -c 80)"
else
  bad "served: GET / -> $code (site not synced?)"
fi

if [ "$SSO_ENABLED" = true ]; then
  out=$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' "$DOCS_URL/" || true)
  code=${out%% *}; loc=${out#* }
  if [ "$code" = 302 ] && [[ "$loc" == "$OIDC_ISSUER"/protocol/openid-connect/auth* ]]; then
    ok "sso: GET / -> 302 to $OIDC_ISSUER/protocol/openid-connect/auth"
  else
    bad "sso: GET / -> $code ${loc:0:200}"
  fi
  code=$(curl -sS -o /dev/null -w '%{http_code}' "$DOCS_URL/healthz" || true)
  # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
  [ "$code" = 200 ] && ok "sso: /healthz passes the gate (skip_auth_routes)" || bad "sso: /healthz through the gate -> $code"
else
  ok "sso: disabled by values"
fi

if [ -n "${PUBLIC_URL:-}" ]; then
  code=$(curl -sS -o /tmp/public.html -w '%{http_code}' "$PUBLIC_URL/" || true)
  if [ "$code" = 200 ] && grep -qi '<html' /tmp/public.html; then ok "public: GET $PUBLIC_URL/ -> 200"; else bad "public: GET / -> $code"; fi
fi

if [ "${VERIFY_FORCE_FAIL:-false}" = true ]; then bad "forced failure (verify.forceFail=true, drill)"; fi
[ "$fails" = 0 ] && { printf "[verify] commissioned: all checks green\n"; exit 0; }
printf '[verify] %s check(s) failed\n' "$fails"; exit 1
