#!/usr/bin/env bash
# PostSync verification suite for the tenant Mattermost module (M5, M10). Exit 0 = commissioned.
#   1. health: /api/v4/system/ping answers 200 with status OK (server up, database migrated)
#   2. sso:    the public client config has OpenID sign-up on, e-mail sign-in/sign-up off (the tenant
#              realm is the only door) and MFA enforcement as configured
# VERIFY_FORCE_FAIL=true fails after running every check (upgrade/rollback drill).
set -uo pipefail
: "${APP_URL:?}" "${OIDC_ISSUER:?}"
CHECK_OPENID="${CHECK_OPENID:-true}"
EXPECT_MFA_ENFORCED="${EXPECT_MFA_ENFORCED:-true}"
fails=0
ok()  { printf '[verify] PASS %s\n' "$*"; }
bad() { printf '[verify] FAIL %s\n' "$*"; fails=$((fails+1)); }

for _ in $(seq 1 36); do
  code=$(curl -sS -o /tmp/ping.json -w '%{http_code}' "$APP_URL/api/v4/system/ping" || true)
  [ "$code" = 200 ] && break
  sleep 5
done
if [ "$code" = 200 ] && jq -e '.status == "OK"' /tmp/ping.json >/dev/null 2>&1; then
  ok "health: GET /api/v4/system/ping -> 200 $(jq -c '{status, ActiveSearchBackend}' /tmp/ping.json 2>/dev/null)"
else
  bad "health: GET /api/v4/system/ping -> $code $(head -c 200 /tmp/ping.json 2>/dev/null)"
fi

if [ "$CHECK_OPENID" = true ]; then
  cfg=$(curl -fsS "$APP_URL/api/v4/config/client?format=old" 2>/dev/null || true)
  if [ -n "$cfg" ]; then
    ver=$(printf '%s' "$cfg" | jq -r '.Version // "?"')
    if printf '%s' "$cfg" | jq -e '.EnableSignUpWithOpenId == "true"' >/dev/null 2>&1; then
      ok "sso: OpenID sign-in is on (mattermost $ver, button \"$(printf '%s' "$cfg" | jq -r '.OpenIdButtonText')\")"
    else
      bad "sso: EnableSignUpWithOpenId is $(printf '%s' "$cfg" | jq -r '.EnableSignUpWithOpenId') for $OIDC_ISSUER"
    fi
    if printf '%s' "$cfg" | jq -e '.EnableSignUpWithEmail == "false" and .EnableSignInWithEmail == "false" and .EnableSignInWithUsername == "false"' >/dev/null 2>&1; then
      ok "sso: e-mail/username sign-in and sign-up are off"
    else
      bad "sso: local sign-in not fully off: $(printf '%s' "$cfg" | jq -c '{EnableSignUpWithEmail, EnableSignInWithEmail, EnableSignInWithUsername}')"
    fi
    got=$(printf '%s' "$cfg" | jq -r '.EnforceMultifactorAuthentication // "?"')
    if [ "$got" = "$EXPECT_MFA_ENFORCED" ]; then ok "mfa: EnforceMultifactorAuthentication=$got"; else bad "mfa: EnforceMultifactorAuthentication=$got, expected $EXPECT_MFA_ENFORCED (Entry tier from v11)"; fi
  else
    bad "sso: GET /api/v4/config/client failed"
  fi
else
  ok "sso: check skipped (CHECK_OPENID=$CHECK_OPENID)"
fi
rm -f /tmp/ping.json

if [ "${VERIFY_FORCE_FAIL:-false}" = true ]; then bad "forced failure (verify.forceFail=true, drill)"; fi
[ "$fails" = 0 ] && { printf "[verify] commissioned: all checks green\n"; exit 0; }
printf '[verify] %s check(s) failed\n' "$fails"; exit 1
