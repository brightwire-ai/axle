#!/usr/bin/env bash
# Print the cosign v3 sigstore bundles attached to one digest as OCI referrers, by predicate type:
#   {"signature": "<repo>@sha256:..", "provenance": "<repo>@sha256:..", "sbom": "<repo>@sha256:.."}
# (keys absent when that bundle is missing; the newest bundle of a type wins). cosign v3 no longer writes
# .sig/.att tags, so the release manifest records these referrer manifests instead (plan unit A6).
#
# The type comes from the bundle itself (the in-toto predicateType of its DSSE payload). Neither the referrer's
# artifactType nor its dev.sigstore.bundle.predicateType annotation is reliable across cosign 3.0 and 3.1:
# 3.0.6 annotates attestations as cosign/sign/v1 and its fallback tag index reports an empty artifactType.
#
#   .github/scripts/sigstore_refs.sh <repo>@sha256:<hex>      ORAS_FLAGS="--plain-http" for a local registry
set -euo pipefail
ref="${1:?<repo>@sha256:<hex>}"
repo="${ref%@*}"
bundle=application/vnd.dev.sigstore.bundle.v0.3+json
read -r -a flags <<< "${ORAS_FLAGS:-}"
digests=$(oras discover ${flags[@]+"${flags[@]}"} --format json "$ref" | jq -r '.referrers // .manifests // [] | .[].digest')
for d in $digests; do
  m=$(oras manifest fetch ${flags[@]+"${flags[@]}"} "$repo@$d")
  layer=$(jq -r --arg b "$bundle" 'if .layers[0].mediaType == $b then .layers[0].digest else empty end' <<< "$m")
  [ -n "$layer" ] || continue
  type=$(oras blob fetch ${flags[@]+"${flags[@]}"} --output - "$repo@$layer" | jq -r '
    if .dsseEnvelope.payload then (.dsseEnvelope.payload | @base64d | fromjson | .predicateType // "")
    elif .messageSignature then "https://sigstore.dev/cosign/sign/v1" else "" end')
  jq -nc --arg r "$repo@$d" --arg t "$type" --arg c "$(jq -r '.annotations["org.opencontainers.image.created"] // ""' <<< "$m")" \
    '{ref: $r, type: $t, created: $c}'
done | jq -s '
  def pick(t): [.[] | select(.type == t)] | sort_by(.created) | last | .ref;
  {signature: pick("https://sigstore.dev/cosign/sign/v1"),
   provenance: pick("https://slsa.dev/provenance/v1"),
   sbom: pick("https://spdx.dev/Document")} | with_entries(select(.value != null))'
