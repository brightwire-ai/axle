#!/usr/bin/env bash
# PostSync verification suite for the site module (M5, M10; plan 3.8.5 checks that apply to the
# default hostnames). Exit 0 = commissioned.
#   dev:  public and noindex by default: nginx /healthz and / answer 200 (not a 302), robots meta
#         and X-Robots-Tag noindex, robots.txt Disallow; with SSO_ENABLED=true the oauth2-proxy
#         front door answers 302 to the tenant realm; /healthz passes the gate
#         frame header: CSP frame-ancestors 'self' $DEV_FRAME_ANCESTORS when set, else X-Frame-Options SAMEORIGIN;
#         /.manifest.json CORS for the first $DEV_PROBE_ORIGINS origin only (none for other origins or on /)
#   prod: X-Frame-Options DENY and no CORS, always; nginx /healthz and / 200; placeholder accepted before the first publish; after a release:
#         no X-Robots-Tag, robots.txt with Sitemap on the prod host, canonical on the prod host,
#         every sitemap URL on the prod host, /rss.xml valid, HSTS header, first redirect resolves
# VERIFY_FORCE_FAIL=true fails after running every check (drill).
set -uo pipefail
SSO_ENABLED="${SSO_ENABLED:-false}"
fails=0
ok()  { printf '[verify] PASS %s\n' "$*"; }
bad() { printf '[verify] FAIL %s\n' "$*"; fails=$((fails+1)); }
wait_healthz() { local url=$1 code=""; for _ in $(seq 1 36); do code=$(curl -sS -o /dev/null -w '%{http_code}' "$url/healthz" || true); [ "$code" = 200 ] && break; sleep 5; done; echo "$code"; }
title_of() { sed -n 's:.*<title>\(.*\)</title>.*:\1:p' "$1" | head -1 | head -c 80; }

if [ -n "${DEV_NGINX_URL:-}" ]; then
  # DEV_NGINX_URL is site-dev-nginx and always hits nginx, so / and /healthz are 200 with noindex
  # whether or not the gate is on. DEV_URL is the edge Service: nginx when SSO is off, oauth2-proxy
  # (302 to the realm, /healthz still 200) only when SSO_ENABLED=true.
  code=$(wait_healthz "$DEV_NGINX_URL")
  # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
  [ "$code" = 200 ] && ok "dev: GET /healthz -> 200" || bad "dev: GET /healthz -> $code"
  code=$(curl -sS -D /tmp/dev.h -o /tmp/dev.html -w '%{http_code}' "$DEV_NGINX_URL/" || true)
  if [ "$code" = 200 ] && grep -qi '<html' /tmp/dev.html; then ok "dev: GET / -> 200, title $(title_of /tmp/dev.html)"; else bad "dev: GET / -> $code (site not synced?)"; fi
  # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
  grep -qi 'name="robots" content="noindex' /tmp/dev.html && ok "dev: robots meta noindex" || bad "dev: robots meta is not noindex"
  # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
  grep -qi '^x-robots-tag: noindex' /tmp/dev.h && ok "dev: X-Robots-Tag noindex header" || bad "dev: X-Robots-Tag header missing"
  # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
  curl -sS "$DEV_NGINX_URL/robots.txt" | grep -q '^Disallow: /$' && ok "dev: robots.txt Disallow: /" || bad "dev: robots.txt does not disallow"
  code=$(curl -sS -o /dev/null -w '%{http_code}' "$DEV_NGINX_URL/no-such-page-$RANDOM/" || true)
  # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
  [ "$code" = 404 ] && ok "dev: unknown path -> 404" || bad "dev: unknown path -> $code"
  if [ -n "${DEV_FRAME_ANCESTORS:-}" ]; then
    want="frame-ancestors 'self' ${DEV_FRAME_ANCESTORS}"
    # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
    grep -qiF "content-security-policy: ${want}" /tmp/dev.h && ok "dev: CSP ${want}" || bad "dev: CSP frame-ancestors missing (want: ${want})"
    # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
    grep -qi '^x-frame-options:' /tmp/dev.h && bad "dev: X-Frame-Options still sent beside frame-ancestors" || ok "dev: no X-Frame-Options (frame-ancestors governs)"
  else
    # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
    grep -qi '^x-frame-options: SAMEORIGIN' /tmp/dev.h && ok "dev: X-Frame-Options SAMEORIGIN" || bad "dev: X-Frame-Options SAMEORIGIN missing"
  fi
  if [ -n "${DEV_PROBE_ORIGINS:-}" ]; then
    origin=${DEV_PROBE_ORIGINS%% *}
    curl -sS -D /tmp/devm.h -o /dev/null -H "Origin: $origin" "$DEV_NGINX_URL/.manifest.json" || true
    if grep -qiF "access-control-allow-origin: $origin" /tmp/devm.h && grep -qi '^access-control-allow-credentials: true' /tmp/devm.h; then ok "dev: manifest CORS for $origin"; else bad "dev: manifest CORS missing for $origin"; fi
    curl -sS -D /tmp/devm.h -o /dev/null -H "Origin: https://not-listed.invalid" "$DEV_NGINX_URL/.manifest.json" || true
    # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
    grep -qi '^access-control-allow-origin:' /tmp/devm.h && bad "dev: manifest CORS answered an unlisted origin" || ok "dev: no manifest CORS for unlisted origins"
    curl -sS -D /tmp/devm.h -o /dev/null -H "Origin: $origin" "$DEV_NGINX_URL/" || true
    # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
    grep -qi '^access-control-allow-origin:' /tmp/devm.h && bad "dev: CORS on / (manifest only)" || ok "dev: no CORS outside /.manifest.json"
  fi
  if [ "$SSO_ENABLED" = true ] && [ -n "${DEV_URL:-}" ]; then
    out=$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' "$DEV_URL/" || true)
    code=${out%% *}; loc=${out#* }
    if [ "$code" = 302 ] && [[ "$loc" == "${OIDC_ISSUER:-}"/protocol/openid-connect/auth* ]]; then ok "dev: gate GET / -> 302 to ${OIDC_ISSUER}/protocol/openid-connect/auth"; else bad "dev: gate GET / -> $code ${loc:0:200}"; fi
    code=$(curl -sS -o /dev/null -w '%{http_code}' "$DEV_URL/healthz" || true)
    # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
    [ "$code" = 200 ] && ok "dev: /healthz passes the gate (skip_auth_routes)" || bad "dev: /healthz through the gate -> $code"
  else ok "dev: sso disabled (public, noindex dev target)"; fi
fi

if [ -n "${PROD_URL:-}" ]; then
  code=$(wait_healthz "$PROD_URL")
  # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
  [ "$code" = 200 ] && ok "prod: GET /healthz -> 200" || bad "prod: GET /healthz -> $code"
  code=$(curl -sS -D /tmp/prod.h -o /tmp/prod.html -w '%{http_code}' "$PROD_URL/" || true)
  if [ "$code" = 200 ] && grep -qi '<html' /tmp/prod.html; then ok "prod: GET / -> 200, title $(title_of /tmp/prod.html)"; else bad "prod: GET / -> $code (site not synced?)"; fi
  # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
  grep -qi '^x-frame-options: DENY' /tmp/prod.h && ok "prod: X-Frame-Options DENY" || bad "prod: X-Frame-Options DENY missing"
  origin=${DEV_PROBE_ORIGINS:-https://not-listed.invalid}; origin=${origin%% *}
  curl -sS -D /tmp/prodm.h -o /dev/null -H "Origin: $origin" "$PROD_URL/.manifest.json" || true
  # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
  grep -qi '^access-control-allow-origin:' /tmp/prodm.h && bad "prod: CORS on /.manifest.json (never on prod)" || ok "prod: no CORS"
  curl -sS -o /tmp/prod.manifest "$PROD_URL/.manifest.json" || true
  placeholder=$(jq -r '.placeholder // false' /tmp/prod.manifest 2>/dev/null || echo unknown)
  release=$(jq -r '.release.tag // empty' /tmp/prod.manifest 2>/dev/null || true)
  if [ "$placeholder" = true ]; then
    ok "prod: placeholder tree (no site-publish yet); SEO checks skipped"
    # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
    grep -qi 'noindex' /tmp/prod.html && ok "prod: placeholder is noindex" || bad "prod: placeholder must be noindex"
  else
    ok "prod: release ${release:-unknown} (built $(jq -r '.builtAt // "?"' /tmp/prod.manifest 2>/dev/null))"
    host="https://${PROD_HOSTNAME:?PROD_HOSTNAME is required}"
    # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
    grep -qi '^x-robots-tag:' /tmp/prod.h && bad "prod: X-Robots-Tag header present on the public site" || ok "prod: no X-Robots-Tag header"
    # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
    grep -qi 'name="robots" content="index, follow"' /tmp/prod.html && ok "prod: robots meta index, follow" || bad "prod: robots meta is not index, follow"
    # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
    grep -q "<link rel=\"canonical\" href=\"$host/\">" /tmp/prod.html && ok "prod: canonical $host/" || bad "prod: canonical is not $host/ ($(grep -o '<link rel="canonical"[^>]*>' /tmp/prod.html | head -1))"
    curl -sS -o /tmp/robots.txt "$PROD_URL/robots.txt" || true
    # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
    grep -q "^Sitemap: $host/sitemap-index.xml$" /tmp/robots.txt && ok "prod: robots.txt Sitemap on $host" || bad "prod: robots.txt sitemap line wrong: $(grep -i sitemap /tmp/robots.txt | head -1)"
    # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
    grep -q '^Allow: /$' /tmp/robots.txt && ok "prod: robots.txt Allow: /" || bad "prod: robots.txt does not allow"
    code=$(curl -sS -o /tmp/sm.xml -w '%{http_code}' "$PROD_URL/sitemap-0.xml" || true)
    if [ "$code" = 200 ]; then
      off=$(grep -o '<loc>[^<]*</loc>' /tmp/sm.xml | grep -vc "<loc>$host/" || true)
      # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
      [ "$off" = 0 ] && ok "prod: sitemap URLs all on $host ($(grep -c '<loc>' /tmp/sm.xml) entries)" || bad "prod: $off sitemap URL(s) off-host"
    else bad "prod: sitemap-0.xml -> $code"; fi
    code=$(curl -sS -o /tmp/rss.xml -w '%{http_code}' "$PROD_URL/rss.xml" || true)
    if [ "$code" = 200 ] && head -c 200 /tmp/rss.xml | grep -q '<rss'; then ok "prod: /rss.xml valid"; else bad "prod: /rss.xml -> $code"; fi
    # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
    grep -qi '^strict-transport-security:' /tmp/prod.h && ok "prod: HSTS header" || bad "prod: HSTS header missing"
    first=$(curl -sS "$PROD_URL/_redirects.json" 2>/dev/null | jq -r '.[0].from // empty' 2>/dev/null || true)
    if [ -n "$first" ]; then
      to=$(curl -sS "$PROD_URL/_redirects.json" | jq -r '.[0].to')
      code=$(curl -sS -o /tmp/redir.html -w '%{http_code}' "$PROD_URL$first" || true)
      if [ "$code" = 200 ] && grep -q "url=$to" /tmp/redir.html; then ok "prod: redirect $first -> $to"; else bad "prod: redirect $first -> $code"; fi
    else ok "prod: no redirects declared"; fi
  fi
  code=$(curl -sS -o /dev/null -w '%{http_code}' "$PROD_URL/no-such-page-$RANDOM/" || true)
  # shellcheck disable=SC2015  # ok/bad return 0, so this is the report branch and not a failed-command fallthrough
  [ "$code" = 404 ] && ok "prod: unknown path -> 404" || bad "prod: unknown path -> $code"
fi

if [ "${VERIFY_FORCE_FAIL:-false}" = true ]; then bad "forced failure (verify.forceFail=true, drill)"; fi
[ "$fails" = 0 ] && { printf "[verify] commissioned: all checks green\n"; exit 0; }
printf '[verify] %s check(s) failed\n' "$fails"; exit 1
