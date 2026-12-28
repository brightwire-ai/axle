#!/usr/bin/env bash
# Distribution of packs and Cloud Build images, end to end (plan unit A6): .github/scripts/distribute.sh copies signed
# Artifact Registry digests to the distribution registry, signs and attests the copies and writes manifest fragments;
# release_publish.sh merges them onto releases:main; tools/release/import-release.sh verifies and imports them.
#
# One local registry:2 plays the source (Artifact Registry), the distribution registry and the customer registry. The
# keys are throwaway and never reach Rekor. syft is a stub (this tests the script, not syft). Needs docker, oras,
# cosign >= 3, jq and python3 with jsonschema; the publish and import half also needs crane and is skipped without it.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
dist_sh="$root/.github/scripts/distribute.sh"
work=$(mktemp -d)
cid=""
# The docker CLI keeps the caller's config (Docker Desktop keeps its context there); oras and cosign get a fresh one.
docker_cfg="${DOCKER_CONFIG:-$HOME/.docker}"
dk() { DOCKER_CONFIG="$docker_cfg" docker "$@"; }
cleanup() { [ -n "$cid" ] && dk rm -f "$cid" > /dev/null 2>&1; rm -rf "$work"; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok - $*"; }

# Distribution refuses the Akaunting image, the module-akaunting chart and
# mcp-akaunting for every destination (#1654/#1674/#1676). Stub clients stand
# in for oras, cosign and jq so this check needs no registry.
public_digest=$(printf 'a%.0s' {1..64})
stub_src=example.pkg.dev/proj/axle
stub_bin=$work/stub-bin
mkdir -p "$stub_bin" "$work/stub-out"
for t in oras cosign jq; do
  printf '#!/bin/sh\nexit 0\n' >"$stub_bin/$t"
  chmod +x "$stub_bin/$t"
done
run_dist() {
  set +e
  DIST_OUT=$(
    SOURCE_REGISTRY="$stub_src" DIST="$1" \
      VERIFY_KEY="$root/keys/brightwire-release.pub" OUT="$work/stub-out" \
      PATH="$stub_bin:$PATH" \
      bash "$dist_sh" --dry-run "$2" 2>&1
  )
  DIST_RC=$?
  set -e
}
for dest in "ghcr.io/example-org/axle" "example.pkg.dev/dist/axle"; do
  for path in akaunting charts/module-akaunting mcp-akaunting; do
    run_dist "$dest" "$stub_src/$path@sha256:${public_digest}"
    [[ $DIST_RC -eq 1 ]] || fail "$path to $dest exit $DIST_RC: $DIST_OUT"
    if [[ $path == charts/* ]]; then
      grep -q "reserved path $path" <<<"$DIST_OUT" \
        || fail "$path to $dest message: $DIST_OUT"
    else
      grep -q "excluded from public distribution ($path;" <<<"$DIST_OUT" \
        || fail "$path to $dest message: $DIST_OUT"
    fi
  done
done
ok "akaunting image, module-akaunting chart and mcp-akaunting are excluded from distribution"

for t in docker oras cosign jq python3; do command -v "$t" > /dev/null || { echo "SKIP: $t not installed"; exit 0; }; done
dk info > /dev/null 2>&1 || { echo "SKIP: docker is not running"; exit 0; }
python3 -c "import jsonschema" 2> /dev/null || { echo "SKIP: python3 jsonschema not installed"; exit 0; }

export GITHUB_SHA=1111111111111111111111111111111111111111 GITHUB_REPOSITORY=example-org/axle GITHUB_RUN_ID=9 \
  GITHUB_RUN_ATTEMPT=1 GITHUB_SERVER_URL=https://github.com GITHUB_REF=refs/heads/main GITHUB_EVENT_NAME=workflow_dispatch \
  GITHUB_WORKFLOW_REF=example-org/axle/.github/workflows/build-images.yml@refs/heads/main RUNNER_TEMP="$work"
export DOCKER_CONFIG="$work/docker" COSIGN_PASSWORD="" ORAS_FLAGS=--plain-http
mkdir -p "$DOCKER_CONFIG" "$work/bin" "$work/frag"

# Let Docker reserve an available host port atomically. Picking a RANDOM port races
# ephemeral clients and other registry tests on the runner.
cid=$(dk run -d --rm -p "127.0.0.1::5000" registry:2)
port=$(dk port "$cid" 5000/tcp | sed -nE 's/^127\.0\.0\.1:([0-9]+)$/\1/p')
[[ "$port" =~ ^[0-9]+$ ]] || fail "registry host port was not allocated"
for _ in $(seq 50); do oras repo ls --plain-http "localhost:$port" > /dev/null 2>&1 && break; sleep 0.2; done
SRC="localhost:$port/src/axle-images" DIST="localhost:$port/dist/axle" TARGET="localhost:$port/customer"

(cd "$work" && cosign generate-key-pair --output-key-prefix release > /dev/null 2>&1 && cosign generate-key-pair --output-key-prefix rogue > /dev/null 2>&1) ||
  fail "cosign generate-key-pair"
cosign signing-config create --out "$work/sc.json" > /dev/null || fail "cosign signing-config create"
export COSIGN_SIGN_FLAGS="--signing-config $work/sc.json --allow-http-registry" COSIGN_VERIFY_FLAGS="--insecure-ignore-tlog --allow-http-registry"
quiet() { local o; o=$("$@" 2>&1) || { echo "$o" >&2; fail "$*"; }; }

cat > "$work/bin/syft" <<'EOF'
#!/usr/bin/env bash
# stub: write a minimal SPDX document to the spdx-json=<file> output
for a in "$@"; do case "$a" in spdx-json=*) printf '{"spdxVersion":"SPDX-2.3","name":"stub","packages":[]}' > "${a#spdx-json=}" ;; esac; done
EOF
chmod +x "$work/bin/syft"

REV_A=$(printf 'a%.0s' {1..40}) REV_B=$(printf 'b%.0s' {1..40})
n=0
sha() { if command -v sha256sum > /dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
mkimg() { # path revision version signing-key|none -> digest; an image whose config carries the OCI labels
  n=$((n + 1)); mkdir -p "$work/img$n"
  printf 'content %s' "$n" > "$work/img$n/f.txt"; (cd "$work/img$n" && tar -cf layer.tar f.txt)
  jq -n --arg r "$2" --arg v "$3" --arg d "sha256:$(sha "$work/img$n/layer.tar")" \
    '{architecture: "amd64", os: "linux", rootfs: {type: "layers", diff_ids: [$d]},
      config: {Labels: ({"org.opencontainers.image.revision": $r, "org.opencontainers.image.version": $v,
                         "org.opencontainers.image.source": "https://github.com/example-org/agent-packs"} | with_entries(select(.value != "")))}}' \
    > "$work/img$n/config.json"
  local d
  d=$(cd "$work/img$n" && oras push --plain-http --image-spec v1.0 --config config.json:application/vnd.oci.image.config.v1+json \
        "$SRC/$1:src" layer.tar:application/vnd.oci.image.layer.v1.tar 2> /dev/null | sed -nE 's/^Digest: *//p')
  [[ "$d" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "push $1"
  # shellcheck disable=SC2086  # flag list, split on purpose
  [ "$4" = none ] || quiet cosign sign --yes $COSIGN_SIGN_FLAGS --key "$work/$4.key" "$SRC/$1@$d"
  echo "$d"
}
P=$(mkimg packs/tenants/example-tenant "$REV_A" 1.2.3 release)
I=$(mkimg mcp-example "$REV_B" dev-bbbbbbb release)
U=$(mkimg unsigned-thing "$REV_B" dev-x none)
R=$(mkimg rogue-thing "$REV_B" dev-x rogue)
L=$(mkimg no-revision "" dev-x release)
V=$(mkimg packs/bad-version "$REV_A" dev-1 release)
O=$(mkimg packs/tenants/other-customer "$REV_A" 0.3.12 release)
B=$(mkimg packs/spoke-base "$REV_A" 0.4.45 release)
ok "source registry: a pack and an image signed with the release key, four that must be refused, another customer's pack and a shared pack"

distribute() { SOURCE_REGISTRY="$SRC" DIST="$DIST" KEY="$work/release.key" VERIFY_KEY="$work/release.pub" OUT="$work/frag" \
  SYFT="$work/bin/syft" GITHUB_STEP_SUMMARY="$work/summary.md" bash "$dist_sh" "$@"; }
digest_of() { oras manifest fetch --plain-http --descriptor "$1" 2> /dev/null | jq -r '.digest // empty'; }
referrers() { oras discover --plain-http --format json "$1" | jq '.referrers // .manifests // [] | length'; }
# shellcheck disable=SC2086  # flag list, split on purpose
vfy() { cosign verify $COSIGN_VERIFY_FLAGS --key "$work/release.pub" "$1" > /dev/null 2>&1; }
# shellcheck disable=SC2086  # flag list, split on purpose
vatt() { cosign verify-attestation $COSIGN_VERIFY_FLAGS --key "$work/release.pub" --type "$2" "$1" 2> /dev/null; }
pfrag="$work/frag/dist-pack-tenants-example-tenant.json" ifrag="$work/frag/dist-image-mcp-example.json"

# 1. Dry run: both refs verify at the source, nothing reaches the distribution registry.
out=$(distribute --dry-run "$SRC/packs/tenants/example-tenant@$P,$SRC/mcp-example@$I")
printf '    %s\n' "${out//$'\n'/$'\n'    }"
grep -q "would copy pack tenants/example-tenant .* -> $DIST/packs/tenants/example-tenant:1.2.3 (commit aaaaaaaaaaaa, version 1.2.3)" <<< "$out" || fail "dry run pack line"
grep -q "would copy image mcp-example .* -> $DIST/mcp-example:dev-bbbbbbb" <<< "$out" || fail "dry run image line"
[ -z "$(digest_of "$DIST/packs/tenants/example-tenant@$P")" ] || fail "dry run copied"
[ -z "$(ls "$work/frag")" ] || fail "dry run wrote fragments"
ok "dry run: verified at the source, copied and wrote nothing"

# 2. Distribute: same digest at <dist>/<path>, signature + provenance + SBOM by the release key, fragments written.
out=$(distribute "$SRC/packs/tenants/example-tenant@$P" "mcp-example@$I")
printf '    %s\n' "${out//$'\n'/$'\n'    }"
grep -q "DIST_PACK $DIST/packs/tenants/example-tenant:1.2.3@$P (copy; commit $REV_A)" <<< "$out" || fail "pack summary"
grep -q "distribute: 2 of 2 ref(s) distributed" <<< "$out" || fail "count"
for ref in "$DIST/packs/tenants/example-tenant@$P" "$DIST/mcp-example@$I"; do
  [ "$(digest_of "$ref")" = "${ref##*@}" ] || fail "$ref missing"
  vfy "$ref" || fail "$ref signature"
  vatt "$ref" spdxjson > /dev/null || fail "$ref SBOM attestation"
done
[ "$(digest_of "$DIST/packs/tenants/example-tenant:1.2.3")" = "$P" ] || fail "pack version tag"
prov=$(vatt "$DIST/mcp-example@$I" slsaprovenance1 | jq -r '.payload | @base64d | fromjson | .predicate') || fail "image provenance"
[ "$(jq -r .buildDefinition.buildType <<< "$prov")" = "https://github.com/brightwire-ai/axle/.github/workflows/build-images.yml#distribute@v1" ] || fail "buildType"
[ "$(jq -r .buildDefinition.externalParameters.source <<< "$prov")" = "$SRC/mcp-example@$I" ] || fail "provenance source"
[ "$(jq -r '.buildDefinition.resolvedDependencies[1].digest.gitCommit' <<< "$prov")" = "$REV_B" ] || fail "provenance source revision"
jq -e --arg d "$DIST/packs/tenants/example-tenant" --arg p "$P" --arg c "$REV_A" '.kind == "packs" and .entry.name == "tenants/example-tenant"
  and .entry.kind == "tenant" and .entry.tenant == "example-tenant" and .entry.version == "1.2.3" and .entry.repository == $d and .entry.digest == $p and .entry.commit == $c
  and (.entry.signature | startswith($d + "@sha256:")) and (.entry.provenance.ref | startswith($d + "@")) and (.entry.sbom.ref | startswith($d + "@"))' "$pfrag" > /dev/null ||
  fail "pack fragment: $(cat "$pfrag")"
jq -e --arg c "$REV_B" '.kind == "images" and .entry.name == "mcp-example" and .entry.commit == $c and .entry.tag == "dev-bbbbbbb" and .entry.sbom' "$ifrag" > /dev/null ||
  fail "image fragment: $(cat "$ifrag")"
before=$(referrers "$DIST/packs/tenants/example-tenant@$P")
[ "$before" = 3 ] || fail "expected 3 bundles on the pack copy, got $before"
ok "distribute: digests copied, signed, provenance and SBOM attested with the release key, fragments carry the source commit"

# 3. Re-run: the copies are present and verify, nothing is signed again, the fragments come out the same.
cp "$pfrag" "$work/pfrag.1"
out=$(distribute "$SRC/packs/tenants/example-tenant@$P" "$SRC/mcp-example@$I")
grep -q "DIST_PACK $DIST/packs/tenants/example-tenant:1.2.3@$P (present;" <<< "$out" || fail "re-run should find the pack present: $out"
[ "$(referrers "$DIST/packs/tenants/example-tenant@$P")" = "$before" ] || fail "re-run added bundles"
cmp -s "$pfrag" "$work/pfrag.1" || fail "re-run changed the pack fragment"
ok "re-run: present, no new bundles, identical fragment"

# 4. Refusals, in one run with a good ref: unsigned, signed by another key, no revision label, a pack version that is
# not semver, a ref outside the source registry, a reserved path, a bad digest. The good ref still gets its fragment.
rm -f "$ifrag"
set +e
out=$(distribute "$SRC/unsigned-thing@$U" "$SRC/rogue-thing@$R" "$SRC/no-revision@$L" "$SRC/packs/bad-version@$V" \
  "$DIST/mcp-example@$I" "$SRC/charts/axle-spoke@$I" "$SRC/mcp-example@sha256:123" \
  "$SRC/akaunting@$I" "$SRC/twenty@$I" "$SRC/mcp-example@$I" 2>&1)
rc=$?
set -e
[ "$rc" = 1 ] || fail "refusals should exit 1, got $rc"
for want in "unsigned-thing@$U: .* does not verify" "rogue-thing@$R: .* does not verify" "no-revision@$L: no 40-hex org.opencontainers.image.revision" \
            "bad-version@$V: pack version label is not semver" "$DIST/mcp-example@$I: outside $SRC" "charts/axle-spoke@$I: reserved path" \
            "bad digest sha256:123" "akaunting@$I: excluded from public distribution" "twenty@$I: excluded from public distribution" \
            "distribute: 1 of 10 ref\(s\) distributed, 9 failed"; do
  grep -qE "$want" <<< "$out" || fail "missing refusal '$want' in: $out"
done
[ -f "$ifrag" ] || fail "the good ref lost its fragment"
[ -z "$(digest_of "$DIST/unsigned-thing@$U")" ] && [ -z "$(digest_of "$DIST/rogue-thing@$R")" ] || fail "a refused ref was copied"
ok "refused: unsigned, foreign key, no revision, non-semver pack, outside the source, reserved path, bad digest"

# 5. Publish and import (release_publish.sh needs crane).
if ! command -v crane > /dev/null; then echo "SKIP: crane not installed; publish and import not exercised"; echo "PASS: distribute (without publish)"; exit 0; fi
publish() { DIST="$DIST" KEY="$work/release.key" VERIFY_KEY="$work/release.pub" VERSION="$1" bash "$root/.github/scripts/release_publish.sh" "$work/frag" > "$work/publish-$1.log"; }
manifest() { rm -rf "$work/m" && mkdir "$work/m" && (cd "$work/m" && oras pull --plain-http "$DIST/releases:main" > /dev/null) && cat "$work/m/release.json"; }
# Another customer's tenant pack and a shared pack join the release (the EC import of 2026-10-28 copied every pack).
distribute "$SRC/packs/tenants/other-customer@$O" "$SRC/packs/spoke-base@$B" > /dev/null || fail "distribute other-customer, spoke-base"
publish 0.0.0-dev.20261026120000
m1=$(manifest)
[ "$(jq -r '[.packs[] | "\(.name)=\(.version)@\(.digest):\(.kind):\(.tenant // "")"] | join(" ")' <<< "$m1")" = \
  "spoke-base=0.4.45@$B:shared: tenants/example-tenant=1.2.3@$P:tenant:example-tenant tenants/other-customer=0.3.12@$O:tenant:other-customer" ] ||
  fail "manifest packs: $(jq -c .packs <<< "$m1")"
[ "$(jq -r --arg c "$REV_B" '.images[] | select(.name == "mcp-example") | .commit == $c' <<< "$m1")" = true ] || fail "manifest image commit"
publish 0.0.0-dev.20261026130000
m2=$(manifest)
[ "$(jq -S '{images, charts, packs}' <<< "$m1")" = "$(jq -S '{images, charts, packs}' <<< "$m2")" ] || fail "re-merging the same fragments changed the entries"
ok "release_publish.sh: packs (with their kind) and image merged onto releases:main; the same fragments again leave every entry as it was"

imp() { COSIGN_VERIFY_FLAGS="$COSIGN_VERIFY_FLAGS" bash "$root/tools/release/import-release.sh" --from "$DIST" --key "$work/release.pub" --plain-http --pins "$work/pins.yaml" "$@"; }
# An installation that declares example-tenant: its own pack and the shared one, never other-customer's.
out=$(imp --dry-run --tenants example-tenant main "$TARGET")
grep -q "verified pack tenants/example-tenant $P (source)" <<< "$out" || fail "import dry run: $out"
out=$(imp --tenants example-tenant main "$TARGET")
printf '    %s\n' "${out//$'\n'/$'\n'    }"
grep -q "3 copied, 0 already present, 1 skipped" <<< "$out" || fail "import counts: $out"
grep -q "skipped  pack tenants/other-customer: tenant pack of other-customer, not a tenant of this installation" <<< "$out" || fail "skip line: $out"
# shellcheck disable=SC2015  # third command runs when the && chain is false, including a failing middle command
grep -qx "  tenants/example-tenant:" "$work/pins.yaml" && grep -qx "    image: $TARGET/axle/packs/tenants/example-tenant@$P" "$work/pins.yaml" || fail "pack pins: $(cat "$work/pins.yaml")"
grep -qx "    image: $TARGET/axle/packs/spoke-base@$B" "$work/pins.yaml" || fail "shared pack pin: $(cat "$work/pins.yaml")"
! grep -q other-customer "$work/pins.yaml" || fail "the other customer's pack was pinned"
vfy "$TARGET/axle/packs/tenants/example-tenant@$P" || fail "pack signature at the target"
[ -z "$(digest_of "$TARGET/axle/packs/tenants/other-customer@$O")" ] || fail "the other customer's pack reached the target registry"
ok "import-release.sh --tenants example-tenant: own and shared packs and the image imported, verified, pinned; other-customer's pack skipped"
echo "PASS: distribute"
