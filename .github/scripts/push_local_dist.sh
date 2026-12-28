#!/usr/bin/env bash
# Push the image already in the local docker daemon to the distribution registry and write an SPDX
# SBOM from that same local image. The publish job of build-images.yml calls this instead of
# a registry SBOM scan and a cross-registry copy, which each downloaded every layer from the source registry.
#
#   LOCAL=<name:tag> DST=<host>/<repository> TAG=<tag> DIGEST=<sha256:hex> SBOM=<path> \
#     .github/scripts/push_local_dist.sh
#
# LOCAL is the tag this job already loaded (`docker load` / `docker tag`). DIGEST is the digest
# the source-registry push reported. The destination tag must resolve to that digest. Signing and
# the release manifest stay in the workflow. The caller has already logged docker in to DST's host.
#
# SYFT overrides the syft binary. CRANE_INSECURE=1 is only for a test registry with a private
# certificate; the workflow does not set it.
# Stdout is one line, AXLE_REGISTRY_FULL_IMAGE_PULLS=0, for the job summary. Progress stays on stderr.
set -euo pipefail

local_ref="${LOCAL:?LOCAL is required}"
dst="${DST:?DST is required}"
tag="${TAG:?TAG is required}"
digest="${DIGEST:?DIGEST is required}"
sbom="${SBOM:?SBOM is required}"
syft="${SYFT:-syft}"
crane="${CRANE:-crane}"

[[ "$local_ref" != *@* && "$local_ref" != *" "* && "$local_ref" == *:* && "$local_ref" != -* ]] \
  || { echo "::error::LOCAL must be a name:tag already in the docker daemon" >&2; exit 1; }
[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "::error::DIGEST must be sha256 and 64 hex chars" >&2; exit 1; }
[[ "$tag" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || { echo "::error::bad tag" >&2; exit 1; }
case "$dst" in
  *@*) echo "::error::DST must be a repository, not a digest ref" >&2; exit 1 ;;
esac
rest="${dst#*/}"
[ "$rest" != "$dst" ] || { echo "::error::DST needs a host and a repository path" >&2; exit 1; }
case "$rest" in
  *:*) echo "::error::DST must not include a tag" >&2; exit 1 ;;
esac
for t in docker "$syft" "$crane"; do
  command -v "$t" >/dev/null || { echo "::error::$t is required" >&2; exit 1; }
done

docker image inspect "$local_ref" >/dev/null \
  || { echo "::error::local image $local_ref is not in the docker daemon" >&2; exit 1; }

# docker: reads the daemon. It does not contact a registry, including when the name looks like one.
"$syft" scan "docker:$local_ref" -o "spdx-json=$sbom" >&2
[ -s "$sbom" ] || { echo "::error::syft wrote no SBOM for docker:$local_ref" >&2; exit 1; }

docker tag "$local_ref" "$dst:$tag"
docker push "$dst:$tag" >&2

crane_args=(digest)
[ "${CRANE_INSECURE:-}" = 1 ] && crane_args+=(--insecure)
crane_args+=("$dst:$tag")
got=$("$crane" "${crane_args[@]}") || { echo "::error::cannot read digest of $dst:$tag" >&2; exit 1; }
[ "$got" = "$digest" ] || { echo "::error::$dst:$tag has digest $got, expected $digest" >&2; exit 1; }

echo "AXLE_REGISTRY_FULL_IMAGE_PULLS=0 sbom=docker:$local_ref dist=$dst:$tag"
