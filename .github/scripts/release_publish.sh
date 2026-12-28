#!/usr/bin/env bash
# shellcheck disable=SC2086 # the *_FLAGS strings are split on purpose
# Push the release manifest (plan unit A6).
#
#   DIST=<dist registry> KEY=<cosign key ref> VERSION=<0.0.0-dev.<ts>|vX.Y.Z> \
#     [RELEASE_SCOPE=private|public|both|deployment] [DEPLOYMENT=<slug>] [TENANTS=<slugs>] \
#     [GH_TOKEN=<token>] .github/scripts/release_publish.sh <fragments dir>
#
# RELEASE_SCOPE (default private):
#   private     <dist>/releases:<VERSION>, tagged main. Cumulative, including tenant packs
#               and images that are not public. This package stays private.
#   public      <dist>/public-releases:<VERSION>, tagged main. Refuses the run before any
#               push when a fragment or the resulting manifest names packs/tenants/*, an
#               excluded path, an image with no public decision, or any path that is not
#               in tools/release/public-allowlist.txt.
#   both        private, then the public manifest as the allowlisted projection of that
#               private manifest. A refused path is omitted from public-releases. The
#               workflow log records counts by category only (tenant packs, excluded,
#               no public decision, not on the public allowlist). The names stay in the
#               private manifest and in $RUNNER_TEMP/private-omitted.txt, which is not
#               a release asset. fleetTemplate is copied onto the public manifest when
#               its repository is <dist>/charts/axle-fleet-template.
#   deployment  <dist>/deployments/<DEPLOYMENT>/releases:<VERSION>, tagged main. Private
#               per-deployment manifest: allowlisted platform artifacts plus tenant packs
#               whose slug is in TENANTS. Any other path refuses the run before the push.
#
# Called by the release jobs of build-images.yml and publish-charts.yml (RELEASE_SCOPE=both),
# which share the concurrency group axle-release-manifest so two merges never race. Needs
# crane, oras, cosign and python3 (+ jsonschema). Writes the manifest to
# $RUNNER_TEMP/release.json for the A7 hook (the private manifest when scope is both; the
# public one also lands at $RUNNER_TEMP/public-release.json). ORAS_FLAGS, COSIGN_SIGN_FLAGS,
# COSIGN_VERIFY_FLAGS and VERIFY_KEY (default KEY; a KMS ref verifies itself) are for
# tools/release/tests (a local plain-HTTP registry and a key file that never hits Rekor).
#
# EXPECTED_SERVICES (optional): the build-images plan matrix, or a list of service keys.
# Before the signed manifest is pushed, every expected image must have a fragment from
# this run or a prior digest in the previous manifest. A new image with neither fails
# the job. REQUIRE_FRESH_SERVICE names one workflow_dispatch service that must publish
# in this run; that service does not fall back.
set -euo pipefail

dir="${1:?fragments directory}"
dist="${DIST:?DIST is required}"; dist="${dist%/}"
: "${KEY:?KEY is required}" "${VERSION:?VERSION is required}"
scope="${RELEASE_SCOPE:-private}"
case "$scope" in
  private|public|both|deployment) ;;
  *) echo "::error::RELEASE_SCOPE must be private, public, both, or deployment (got $scope)"; exit 1 ;;
esac
deployment="${DEPLOYMENT:-}"
if [ "$scope" = deployment ]; then
  [[ "$deployment" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] || {
    echo "::error::DEPLOYMENT must be a slug (lowercase letters, digits, hyphens)"; exit 1
  }
fi
# shellcheck disable=SC2086 # slugs are split on purpose
tenants=$(printf '%s' "${TENANTS:-}" | tr ',\t\n' '   ' | xargs)
for tenant in $tenants; do
  [[ "$tenant" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] || {
    echo "::error::TENANTS: $tenant is not a tenant slug"; exit 1
  }
done

out="${RUNNER_TEMP:-/tmp}/release.json"
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
policy="$root/tools/release/public_release_policy.py"
media=application/vnd.axle.release.v1+json

shopt -s nullglob
frags=("$dir"/*.json)
[ "${#frags[@]}" -gt 0 ] || { echo "::error::no release fragments in $dir"; exit 1; }
[ -f "$policy" ] || { echo "::error::public release policy not found: $policy"; exit 1; }

if [ -n "${GH_TOKEN:-}" ]; then
  printf '%s' "$GH_TOKEN" | crane auth login "${dist%%/*}" -u "${GITHUB_ACTOR:-github-actions}" --password-stdin
fi

work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
base_json=""
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"

load_base() { # <repo under dist> <dest dir>
  local repo="$1" dest="$2" err
  base_json=""
  if err=$(crane digest "$dist/$repo:main" 2>&1 >/dev/null); then
    mkdir -p "$dest"
    (cd "$dest" && oras pull ${ORAS_FLAGS:-} "$dist/$repo:main" >/dev/null)
    [ -f "$dest/release.json" ] || { echo "::error::$dist/$repo:main has no release.json"; exit 1; }
    base_json="$dest/release.json"
  elif grep -qiE 'not found|NAME_UNKNOWN|MANIFEST_UNKNOWN|404' <<<"$err"; then
    echo "no previous manifest at $dist/$repo:main; starting a new one"
  else
    echo "::error::cannot read $dist/$repo:main: $err"; exit 1
  fi
}

merge_into() { # <dest json> <base json or empty> <fragment>...
  local dest="$1" base="$2"
  shift 2
  local base_arg=()
  [ -n "$base" ] && base_arg=(--base "$base")
  python3 "$here/release_manifest.py" merge --version "$VERSION" --registry "$dist" \
    ${base_arg[@]+"${base_arg[@]}"} "$@" > "$dest"
}

require_expected_images() { # <base json or empty> [merged json]
  [ -n "${EXPECTED_SERVICES:-}" ] || return 0
  local extra=()
  [ -n "${1:-}" ] && extra+=(--base "$1")
  [ -n "${2:-}" ] && extra+=(--merged "$2")
  [ -n "${REQUIRE_FRESH_SERVICE:-}" ] && extra+=(--require-fresh "$REQUIRE_FRESH_SERVICE")
  python3 "$here/release_manifest.py" require-images \
    --fragments "$dir" --services "$EXPECTED_SERVICES" "${extra[@]}"
}

summarize() {
  python3 - "$1" <<'PY'
import json, sys
m = json.load(open(sys.argv[1]))
for kind in ("images", "charts", "packs"):
    for e in m[kind]:
        print(f"  {kind[:-1]:5} {e['name']:28} {e.get('version') or e.get('tag') or '':28} {e['digest']}")
ft = m.get("fleetTemplate")
if isinstance(ft, dict):
    print(f"  fleet {ft['name']:28} {ft.get('version') or '':28} {ft['digest']}")
PY
}

publish_one() { # <repo under dist> <json> [1 = public log, names of refused paths omitted]
  local repo="$1" json="$2" public_log="${3:-0}" digest attempt verify_delay verified pushdir
  pushdir="$work/push-$(printf '%s' "$repo" | tr '/' '-')"
  mkdir -p "$pushdir"
  cp "$json" "$pushdir/release.json"
  (cd "$pushdir" && oras push ${ORAS_FLAGS:-} "$dist/$repo:$VERSION" --artifact-type "$media" "release.json:$media" >/dev/null)
  digest=$(crane digest "$dist/$repo:$VERSION")
  VERIFY_KEY="${VERIFY_KEY:-$KEY}" bash "$here/cosign_retry.sh" sign --yes ${COSIGN_SIGN_FLAGS:-} --key "$KEY" -a "version=$VERSION" -a "commit=${GITHUB_SHA:-unknown}" "$dist/$repo@$digest"
  # GHCR OCI referrer propagation after cosign sign is eventually consistent (#1699).
  verify_attempts="${VERIFY_ATTEMPTS:-4}"
  verify_delay="${VERIFY_DELAY:-2}"
  verified=0
  for attempt in $(seq 1 "$verify_attempts"); do
    if cosign verify ${COSIGN_VERIFY_FLAGS:-} --key "${VERIFY_KEY:-$KEY}" "$dist/$repo@$digest" > /dev/null; then
      verified=1
      break
    fi
    if [ "$attempt" -lt "$verify_attempts" ]; then
      echo "cosign verify attempt $attempt/$verify_attempts failed for $dist/$repo:$VERSION@$digest; retrying in ${verify_delay}s" >&2
      [ "$verify_delay" -gt 0 ] && sleep "$verify_delay"
      verify_delay=$((verify_delay * 2))
    fi
  done
  if [ "$verified" != 1 ]; then
    echo "::error::cosign verify failed for $dist/$repo:$VERSION@$digest after $verify_attempts attempts" >&2
    exit 1
  fi
  crane tag "$dist/$repo@$digest" main
  LAST_PUBLISHED_DIGEST="$digest"
  {
    echo "RELEASE_MANIFEST $dist/$repo:$VERSION@$digest"
    if [ "$public_log" = 1 ]; then
      python3 "$policy" public-summary "$json"
    else
      summarize "$json"
    fi
  } | tee -a "$summary"
}

classify() { # <fragment> -> CLASS, ARTIFACT, DETAIL
  local line rest
  line=$(python3 "$policy" classify-fragment --registry "$dist" "$1")
  CLASS="${line%%$'\t'*}"
  rest="${line#*$'\t'}"
  ARTIFACT="${rest%%$'\t'*}"
  DETAIL="${rest#*$'\t'}"
}

tenant_selected() {
  local slug="$1" one
  for one in $tenants; do
    [ "$one" = "$slug" ] && return 0
  done
  return 1
}

require_public_fragments() {
  local frag reason
  for frag in "${frags[@]}"; do
    classify "$frag"
    [ "$CLASS" = public ] && continue
    if [ "$CLASS" = tenant ]; then
      reason="tenant pack"
    else
      reason="$DETAIL"
    fi
    echo "::error::refused for public manifest: $ARTIFACT ($reason)"
    exit 1
  done
}

require_deployment_fragments() {
  local frag
  for frag in "${frags[@]}"; do
    classify "$frag"
    if [ "$CLASS" = public ]; then
      continue
    fi
    if [ "$CLASS" = tenant ] && tenant_selected "$DETAIL"; then
      continue
    fi
    if [ "$CLASS" = tenant ]; then
      echo "::error::refused for deployment manifest: $ARTIFACT (tenant pack of ${DETAIL:-unknown}, not a tenant of this deployment)"
    else
      echo "::error::refused for deployment manifest: $ARTIFACT ($DETAIL)"
    fi
    exit 1
  done
}

LAST_PUBLISHED_DIGEST=""
case "$scope" in
  private)
    load_base releases "$work/base"
    require_expected_images "$base_json"
    merge_into "$work/private.json" "$base_json" "${frags[@]}"
    require_expected_images "$base_json" "$work/private.json"
    publish_one releases "$work/private.json"
    cp "$work/private.json" "$out"
    printf '%s\n' "$LAST_PUBLISHED_DIGEST" > "$(dirname "$out")/release.digest"
    ;;
  public)
    require_public_fragments
    load_base public-releases "$work/base"
    require_expected_images "$base_json"
    merge_into "$work/public.json" "$base_json" "${frags[@]}"
    require_expected_images "$base_json" "$work/public.json"
    python3 "$policy" check-manifest "$work/public.json" || {
      echo "::error::public manifest names an artifact that is not public"; exit 1
    }
    python3 "$here/release_manifest.py" validate --require-jsonschema "$work/public.json" >/dev/null || {
      echo "::error::public manifest failed schema validation"; exit 1
    }
    publish_one public-releases "$work/public.json" 1
    cp "$work/public.json" "$out"
    printf '%s\n' "$LAST_PUBLISHED_DIGEST" > "$(dirname "$out")/release.digest"
    ;;
  both)
    load_base releases "$work/base"
    require_expected_images "$base_json"
    merge_into "$work/private.json" "$base_json" "${frags[@]}"
    require_expected_images "$base_json" "$work/private.json"
    python3 "$policy" project --omitted "$work/omitted.txt" "$work/private.json" "$work/public.json" | tee -a "$summary"
    python3 "$policy" check-manifest "$work/public.json" || {
      echo "::error::public manifest names an artifact that is not public"; exit 1
    }
    python3 "$here/release_manifest.py" validate --require-jsonschema "$work/public.json" >/dev/null || {
      echo "::error::public manifest failed schema validation"; exit 1
    }
    publish_one releases "$work/private.json" 1
    private_digest="$LAST_PUBLISHED_DIGEST"
    publish_one public-releases "$work/public.json" 1
    cp "$work/private.json" "$out"
    printf '%s\n' "$private_digest" > "$(dirname "$out")/release.digest"
    cp "$work/public.json" "$(dirname "$out")/public-release.json"
    cp "$work/omitted.txt" "$(dirname "$out")/private-omitted.txt"
    ;;
  deployment)
    require_deployment_fragments
    load_base "deployments/$deployment/releases" "$work/base"
    require_expected_images "$base_json"
    merge_into "$work/deployment.json" "$base_json" "${frags[@]}"
    require_expected_images "$base_json" "$work/deployment.json"
    python3 "$policy" check-deployment-manifest --tenants "$tenants" "$work/deployment.json" || {
      echo "::error::deployment manifest names an artifact this deployment cannot publish"; exit 1
    }
    publish_one "deployments/$deployment/releases" "$work/deployment.json"
    cp "$work/deployment.json" "$out"
    printf '%s\n' "$LAST_PUBLISHED_DIGEST" > "$(dirname "$out")/release.digest"
    ;;
esac
