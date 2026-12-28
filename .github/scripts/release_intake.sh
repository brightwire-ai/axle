#!/usr/bin/env bash
# Post the release manifest to one or more Control API release intake endpoints (plan unit A7; ADR-008 (3) §34-37),
# authenticated by this job's GitHub Actions OIDC token. Called from build-images.yml, publish-charts.yml, and
# release.yml after the release manifest is pushed/tagged.
#
#   AXLE_RELEASES_INTAKE_URL=https://<hub>/api/releases/intake \
#     [AXLE_RELEASES_INTAKE_URLS="https://<hub1>/api/releases/intake,https://<hub2>/api/releases/intake"] \
#     [AXLE_RELEASES_AUDIENCE=axle-releases] [AXLE_RELEASE_DIGEST=sha256:...] \
#     .github/scripts/release_intake.sh <release.json>
#
# Needs `permissions: id-token: write` (ACTIONS_ID_TOKEN_REQUEST_URL/_TOKEN), curl and jq. When AXLE_RELEASE_DIGEST
# (or a sibling release.digest file) holds a sha256:<64 hex> digest, it is sent in X-Axle-Release-Digest so the hub
# records the immutable manifest digest alongside the release summary.
# 201 = rows recorded, 200 = already present. Every configured URL is attempted; any failure fails the step.
set -euo pipefail

manifest="${1:?release.json path}"
raw_urls="${AXLE_RELEASES_INTAKE_URLS:-}"
if [ -n "${AXLE_RELEASES_INTAKE_URL:-}" ]; then
  raw_urls="${AXLE_RELEASES_INTAKE_URL}${raw_urls:+,}${raw_urls}"
fi
[ -n "$raw_urls" ] || { echo "::error::AXLE_RELEASES_INTAKE_URL or AXLE_RELEASES_INTAKE_URLS is required"; exit 1; }

aud="${AXLE_RELEASES_AUDIENCE:-axle-releases}"
[[ "$aud" =~ ^[A-Za-z0-9._:/-]{1,200}$ ]] || { echo "::error::AXLE_RELEASES_AUDIENCE has characters a token audience cannot carry"; exit 1; }
[ -f "$manifest" ] || { echo "::error::no release manifest at $manifest"; exit 1; }
: "${ACTIONS_ID_TOKEN_REQUEST_URL:?the job needs permissions: id-token: write}" "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:?the job needs permissions: id-token: write}"

urls=()
while IFS= read -r u; do
  [ -n "$u" ] || continue
  [[ "$u" =~ ^https?://[^[:space:]]+$ ]] || { echo "::error::intake URL must be an http(s) URL (got $u)"; exit 1; }
  seen=0
  for existing in "${urls[@]+"${urls[@]}"}"; do
    if [ "$existing" = "$u" ]; then seen=1; break; fi
  done
  [ "$seen" = 0 ] && urls+=("$u")
done < <(printf '%s\n' "$raw_urls" | tr ', \t' '\n')
[ "${#urls[@]}" -gt 0 ] || { echo "::error::no intake URLs configured"; exit 1; }

digest="${AXLE_RELEASE_DIGEST:-}"
if [ -z "$digest" ] && [ -f "$(dirname "$manifest")/release.digest" ]; then
  digest=$(tr -d '[:space:]' < "$(dirname "$manifest")/release.digest")
fi
if [ -n "$digest" ] && ! [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "::error::AXLE_RELEASE_DIGEST must be sha256:<64 hex> (got $digest)"
  exit 1
fi

token=$(curl -fsS --retry 3 -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=$aud" | jq -r '.value // empty')
[ -n "$token" ] || { echo "::error::no OIDC token from the Actions token service"; exit 1; }
echo "::add-mask::$token"

digest_args=()
[ -n "$digest" ] && digest_args=(-H "X-Axle-Release-Digest: $digest")

out="${RUNNER_TEMP:-/tmp}/release-intake.json"
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
failures=0
for url in "${urls[@]}"; do
  status=$(curl -sS --retry 3 -o "$out" -w '%{http_code}' -X POST \
    -H "Authorization: Bearer $token" \
    -H 'content-type: application/json' \
    ${digest_args[@]+"${digest_args[@]}"} \
    --data-binary "@$manifest" "$url") || status=000
  case "$status" in
    200|201)
      jq -r --arg u "$url" '"RELEASE_INTAKE \(.version) \(.provenance) run \(.buildId): \(.recorded) recorded, \(.present) already present (\($u))"' "$out" | tee -a "$summary"
      ;;
    *)
      echo "::error::release intake at $url answered $status: $(jq -r '.error // empty' "$out" 2> /dev/null || head -c 300 "$out" 2> /dev/null || true)"
      failures=$((failures + 1))
      ;;
  esac
done
[ "$failures" -eq 0 ] || exit 1
