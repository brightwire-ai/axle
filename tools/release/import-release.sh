#!/usr/bin/env bash
# Import one Axle release into a customer registry by digest, verify it there, and write the fleet pins
# (plan unit A6, PRD D4; docs/runbooks/azure-foundation.md "Import a release").
#
#   tools/release/import-release.sh [options] <version> <registry>
#
#   <version>   release manifest tag in the distribution registry: vX.Y.Z, 0.0.0-dev.<UTC ts> or main
#   <registry>  target registry, e.g. <acr>.azurecr.io; everything lands under <registry>/axle/ (images at
#               <registry>/axle/<name>, charts at <registry>/axle/charts/<chart>, packs at <registry>/axle/packs/<pack>)
#
# Options:
#   --from <dist>       distribution registry base (default $AXLE_DIST_REGISTRY, else ghcr.io/brightwire-ai/axle)
#   --public            read <dist>/public-releases:<version>, the allowlisted public manifest, instead of
#                       <dist>/releases:<version>. No SOURCE_USERNAME is required: ambient registry credentials
#                       are ignored and the pull is anonymous. Refuses a manifest that names a tenant pack, an
#                       excluded path, or any path not on tools/release/public-allowlist.txt. --dry-run
#                       verifies that manifest and prints the pin diff; it does not log in or copy.
#   --deployment <id>   private per-deployment manifest <dist>/deployments/<id>/releases:<version>. With
#                       --public, packs from that manifest are added after the anonymous public read (tenant
#                       packs still follow --tenants). Without --public, that manifest is the release. Set
#                       SOURCE_USERNAME and SOURCE_PASSWORD when the registry is private.
#   --key <pem>         Brightwire release public key (default keys/brightwire-release.pub in this repository)
#   --pins <file>       pins file to write (default ./axle-release-<version>.pins.yaml)
#   --charts-registry <host>/<path>
#                       copy charts to <charts-registry>/<chart> and write axle.registry: <charts-registry> instead
#                       of <registry>/axle/charts (for split Artifact Registry repos such as axle-images + axle-charts)
#   --no-axle-suffix    keep <registry> as given instead of appending /axle (e.g. <region>-docker.pkg.dev/<proj>/axle-images)
#   --tenants <slugs>   the installation's tenants (space or comma separated; the fleet's .axle-fleet.yaml
#                       generated.tenants). A tenant pack (kind tenant, or a pack named tenants/<slug> in a manifest
#                       without kinds) is copied only for these tenants; without --tenants no tenant pack is copied.
#                       Shared packs (hub, spoke-base) are always copied.
#   --customer <id>     the installation's customer id (the fleet's .axle-fleet.yaml generated.customer). When set,
#                       a customer-qualified pack tenants/<customer>/<slug> is copied only for this customer and a
#                       declared tenant. A legacy tenants/<slug> pack is copied only when it is bound to this
#                       customer (manifest customer or --legacy-packs). Without --customer, slug-only matching
#                       stays in force and a customer-qualified pack is not copied.
#   --legacy-packs <slugs>
#                       legacy tenants/<slug> packs this customer may still take (space or comma separated;
#                       the fleet's .axle-fleet.yaml generated.legacyTenantPacks). A legacy pack is also
#                       taken when the manifest binds it with customer. Without a binding, a fleet that
#                       sets --customer skips the legacy pack.
#   --intake <hub url>  after the import, record the release in that hub's catalog (plan unit A7): POST the imported
#                       manifest (refs in <registry>, same digests, plus what was verified) to <hub url>/api/releases/intake
#                       with $AXLE_INTAKE_TOKEN (the hub token, or a token with scope releases:write); rows are graded
#                       `imported`. Re-posting the same release records nothing new.
#   --dry-run           verify the manifest and every artifact at the source, print the pin diff, copy and write nothing
#   --pins-only         verify at the source as --dry-run does, then write the pins with the target registry and copy
#                       nothing. The install workflow's import stays the copy. Refuses --dry-run and --intake.
#   --plain-http        talk HTTP to both registries (local test registries only)
#
# What it does, in order: verify the signature of <dist>/releases:<version> with the key and pull release.json;
# leave out the tenant packs of tenants this installation does not declare (each listed as `skipped`: one customer's
# persona pack never lands in another customer's registry); for every other image, chart and pack, copy <dist>/<path>@sha256:… to <registry>/axle/<path> with `oras cp -r`, which
# carries the cosign v3 signature and attestation bundles (OCI referrers) with the artifact; verify the signature
# (and the SLSA provenance of images) against the target registry with the key; then write the pins with target
# refs and the unchanged digests (skipped packs are not pinned, and --intake does not post them). Re-running is safe:
# an artifact already present and verifying is left alone. Nothing is ever deleted from the target registry.
#
# Credentials: whatever docker/oras/cosign already use (`az acr login --name <acr>` for ACR, `docker login`).
# TARGET_USERNAME/TARGET_PASSWORD (an ACR token, or oauth2accesstoken + GCP access token) and
# SOURCE_USERNAME/SOURCE_PASSWORD (a private distribution registry) log in for this run only, in a temporary
# DOCKER_CONFIG. --public with SOURCE_USERNAME unset does not log in and does not read an existing docker config.
# Needs oras >= 1.2, cosign >= 3, jq (and curl with --intake).
# Signatures carry Rekor bundles, so verification also needs the Sigstore trust root (TUF; network on first use).
# COSIGN_VERIFY_FLAGS adds cosign verify flags (tests use --insecure-ignore-tlog with a key that never hit Rekor).
set -euo pipefail

usage() { sed -n '2,67p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-2}"; }
die() { echo "import-release: $*" >&2; exit 1; }

root="$(cd "$(dirname "$0")/../.." && pwd)"
from="${AXLE_DIST_REGISTRY:-ghcr.io/brightwire-ai/axle}"
key="$root/keys/brightwire-release.pub"
pins="" dry=0 pins_only=0 plain=0 public=0 intake="" tenants="" customer="" legacy_packs="" deployment="" charts_registry="" no_axle_suffix=0 args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --from) from="${2:?--from needs a value}"; shift 2 ;;
    --public) public=1; shift ;;
    --deployment) deployment="${2:?--deployment needs a value}"; shift 2 ;;
    --key) key="${2:?--key needs a value}"; shift 2 ;;
    --pins) pins="${2:?--pins needs a value}"; shift 2 ;;
    --charts-registry) charts_registry="${2:?--charts-registry needs a value}"; shift 2 ;;
    --no-axle-suffix) no_axle_suffix=1; shift ;;
    --tenants) tenants="${2-}"; [ $# -ge 2 ] || die "--tenants needs a value"; shift 2 ;;
    --customer) customer="${2-}"; [ $# -ge 2 ] || die "--customer needs a value"; shift 2 ;;
    --legacy-packs) legacy_packs="${2-}"; [ $# -ge 2 ] || die "--legacy-packs needs a value"; shift 2 ;;
    --intake) intake="${2:?--intake needs a value}"; shift 2 ;;
    --dry-run) dry=1; shift ;;
    --pins-only) pins_only=1; shift ;;
    --plain-http) plain=1; shift ;;
    -h|--help) usage 0 ;;
    --*) die "unknown option $1" ;;
    *) args+=("$1"); shift ;;
  esac
done
[ "${#args[@]}" -eq 2 ] || usage
if [ "$pins_only" = 1 ] && [ "$dry" = 1 ]; then die "--pins-only and --dry-run write different things; pass one"; fi
if [ "$pins_only" = 1 ] && [ -n "$intake" ]; then die "--pins-only does not post to the catalog; the workflow import does"; fi
version="${args[0]}" target="${args[1]}"
[[ "$version" =~ ^(main|0\.0\.0-dev\.[0-9]{14}|v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?)$ ]] || die "version must be vX.Y.Z, 0.0.0-dev.<ts> or main, got $version"
if [ -n "$deployment" ]; then
  [[ "$deployment" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] || die "--deployment must be a slug, got $deployment"
fi
manifest_repo=releases
if [ "$public" = 1 ]; then
  manifest_repo="public-releases"
elif [ -n "$deployment" ]; then
  manifest_repo="deployments/$deployment/releases"
fi
ref_re='^[a-z0-9.-]+(:[0-9]+)?(/[a-z0-9._-]+)*$'
from="${from%/}" target="${target%/}"
[[ "$from" =~ $ref_re && "$from" == */* ]] || die "--from must be <host>/<path> without a scheme, got $from"
[[ "$target" =~ $ref_re ]] || die "registry must be <host>[/<path>] without a scheme, got $target"
if [ "$no_axle_suffix" != 1 ]; then
  [[ "$target" == */axle ]] || target="$target/axle"
fi
if [ -n "$charts_registry" ]; then
  charts_registry="${charts_registry%/}"
  [[ "$charts_registry" =~ $ref_re && "$charts_registry" == */* ]] || die "--charts-registry must be <host>/<path> without a scheme, got $charts_registry"
fi
effective_charts_registry="${charts_registry:-$target/charts}"
[ -f "$key" ] || die "public key not found: $key"
pins="${pins:-./axle-release-$version.pins.yaml}"
tenants=$(printf '%s' "$tenants" | tr ',\t\n' '   ' | xargs)
for t in $tenants; do [[ "$t" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] || die "--tenants: $t is not a tenant slug"; done
if [ -n "$customer" ]; then
  [[ "$customer" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] || die "--customer: $customer is not a customer id"
fi
legacy_packs=$(printf '%s' "$legacy_packs" | tr ',\t\n' '   ' | xargs)
for t in $legacy_packs; do [[ "$t" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?$ ]] || die "--legacy-packs: $t is not a tenant slug"; done
for t in oras cosign jq; do command -v "$t" > /dev/null || die "$t is required"; done
if [ -n "$intake" ]; then
  intake="${intake%/}"; intake="${intake%/api/releases/intake}"
  [[ "$intake" =~ ^https?://[^[:space:]/]+(/[^[:space:]]*)?$ ]] || die "--intake must be the hub's Control API URL (https://...), got $intake"
  [ -n "${AXLE_INTAKE_TOKEN:-}" ] || die "--intake needs AXLE_INTAKE_TOKEN (the hub token, or a token with scope releases:write)"
  command -v curl > /dev/null || die "curl is required for --intake"
fi

# Flag strings are split on purpose (bash 3.2 on macOS has no safe empty-array expansion under set -u).
oras_f="" from_f="" to_f="" cosign_f="${COSIGN_VERIFY_FLAGS:-}"
if [ "$plain" = 1 ]; then oras_f=--plain-http from_f=--from-plain-http to_f=--to-plain-http cosign_f="$cosign_f --allow-http-registry"; fi
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT

# A public manifest is pulled with an empty docker config so a machine that has no registry
# login (and a machine whose ambient config has stale credentials) still resolves it.
if [ "$public" = 1 ] && [ -z "${SOURCE_USERNAME:-}" ]; then
  mkdir -p "$work/docker"
  printf '%s\n' '{}' > "$work/docker/config.json"
  export DOCKER_CONFIG="$work/docker" DOCKER_CONFIG_SET=1
fi

login() { # host user password: for this run only
  if [ -z "${DOCKER_CONFIG_SET:-}" ]; then
    mkdir -p "$work/docker"
    [ -f "${DOCKER_CONFIG:-$HOME/.docker}/config.json" ] && cp "${DOCKER_CONFIG:-$HOME/.docker}/config.json" "$work/docker/config.json"
    export DOCKER_CONFIG="$work/docker" DOCKER_CONFIG_SET=1
  fi
  # shellcheck disable=SC2086
  printf '%s' "$3" | oras login $oras_f -u "$2" --password-stdin "$1" > /dev/null
}
[ -n "${SOURCE_USERNAME:-}" ] && login "${from%%/*}" "$SOURCE_USERNAME" "${SOURCE_PASSWORD:?SOURCE_PASSWORD}"
if [ -n "${TARGET_USERNAME:-}" ]; then
  login "${target%%/*}" "$TARGET_USERNAME" "${TARGET_PASSWORD:?TARGET_PASSWORD}"
  if [ -n "$charts_registry" ] && [ "${charts_registry%%/*}" != "${target%%/*}" ]; then
    login "${charts_registry%%/*}" "$TARGET_USERNAME" "$TARGET_PASSWORD"
  fi
fi

# shellcheck disable=SC2086
digest_of() { oras manifest fetch $oras_f --descriptor "$1" 2> /dev/null | jq -r '.digest // empty'; }
# shellcheck disable=SC2086
verify() { # ref [attestation type]
  cosign verify $cosign_f --key "$key" "$1" > /dev/null 2>&1 || return 1
  [ -z "${2:-}" ] || cosign verify-attestation $cosign_f --key "$key" --type "$2" "$1" > /dev/null 2>&1
}

# 1. The manifest: signed by the release key, pulled by digest.
# A private distribution registry answers 401 without SOURCE_USERNAME/SOURCE_PASSWORD; say so instead of exiting
# silently through set -e (U17).
mdigest=$(digest_of "$from/$manifest_repo:$version") || mdigest=""
if [ -z "$mdigest" ]; then
  if [ "$public" = 1 ]; then
    die "cannot read $from/$manifest_repo:$version (no such public manifest, or the package is not anonymously readable)"
  fi
  die "cannot read $from/$manifest_repo:$version (no such release, or a private registry: set SOURCE_USERNAME/SOURCE_PASSWORD, in the fleet workflows the AXLE_DIST_USERNAME/AXLE_DIST_TOKEN secrets)"
fi
[[ "$mdigest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "no release manifest at $from/$manifest_repo:$version"
verify "$from/$manifest_repo@$mdigest" || die "release manifest $from/$manifest_repo@$mdigest does not verify with $key"
# shellcheck disable=SC2086
(cd "$work" && oras pull $oras_f "$from/$manifest_repo@$mdigest" > /dev/null)
manifest="$work/release.json"
[ -f "$manifest" ] || die "$from/$manifest_repo:$version has no release.json"
# The bytes cosign just verified. adopt-release reads fleetTemplate from this copy.
# --public writes the same path from the public manifest, after the public guard accepts it.
cp "$manifest" "$work/verified-release.json"
[ "$(jq -r .schemaVersion "$manifest")" = 1 ] || die "unsupported release manifest schema"
mreg=$(jq -r .registry "$manifest")
echo "release $version: manifest $from/$manifest_repo@$mdigest (version $(jq -r .version "$manifest"), commit $(jq -r .commit "$manifest"))"
if [ "$public" = 1 ]; then
  policy="$(cd "$(dirname "$0")" && pwd)/public_release_policy.py"
  python3 "$policy" check-manifest "$manifest" ||
    die "public manifest names an artifact that is not public"
  python3 "$policy" validate-manifest "$work/verified-release.json" >/dev/null ||
    die "public manifest failed schema validation"
fi
if [ -n "${RUN:-}" ]; then
  cp "$work/verified-release.json" "$RUN/release.manifest.json"
  printf '%s\n' "$mdigest" > "$RUN/release.manifest.digest"
fi
if [ "$public" = 1 ] && [ -n "$deployment" ]; then
  dep_repo="deployments/$deployment/releases"
  dep_digest=$(digest_of "$from/$dep_repo:$version") || dep_digest=""
  [ -n "$dep_digest" ] || die "cannot read $from/$dep_repo:$version (per-deployment manifests are private; set SOURCE_USERNAME and SOURCE_PASSWORD)"
  [[ "$dep_digest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "no deployment manifest at $from/$dep_repo:$version"
  verify "$from/$dep_repo@$dep_digest" || die "deployment manifest $from/$dep_repo@$dep_digest does not verify with $key"
  mkdir -p "$work/deployment"
  # shellcheck disable=SC2086
  (cd "$work/deployment" && oras pull $oras_f "$from/$dep_repo@$dep_digest" > /dev/null)
  [ -f "$work/deployment/release.json" ] || die "$from/$dep_repo:$version has no release.json"
  jq -s '.[0].packs = ((.[0].packs // []) + (.[1].packs // [])) | .[0]' \
    "$manifest" "$work/deployment/release.json" > "$work/with-packs.json"
  manifest="$work/with-packs.json"
  echo "deployment $deployment: packs from $from/$dep_repo@$dep_digest"
fi

# 2. What this installation takes: every image and chart, the shared packs, and the tenant packs of its own tenants.
# A pack's kind, tenant and customer come from the manifest; a manifest written before those fields is read the
# same way release_manifest.py classifies (tenants/<slug> is legacy, tenants/<customer>/<slug> is customer-qualified,
# anything else shared). A kind this script does not know is skipped, never copied.
total=$(jq '[.images, .charts, .packs] | map(length) | add' "$manifest")
[ "$(jq --arg reg "$mreg" '[(.images, .charts, .packs)[] | select(.repository | startswith($reg + "/"))] | length' "$manifest")" = "$total" ] ||
  die "manifest entries outside its registry $mreg"
jq --arg t "$tenants" --arg c "$customer" --arg l "$legacy_packs" '
  ($t | split(" ") | map(select(. != ""))) as $ts
  | ($l | split(" ") | map(select(. != ""))) as $legacy
  | .packs as $packs
  | def parts: .name | split("/");
    def kind: .kind // (if .name | startswith("tenants/") then "tenant" else "shared" end);
    def qualified: ((.customer // "") != "") or (((parts | length) == 3) and (parts[0] == "tenants"));
    def slug: if (.tenant // "") != "" then .tenant
              elif qualified then parts[2]
              else (parts[1] // "") end;
    def cust: if (.customer // "") != "" then .customer
              elif qualified then parts[1]
              else "" end;
    def declared: slug | IN($ts[]);
    def bound: ((.customer // "") == $c) or (slug | IN($legacy[]));
    def has_qualified:
      slug as $s
      | any($packs[];
          ((.kind // (if .name | startswith("tenants/") then "tenant" else "shared" end)) == "tenant")
          and (((.customer // "") != "") or (((.name | split("/") | length) == 3) and (.name | startswith("tenants/"))))
          and ((.tenant // (.name | split("/")[2])) == $s)
          and ((.customer // (.name | split("/")[1])) == $c));
    def tenants_label: if $ts == [] then "none" else $ts | join(" ") end;
    def why: if kind == "shared" then null
             elif kind != "tenant" then "unknown pack kind \(kind)"
             elif $c == "" then
               if qualified then "customer-qualified tenant pack of \(cust)/\(slug); pass --customer to import it"
               elif declared then null
               else "tenant pack of \(slug), not a tenant of this installation (--tenants: \(tenants_label))" end
             elif qualified then
               if cust != $c then "tenant pack of \(cust)/\(slug), not this installation (--customer: \($c))"
               elif declared then null
               else "tenant pack of \(slug), not a tenant of this installation (--tenants: \(tenants_label))" end
             elif declared and (has_qualified | not) and bound then null
             elif declared and has_qualified then "legacy tenant pack of \(slug); this customer already has tenants/\($c)/\(slug)"
             elif declared then "legacy tenant pack of \(slug) is not bound to this customer"
             else "tenant pack of \(slug), not a tenant of this installation (--tenants: \(tenants_label))" end;
  .skipped = [.packs[] | select(why != null) | {name, why: why}]
  | .packs = [.packs[] | select(why == null)]' "$manifest" > "$work/selected.json"
jq -r '.skipped[] | "  skipped  pack \(.name): \(.why)"' "$work/selected.json"
skipped=$(jq '.skipped | length' "$work/selected.json")
jq 'del(.skipped)' "$work/selected.json" > "$work/imported.json"
manifest="$work/imported.json"

# 3. Every artifact taken: copy by digest with its referrers, then verify against the target.
jq -r '
  (.images[] | ["image", .name, .repository, .digest, (.tag // "")]),
  (.charts[] | ["chart", .name, .repository, .digest, .version]),
  (.packs[]  | ["pack",  .name, .repository, .digest, .version])
  | @tsv' "$manifest" > "$work/entries.tsv"
copied=0 present=0
while IFS=$'\t' read -r kind name repo digest tag; do
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "$name: bad digest $digest"
  rel="${repo#"$mreg"/}" att=""
  [ "$kind" = image ] && att=slsaprovenance1
  src="$from/$rel@$digest"
  if [ "$kind" = chart ] && [ -n "$charts_registry" ]; then
    chart_rel="${rel#charts/}"
    dst="$charts_registry/$chart_rel"
  else
    dst="$target/$rel"
  fi
  if [ "$dry" = 1 ] || [ "$pins_only" = 1 ]; then
    verify "$src" "$att" || die "$src does not verify with $key"
    echo "  verified $kind $name $digest (source)"
    continue
  fi
  if [ "$(digest_of "$dst@$digest")" = "$digest" ] && verify "$dst@$digest" "$att"; then
    present=$((present + 1)); echo "  present  $kind $name $dst@$digest"
  else
    # shellcheck disable=SC2086
    oras cp -r $from_f $to_f "$src" "$dst${tag:+:$tag}" > /dev/null
    [ "$(digest_of "$dst@$digest")" = "$digest" ] || die "$dst does not hold $digest after the copy"
    verify "$dst@$digest" "$att" || die "$dst@$digest does not verify with $key after the copy"
    copied=$((copied + 1)); echo "  copied   $kind $name $dst@$digest"
  fi
done < "$work/entries.tsv"

# 4. Pins: target refs, unchanged digests (what was taken; skipped packs are not pinned).
jq -r --arg t "$target" --arg cr "$effective_charts_registry" --arg reg "$mreg" --arg v "$version" --arg m "$from/$manifest_repo@$mdigest" '
  def rel: .repository | ltrimstr($reg + "/");
  def section(name; lines): if (lines | length) == 0 then "\(name): {}" else "\(name):", lines[] end;
  "# Axle release \($v) imported into \($t) by tools/release/import-release.sh; digests unchanged.",
  "# Manifest \($m) (\(.version), commit \(.commit)).",
  "# versions.yaml: axle.registry, axle.charts, modules. Values: images.<name> (spoke and hub image keys), pack.image.",
  "axle:",
  "  registry: \($cr)",
  section("  charts"; [.charts[] | select(.name | startswith("module-") | not) | "    \(.name): \"\(.version)\""]),
  section("modules"; [.charts[] | select(.name | startswith("module-")) | "  \(.name | ltrimstr("module-")): \"\(.version)\""]),
  section("images"; [.images[] | "  \(.name): \($t)/\(rel)@\(.digest)"]),
  section("packs"; [.packs[] | "  \(.name):\n    version: \"\(.version)\"\n    image: \($t)/\(rel)@\(.digest)" + (if .customer then "\n    customer: \(.customer)" else "" end)])
' "$manifest" > "$work/pins.yaml"

if [ "$dry" = 1 ]; then
  echo "dry run: nothing copied ($skipped skipped); pin diff for $pins:"
  diff -u "$( [ -f "$pins" ] && echo "$pins" || echo /dev/null)" "$work/pins.yaml" --label "$pins" --label "$pins (release $version)" || true
  [ -z "$intake" ] || echo "dry run: nothing posted to $intake/api/releases/intake"
  exit 0
fi
cp "$work/pins.yaml" "$pins"
if [ "$pins_only" = 1 ]; then
  echo "pins only: nothing copied ($skipped skipped); pins written to $pins"
  exit 0
fi
echo "imported release $version into $target: $copied copied, $present already present, $skipped skipped; pins written to $pins"

# 5. Catalog intake (plan unit A7): the manifest with every ref moved to the target registry (digests unchanged) and
# what was verified; the hub records rows graded `imported` that /adopt and the pin requests take as they are.
if [ -n "$intake" ]; then
  intake_registry="$target"
  if [ -n "$charts_registry" ]; then
    if [[ "$charts_registry" == "$target"/* ]]; then
      intake_registry="$target"
    else
      intake_registry=$(python3 - "$target" "$charts_registry" <<'PY'
import sys
a, b = sys.argv[1].split("/"), sys.argv[2].split("/")
common = []
for x, y in zip(a, b):
    if x != y:
        break
    common.append(x)
print("/".join(common) if len(common) >= 2 else "")
PY
      )
      [ -n "$intake_registry" ] || die "--intake with --charts-registry requires target and --charts-registry to share a <host>/<path> prefix"
    fi
  fi
  jq --arg reg "$mreg" --arg t "$target" --arg cr "$effective_charts_registry" --arg ir "$intake_registry" \
    --arg from "$from/$manifest_repo@$mdigest" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '
    walk(
      if type == "string" and startswith($reg + "/charts/") then $cr + "/" + ltrimstr($reg + "/charts/")
      elif type == "string" and startswith($reg + "/") then $t + ltrimstr($reg)
      else . end
    )
    | .registry = $ir
    | .import = {registry: $ir, from: $from, verified: true, verifiedAt: $at}' "$manifest" > "$work/intake.json"
  status=$(curl -sS --retry 3 -o "$work/intake-out.json" -w '%{http_code}' -X POST \
    -H "Authorization: Bearer $AXLE_INTAKE_TOKEN" -H 'content-type: application/json' --data-binary "@$work/intake.json" \
    "$intake/api/releases/intake") || die "intake POST to $intake failed"
  case "$status" in
    200|201) jq -r '"recorded release \(.version) in \($u) catalog: \(.recorded) new, \(.present) already present (provenance \(.provenance))"' --arg u "$intake" "$work/intake-out.json" ;;
    *) die "intake at $intake answered $status: $(jq -r '.error // empty' "$work/intake-out.json" 2> /dev/null || true)" ;;
  esac
fi
