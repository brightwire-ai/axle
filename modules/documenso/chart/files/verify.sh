#!/usr/bin/env bash
# PostSync verification suite for the Documenso module (M5, M10). Exit 0 = commissioned.
#   1. health:  /api/health -> 200 with checks.database and checks.certificate "ok" (schema migrated,
#               database reachable, signing certificate loaded); /api/certificate-status isAvailable
#   2. sso:     POST /api/auth/oauth/authorize/oidc returns a redirect to <issuer>/protocol/openid-connect/auth
#               with client_id=<client> and redirect_uri=<public URL><callback> (the server fetched the
#               realm's discovery document through its own egress, so this proves the SSO path)
#   3. storage: S3 ListObjectsV2 (max-keys 1) on the uploads bucket with the module HMAC key -> 200
#               (key valid, bucket exists, the storage account holds object access)
# VERIFY_FORCE_FAIL=true fails after running every check (upgrade/rollback drill).
# Nothing secret is printed: the HMAC key reaches curl through a config on stdin.
set -uo pipefail
: "${APP_URL:?}"
CHECK_SSO="${CHECK_SSO:-true}"
CHECK_STORAGE="${CHECK_STORAGE:-true}"
TMP="${TMPDIR:-/tmp}"
fails=0
ok()  { printf '[verify] PASS %s\n' "$*"; }
bad() { printf '[verify] FAIL %s\n' "$*"; fails=$((fails+1)); }

code=000
for _ in $(seq 1 36); do
  code=$(curl -sS -o "$TMP/health.json" -w '%{http_code}' "$APP_URL/api/health" 2>/dev/null || true)
  [ "$code" = 200 ] && break
  sleep 5
done
if [ "$code" = 200 ] && jq -e '.status == "ok" and .checks.database.status == "ok" and .checks.certificate.status == "ok"' "$TMP/health.json" >/dev/null 2>&1; then
  ok "health: /api/health -> 200, database ok, certificate ok"
else
  bad "health: /api/health -> $code $(head -c 300 "$TMP/health.json" 2>/dev/null)"
fi
if curl -fsS "$APP_URL/api/certificate-status" 2>/dev/null | jq -e '.isAvailable == true' >/dev/null 2>&1; then
  ok "signing: /api/certificate-status isAvailable"
else
  bad "signing: /api/certificate-status does not report isAvailable (tenant signing certificate or passphrase)"
fi

if [ "$CHECK_SSO" = true ]; then
  : "${OIDC_ISSUER:?}" "${OIDC_CLIENT_ID:?}" "${PUBLIC_URL:?}" "${OIDC_REDIRECT_PATH:?}"
  code=$(curl -sS -o "$TMP/authz.json" -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{}' \
    "$APP_URL/api/auth/oauth/authorize/oidc" 2>/dev/null || true)
  url=$(jq -r '.redirectUrl // empty' "$TMP/authz.json" 2>/dev/null)
  want_redirect=$(jq -rn --arg u "${PUBLIC_URL%/}${OIDC_REDIRECT_PATH}" '$u|@uri')
  if [ "$code" = 200 ] && [ "${url%%\?*}" = "${OIDC_ISSUER%/}/protocol/openid-connect/auth" ] \
     && printf '%s' "$url" | grep -q "[?&]client_id=${OIDC_CLIENT_ID}\(&\|$\)" \
     && printf '%s' "$url" | grep -q "[?&]redirect_uri=${want_redirect}\(&\|$\)"; then
    ok "sso: authorize -> ${url%%\?*} client_id=$OIDC_CLIENT_ID redirect_uri=${PUBLIC_URL%/}${OIDC_REDIRECT_PATH}"
  else
    bad "sso: authorize -> HTTP $code, $(jq -c 'if .redirectUrl then {redirect: (.redirectUrl|split("?")[0])} else . end' "$TMP/authz.json" 2>/dev/null | head -c 300)"
  fi
  rm -f "$TMP/authz.json"
else
  ok "sso: check skipped (CHECK_SSO=$CHECK_SSO)"
fi

if [ "$CHECK_STORAGE" = true ]; then
  : "${S3_ENDPOINT:?}" "${S3_BUCKET:?}" "${S3_REGION:?}" "${S3_ACCESS_KEY_ID:?}" "${S3_SECRET_ACCESS_KEY:?}"
  code=$(printf 'user = "%s:%s"\n' "$S3_ACCESS_KEY_ID" "$S3_SECRET_ACCESS_KEY" | curl -sS -K - \
    --aws-sigv4 "aws:amz:${S3_REGION}:s3" -o "$TMP/list.xml" -w '%{http_code}' \
    "${S3_ENDPOINT%/}/${S3_BUCKET}?list-type=2&max-keys=1" 2>/dev/null || true)
  if [ "$code" = 200 ]; then
    ok "storage: S3 ListObjectsV2 on $S3_BUCKET -> 200 with the module HMAC key"
  else
    bad "storage: S3 ListObjectsV2 on $S3_BUCKET -> HTTP $code $(grep -o '<Code>[^<]*</Code>' "$TMP/list.xml" 2>/dev/null | head -1)"
  fi
  rm -f "$TMP/list.xml"
else
  ok "storage: check skipped (CHECK_STORAGE=$CHECK_STORAGE)"
fi

rm -f "$TMP/health.json"
if [ "${VERIFY_FORCE_FAIL:-false}" = true ]; then bad "forced failure (verify.forceFail=true, drill)"; fi
[ "$fails" = 0 ] && { printf '[verify] commissioned: all checks green\n'; exit 0; }
printf '[verify] %s check(s) failed\n' "$fails"; exit 1
