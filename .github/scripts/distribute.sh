#!/usr/bin/env bash
# shellcheck disable=SC2086 # the *_FLAGS strings are split on purpose
# Distribute Artifact Registry digests that build-images.yml does not build (plan unit A6, PRD D4/F7): agent packs
# from Cloud Build in agent-packs, and the axle images still built by `gcloud builds submit`. Each ref is copied by
# digest to the distribution registry, signed and attested there, and gets a release manifest fragment; the release
# job then merges the fragments onto <dist>/releases:main (release_publish.sh), so tools/release/import-release.sh
# lands them in the customer registry.
#
#   SOURCE_REGISTRY=<AXLE_REGISTRY> DIST=<AXLE_DIST_REGISTRY> KEY=<AXLE_COSIGN_KEY> [OUT=<fragments dir>] \
#     .github/scripts/distribute.sh [--dry-run] <ref>...
#
# <ref> is <SOURCE_REGISTRY>/<path>@sha256:<hex> (or <path>@sha256:<hex>); refs may also be separated by commas or
# newlines inside one argument (the workflow_dispatch input). The path decides the kind:
#   packs/<name>   pack  <name>  at <dist>/packs/<name>, version = label org.opencontainers.image.version (semver)
#   <path>         image <path>  at <dist>/<path>
# commit = label org.opencontainers.image.revision (40 hex, the commit the artifact was built from).
#
# Per ref, in order (a failed ref is reported and skipped; the script exits 1 at the end if any failed):
#   1. refuse a ref outside SOURCE_REGISTRY, a bad digest, a reserved path (charts/, releases), missing labels;
#   2. verify the source signature with VERIFY_KEY (default keys/brightwire-release.pub): Cloud Build signs packs and
#      images with the same KMS key, so only an artifact Brightwire already signed is ever re-signed;
#   3. --dry-run stops here and prints what it would do;
#   4. if <dist>/<path>@<digest> exists and its signature, SLSA provenance and SPDX SBOM verify, leave it (re-runs
#      add no bundles); otherwise syft SBOM of the source, copy by digest (`oras cp`, no referrers: the copy gets
#      fresh cosign v3 bundles), sign with KEY, attest provenance (provenance.py --source) and the SBOM, verify;
#   5. tag <dist>/<path>:<version or image version label>, write OUT/dist-<kind>-<name>.json (release_manifest.py).
#
# Credentials: whatever oras, cosign and syft read (the docker config); the workflow logs in to both registries.
# Needs oras >= 1.2, cosign >= 3, jq, python3 (+ jsonschema) and syft (SYFT overrides the binary). ORAS_FLAGS,
# COSIGN_SIGN_FLAGS and COSIGN_VERIFY_FLAGS are for tools/release/tests (a plain-HTTP registry, a key off Rekor).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
dry=0 raw=()
for a in "$@"; do
  case "$a" in
    --dry-run) dry=1 ;;
    -h|--help) sed -n '2,32p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    --*) echo "distribute: unknown option $a" >&2; exit 2 ;;
    *) raw+=("$a") ;;
  esac
done
src_reg="${SOURCE_REGISTRY:?SOURCE_REGISTRY (AXLE_REGISTRY) is required}"; src_reg="${src_reg%/}"
dist="${DIST:?DIST (AXLE_DIST_REGISTRY) is required}"; dist="${dist%/}"
verify_key="${VERIFY_KEY:-$root/keys/brightwire-release.pub}"
out="${OUT:-${RUNNER_TEMP:-/tmp}/release}"
syft="${SYFT:-syft}"
[ "$dry" = 1 ] || : "${KEY:?KEY (AXLE_COSIGN_KEY) is required}"
[ -f "$verify_key" ] || { echo "distribute: verification key not found: $verify_key" >&2; exit 1; }
tools=(oras cosign jq python3); [ "$dry" = 1 ] || tools+=("$syft")
for t in "${tools[@]}"; do command -v "$t" > /dev/null || { echo "distribute: $t is required" >&2; exit 1; }; done

refs=()
for r in ${raw[@]+"${raw[@]}"}; do
  for x in $(printf '%s' "$r" | tr ',\n\r\t' '    '); do refs+=("$x"); done
done
[ "${#refs[@]}" -gt 0 ] || { echo "distribute: no refs given" >&2; exit 2; }

oras_f="${ORAS_FLAGS:-}" cp_f=""
case " $oras_f " in *" --plain-http "*) cp_f="--from-plain-http --to-plain-http" ;; esac
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir -p "$out"

digest_of() { oras manifest fetch $oras_f --descriptor "$1" 2> /dev/null | jq -r '.digest // empty'; }
verify_all() { # ref attestation-types...
  local ref="$1"; shift
  cosign verify ${COSIGN_VERIFY_FLAGS:-} --key "$verify_key" "$ref" > /dev/null 2>&1 || return 1
  for t in "$@"; do cosign verify-attestation ${COSIGN_VERIFY_FLAGS:-} --key "$verify_key" --type "$t" "$ref" > /dev/null 2>&1 || return 1; done
}
quiet() { local o; o=$("$@" 2>&1) || { printf '%s\n' "$o" >&2; return 1; }; }

seg='[a-z0-9]([a-z0-9._-]*[a-z0-9])?'
distribute_one() { # ref; the last line of output on failure is the reason
  local ref="$1" path digest kind name src dst labels commit version tag source_repo state frag
  [[ "$ref" == */* ]] || ref="$src_reg/$ref"
  [[ "$ref" == *@* ]] || { echo "not a digest ref (want <path>@sha256:<hex>)"; return 1; }
  digest="${ref##*@}" path="${ref%@*}"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "bad digest $digest"; return 1; }
  [[ "$path" == "$src_reg"/* ]] || { echo "outside $src_reg (only Artifact Registry digests Brightwire built are distributed)"; return 1; }
  path="${path#"$src_reg"/}"
  [[ "$path" =~ ^$seg(/$seg){0,4}$ ]] || { echo "bad repository path $path"; return 1; }
  case "$path" in charts/*|releases|releases/*|packs) echo "reserved path $path in the distribution registry"; return 1 ;; esac
  case "$path" in
    akaunting|*/akaunting|mcp-akaunting|twenty|documenso|open-webui|planka|mattermost)
      echo "excluded from public distribution ($path; #1654/#1674/#1676)"
      return 1
      ;;
  esac
  if [[ "$path" == packs/* ]]; then kind=pack name="${path#packs/}"; else kind=image name="$path"; fi
  src="$src_reg/$path@$digest" dst="$dist/$path"

  [ "$(digest_of "$src")" = "$digest" ] || { echo "$src not found"; return 1; }
  labels=$(oras manifest fetch-config $oras_f "$src" 2> /dev/null | jq -c '.config.Labels // {}') || labels='{}'
  commit=$(jq -r '.["org.opencontainers.image.revision"] // ""' <<< "$labels")
  version=$(jq -r '.["org.opencontainers.image.version"] // ""' <<< "$labels")
  source_repo=$(jq -r '.["org.opencontainers.image.source"] // ""' <<< "$labels")
  [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo "no 40-hex org.opencontainers.image.revision label (got '${commit}')"; return 1; }
  if [ "$kind" = pack ]; then
    [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || { echo "pack version label is not semver (got '${version}')"; return 1; }
    tag="$version"
  elif [[ "$version" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]]; then tag="$version"
  else tag="dist-${commit:0:7}"; fi
  verify_all "$src" || { echo "$src does not verify with $verify_key"; return 1; }

  state=copy
  if [ "$(digest_of "$dst@$digest")" = "$digest" ] && verify_all "$dst@$digest" slsaprovenance1 spdxjson; then state=present; fi
  if [ "$dry" = 1 ]; then
    echo "  would $( [ "$state" = present ] && echo keep || echo copy) $kind $name $src -> $dst:$tag (commit ${commit:0:12}${version:+, version $version})"
    return 0
  fi
  if [ "$state" = copy ]; then
    "$syft" scan "registry:$src" -q -o "spdx-json=$work/sbom.spdx.json" || { echo "syft scan failed"; return 1; }
    quiet oras cp $cp_f "$src" "$dst:$tag" || { echo "copy failed"; return 1; }
    [ "$(digest_of "$dst@$digest")" = "$digest" ] || { echo "$dst:$tag does not hold $digest after the copy"; return 1; }
    quiet env VERIFY_KEY="$verify_key" bash "$here/cosign_retry.sh" sign --yes ${COSIGN_SIGN_FLAGS:-} --key "$KEY" -a "repo=${GITHUB_REPOSITORY:-unknown}" -a "commit=${GITHUB_SHA:-unknown}" \
      -a "workflow=${GITHUB_WORKFLOW_REF:-unknown}" -a "source=$src" -a "source-commit=$commit" "$dst@$digest" || { echo "sign failed"; return 1; }
    python3 "$here/provenance.py" --service "$name" --image "$dst" --digest "$digest" --source "$src" \
      --source-revision "$commit" ${source_repo:+--source-repo "$source_repo"} > "$work/provenance.json" || { echo "provenance failed"; return 1; }
    quiet env VERIFY_KEY="$verify_key" bash "$here/cosign_retry.sh" attest --yes ${COSIGN_SIGN_FLAGS:-} --key "$KEY" --type slsaprovenance1 --predicate "$work/provenance.json" "$dst@$digest" || { echo "provenance attest failed"; return 1; }
    quiet env VERIFY_KEY="$verify_key" bash "$here/cosign_retry.sh" attest --yes ${COSIGN_SIGN_FLAGS:-} --key "$KEY" --type spdxjson --predicate "$work/sbom.spdx.json" "$dst@$digest" || { echo "SBOM attest failed"; return 1; }
    verify_all "$dst@$digest" slsaprovenance1 spdxjson || { echo "$dst@$digest does not verify with $verify_key after signing"; return 1; }
  else
    quiet oras tag $oras_f "$dst@$digest" "$tag" || { echo "tag failed"; return 1; }
  fi
  bash "$here/sigstore_refs.sh" "$dst@$digest" > "$work/refs.json" || { echo "reading the bundles failed"; return 1; }
  frag="$out/dist-$kind-$(printf '%s' "$name" | tr '/' '-').json"
  if [ "$kind" = pack ]; then
    python3 "$here/release_manifest.py" pack --name "$name" --version "$version" --digest "$digest" --commit "$commit" \
      --registry "$dist" --refs "$work/refs.json" > "$frag.tmp" || { rm -f "$frag.tmp"; echo "fragment failed"; return 1; }
  else
    python3 "$here/release_manifest.py" image --name "$name" --digest "$digest" --commit "$commit" --tag "$tag" \
      --registry "$dist" --refs "$work/refs.json" > "$frag.tmp" || { rm -f "$frag.tmp"; echo "fragment failed"; return 1; }
  fi
  mv "$frag.tmp" "$frag"
  echo "DIST_$(tr '[:lower:]' '[:upper:]' <<< "$kind") $dst:$tag@$digest ($state; commit $commit)" | tee -a "$summary"
}

[ "$dry" = 0 ] || echo "dry run: verify the sources, copy and sign nothing"
failed=0 ok=0
for ref in "${refs[@]}"; do
  if msg=$(distribute_one "$ref" 2>&1); then
    printf '%s\n' "$msg"; ok=$((ok + 1))
  else
    # Tool output first, then the reason as a workflow annotation.
    printf '%s\n' "$msg" | sed '$d' >&2
    echo "::error::$ref: $(printf '%s\n' "$msg" | tail -1)" >&2
    failed=$((failed + 1))
  fi
done
echo "distribute: $ok of ${#refs[@]} ref(s) $( [ "$dry" = 1 ] && echo verified || echo distributed)$( [ "$failed" = 0 ] || echo ", $failed failed")"
[ "$failed" = 0 ]
