#!/usr/bin/env bash
# Import the fleet's release into the installation's ACR and check the fleet pins against what was imported:
# tools/release/import-release.sh <release> <acr> --tenants <this fleet's tenants> (verifies the signed manifest and
# every artifact; copies nothing that is already there, and no tenant pack of a tenant this fleet does not declare),
# then ci/pins_consistent.py --strict --pins. A fleet whose versions.yaml is not the imported release stops here:
# adopt the release first (adopt-release workflow). AXLE_DIST_REGISTRY overrides the source.
. "$(dirname "$0")/lib.sh"
IMPORT_RELEASE="${IMPORT_RELEASE:-$AXLE/tools/release/import-release.sh}"
release=$(meta release) acr=$(meta acrLoginServer)
mkdir -p "$RUN"; acr_docker_login "${acr%%.*}" "the installer"
# Only this fleet's tenants: another customer's tenant pack in the release is skipped, never copied here.
tenants=$(meta tenants)
args=("$release" "$acr" --pins "$RUN/release.pins.yaml" --tenants "$tenants")
if customer=$(meta customer 2> /dev/null); then
  [ -z "$customer" ] || args+=(--customer "$customer")
fi
if legacy_packs=$(meta legacyTenantPacks 2> /dev/null); then
  [ -z "$legacy_packs" ] || args+=(--legacy-packs "$legacy_packs")
fi
[ -z "${AXLE_DIST_REGISTRY:-}" ] || args+=(--from "$AXLE_DIST_REGISTRY")
bash "$IMPORT_RELEASE" "${args[@]}" >&2 || die "import-release.sh $release $acr failed"
python3 "$FLEET/ci/pins_consistent.py" --root "$FLEET" --strict --pins "$RUN/release.pins.yaml" >&2 ||
  die "versions.yaml is not release $release as imported; run the adopt-release workflow first"
log "release $release imported into $acr; fleet pins agree"
