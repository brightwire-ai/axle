#!/usr/bin/env bash
# Release publish and customer import, end to end (plan unit A6).
#
#   real mode (docker, oras, cosign, crane, helm, jq on PATH): a local registry:2 plays both the distribution
#   registry and the customer registry. Images and charts are signed and attested with a throwaway key the way the
#   publish workflows do it (cosign v3 bundles as OCI referrers), the manifest is merged and pushed by
#   .github/scripts/release_publish.sh, and tools/release/import-release.sh copies, verifies and pins it.
#   mock mode (otherwise, or IMPORT_TEST_MODE=mock): oras and cosign are fakes on PATH backed by a directory, which
#   exercises the import script's control flow (dry run, idempotency, pins, refusals) without a registry.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
import="$root/tools/release/import-release.sh"
work=$(mktemp -d)
cid=""
cleanup() { [ -n "$cid" ] && docker rm -f "$cid" > /dev/null 2>&1; rm -rf "$work"; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok - $*"; }

mode="${IMPORT_TEST_MODE:-}"
if [ -z "$mode" ]; then
  mode=real
  for t in docker oras cosign crane helm jq; do command -v "$t" > /dev/null || mode=mock; done
  [ "$mode" = mock ] || docker info > /dev/null 2>&1 || mode=mock
fi
command -v jq > /dev/null || { echo "SKIP: jq not installed"; exit 0; }
echo "# import-release test, $mode mode"

export GITHUB_SHA=1111111111111111111111111111111111111111 GITHUB_REPOSITORY=example-org/axle GITHUB_RUN_ID=7 \
  GITHUB_RUN_ATTEMPT=1 GITHUB_SERVER_URL=https://github.com GITHUB_REF=refs/heads/main \
  GITHUB_WORKFLOW_REF=example-org/axle/.github/workflows/build-images.yml@refs/heads/main RUNNER_TEMP="$work"
V1=0.0.0-dev.20261022120000 V2=0.0.0-dev.20261022130000 V3=0.0.0-dev.20261022140000

if [ "$mode" = mock ]; then
  # ---- mock: fake oras/cosign; the "registry" is $work/store/<ref> files holding a digest ----
  store="$work/store"; mkdir -p "$store" "$work/bin"
  cat > "$work/bin/oras" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
store="$MOCK_STORE"; f() { printf '%s' "$1" | tr '/:@' '___'; }
args=(); for a in "$@"; do case "$a" in --plain-http|--from-plain-http|--to-plain-http|--descriptor|-r) ;; *) args+=("$a") ;; esac; done
case "${args[0]} ${args[1]:-}" in
  "manifest fetch") ref="${args[2]}"; [ -f "$store/$(f "$ref")" ] || { echo "not found" >&2; exit 1; }; printf '{"digest":"%s"}\n' "$(cat "$store/$(f "$ref")")" ;;
  "pull "*) cp "$store/$(f "${args[1]}").json" ./release.json ;;
  "cp "*) src="${args[1]}"; dst="${args[2]}"; d="${src##*@}"; repo="$dst"; [[ "${dst##*/}" == *:* ]] && repo="${dst%:*}"
          echo "$d" > "$store/$(f "$repo@$d")"; echo "cp $src $dst" >> "$store/log" ;;
  "login "*) ;;
  *) echo "mock oras: unsupported ${args[*]}" >&2; exit 2 ;;
esac
EOF
  cat > "$work/bin/cosign" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
key="" ref="${!#}"; while [ $# -gt 0 ]; do [ "$1" = --key ] && key="$2"; shift; done
[ "$(cat "$key")" = "$(cat "$MOCK_STORE/../good.pub")" ] || exit 1
# A digest listed in bad carries no valid signature, wherever it was copied to.
! grep -qxF "${ref##*@}" "$MOCK_STORE/bad" 2> /dev/null
EOF
  chmod +x "$work/bin/oras" "$work/bin/cosign"
  export PATH="$work/bin:$PATH" MOCK_STORE="$store"
  echo good > "$work/good.pub"; echo rogue > "$work/rogue.pub"; : > "$store/bad"
  f() { printf '%s' "$1" | tr '/:@' '___'; }
  DIST=reg.test/dist/axle TARGET=reg.test/customer KEY="$work/good.pub" PF=""
  dg() { printf 'sha256:%064d' "$1"; }
  put() { echo "$2" > "$store/$(f "$1")"; }   # ref digest
  # manifest V2 with two images, a platform chart and a module chart
  jq -n --arg r "$DIST" --arg d1 "$(dg 1)" --arg d2 "$(dg 2)" --arg d3 "$(dg 3)" --arg d4 "$(dg 4)" --arg v "$V2" '{
    schemaVersion: 1, version: $v, commit: ("1" * 40), registry: $r, packs: [],
    images: [{name: "gateway", repository: "\($r)/gateway", digest: $d1, tag: "dev-1111111"},
             {name: "sidecar", repository: "\($r)/sidecar", digest: $d2}],
    charts: [{name: "axle-spoke", version: $v, repository: "\($r)/charts/axle-spoke", digest: $d3},
             {name: "module-rag-api", version: $v, repository: "\($r)/charts/module-rag-api", digest: $d4}]}' > "$store/$(f "$DIST/releases@$(dg 9)").json"
  put "$DIST/releases:$V2" "$(dg 9)"; put "$DIST/releases@$(dg 9)" "$(dg 9)"
  for i in 1 2; do put "$DIST/$( [ $i = 1 ] && echo gateway || echo sidecar)@$(dg $i)" "$(dg $i)"; done
  put "$DIST/charts/axle-spoke@$(dg 3)" "$(dg 3)"; put "$DIST/charts/module-rag-api@$(dg 4)" "$(dg 4)"
  G2="$(dg 1)" S1="$(dg 2)"
else
  # ---- real: registry:2 on a random local port ----
  port=$((20000 + RANDOM % 20000))
  cid=$(docker run -d --rm -p "127.0.0.1:$port:5000" registry:2)
  for _ in $(seq 50); do crane catalog "localhost:$port" > /dev/null 2>&1 && break; sleep 0.2; done
  DIST="localhost:$port/dist/axle" TARGET="localhost:$port/customer" KEY="$work/release.pub" PF=--plain-http
  export COSIGN_PASSWORD="" ORAS_FLAGS=--plain-http
  # Ephemeral key pairs made here: the release key the test verifies with, and a rogue one.
  (cd "$work" && cosign generate-key-pair --output-key-prefix release > /dev/null 2>&1 && cosign generate-key-pair --output-key-prefix rogue > /dev/null 2>&1) ||
    fail "cosign generate-key-pair"
  # A signing config without a transparency log: the throwaway keys never reach Rekor.
  cosign signing-config create --out "$work/sc.json" > /dev/null || fail "cosign signing-config create"
  echo "# $(cosign version 2>&1 | sed -n 's/^GitVersion: *//p' | head -1), $(oras version | head -1), crane $(crane version)"
  export COSIGN_SIGN_FLAGS="--signing-config $work/sc.json --allow-http-registry" COSIGN_VERIFY_FLAGS="--insecure-ignore-tlog --allow-http-registry"
  # Signing failures stop the test with cosign's own output (a silent failure here only shows up later as
  # "no signature bundle attached").
  quiet() { local o; o=$("$@" 2>&1) || { echo "$o" >&2; fail "$*"; }; }
  # shellcheck disable=SC2086
  sign() { quiet cosign sign --yes $COSIGN_SIGN_FLAGS --key "${3:-$work/release.key}" "$1@$2"; }
  # shellcheck disable=SC2086
  attest() { quiet cosign attest --yes $COSIGN_SIGN_FLAGS --key "${4:-$work/release.key}" --type "$3" --predicate "$work/$3.json" "$1@$2"; }
  echo '{"buildDefinition":{"buildType":"test"},"runDetails":{"builder":{"id":"test"}}}' > "$work/slsaprovenance1.json"
  echo '{"spdxVersion":"SPDX-2.3","name":"test"}' > "$work/spdxjson.json"
  image() { # name content [key] -> digest; signed, provenance and SBOM attested
    printf '%s' "$2" > "$work/f.txt"; (cd "$work" && tar -cf layer.tar f.txt)
    crane append -f "$work/layer.tar" -t "$DIST/$1:dev-1111111" > /dev/null 2>&1
    local d; d=$(crane digest "$DIST/$1:dev-1111111")
    sign "$DIST/$1" "$d" "${3:-}"; attest "$DIST/$1" "$d" slsaprovenance1 "${3:-}"; attest "$DIST/$1" "$d" spdxjson "${3:-}"
    bash "$root/.github/scripts/sigstore_refs.sh" "$DIST/$1@$d" > "$work/refs.json"
    python3 "$root/.github/scripts/release_manifest.py" image --name "$1" --digest "$d" --registry "$DIST" --tag dev-1111111 \
      --refs "$work/refs.json" > "$work/frag/image-$1.json"
    echo "$d"
  }
  chart() { # name version -> digest; signed
    mkdir -p "$work/c/$1/templates"
    printf 'apiVersion: v2\nname: %s\nversion: 0.0.0\n' "$1" > "$work/c/$1/Chart.yaml"
    printf 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: %s\n' "$1" > "$work/c/$1/templates/cm.yaml"
    helm package "$work/c/$1" --version "$2" --destination "$work/c" > /dev/null
    local d; d=$(helm push --plain-http "$work/c/$1-$2.tgz" "oci://$DIST/charts" 2>&1 | sed -nE 's/^Digest: *//p')
    sign "$DIST/charts/$1" "$d"
    bash "$root/.github/scripts/sigstore_refs.sh" "$DIST/charts/$1@$d" > "$work/refs.json"
    python3 "$root/.github/scripts/release_manifest.py" chart --name "$1" --version "$2" --digest "$d" --registry "$DIST" \
      --refs "$work/refs.json" > "$work/frag/chart-$1.json"
    echo "$d"
  }
  publish() { DIST="$DIST" KEY="$work/release.key" VERIFY_KEY="$work/release.pub" VERSION="$1" bash "$root/.github/scripts/release_publish.sh" "$work/frag" > "$work/publish-$1.log"; rm -f "$work/frag/"*.json; }

  mkdir -p "$work/frag"
  G1=$(image gateway one); S1=$(image sidecar two)
  chart axle-spoke "$V1" > /dev/null; chart module-rag-api "$V1" > /dev/null
  publish "$V1"
  grep -q "RELEASE_MANIFEST $DIST/releases:$V1@sha256:" "$work/publish-$V1.log" || fail "publish $V1"
  ok "release_publish.sh pushed and signed releases:$V1 (2 images, 2 charts)"
  G2=$(image gateway one-and-a-half)
  publish "$V2"
  (cd "$work" && mkdir m2 && cd m2 && oras pull --plain-http "$DIST/releases:main" > /dev/null)
  [ "$(jq -r '[.images[] | "\(.name)=\(.digest)"] | join(" ")' "$work/m2/release.json")" = "gateway=$G2 sidecar=$S1" ] || fail "cumulative merge"
  [ "$(jq -r '.charts | length' "$work/m2/release.json")" = 2 ] || fail "charts kept from the base manifest"
  [ "$G1" != "$G2" ] || fail "gateway digest should change"
  ok "releases:$V2 = main, cumulative: new gateway digest, sidecar and both charts carried from $V1"
fi

pins="$work/pins.yaml"
run_import() { COSIGN_VERIFY_FLAGS="${COSIGN_VERIFY_FLAGS:-}" bash "$import" --from "$DIST" --key "$KEY" $PF --pins "$pins" "$@"; }

# 1. Dry run: verifies at the source, prints the pin diff, writes and copies nothing.
out=$(run_import --dry-run "$V2" "$TARGET")
printf '    %s\n' "${out//$'\n'/$'\n'    }"
grep -q "^+  gateway: $TARGET/axle/gateway@$G2\$" <<< "$out" || fail "dry run pin diff"
[ ! -e "$pins" ] || fail "dry run wrote the pins file"
if [ "$mode" = real ]; then ! crane digest "$TARGET/axle/gateway@$G2" > /dev/null 2>&1 || fail "dry run copied"; else ! grep -q '^cp ' "$store/log" 2> /dev/null || fail "dry run copied"; fi
ok "dry run: verified at source, printed the pin diff, copied nothing"

# 1b. --pins-only writes the pins and copies nothing (a workstation whose uploads reset; the workflow imports).
pins_only="$work/pins-only.yaml"
out=$(COSIGN_VERIFY_FLAGS="${COSIGN_VERIFY_FLAGS:-}" bash "$import" --from "$DIST" --key "$KEY" $PF --pins-only --pins "$pins_only" "$V2" "$TARGET")
grep -q "pins only: nothing copied" <<< "$out" || fail "pins-only summary: $out"
grep -qx "  gateway: $TARGET/axle/gateway@$G2" "$pins_only" || fail "pins-only gateway line"
if [ "$mode" = real ]; then ! crane digest "$TARGET/axle/gateway@$G2" > /dev/null 2>&1 || fail "pins-only copied"; else ! grep -q '^cp ' "$store/log" 2> /dev/null || fail "pins-only copied"; fi
! COSIGN_VERIFY_FLAGS="${COSIGN_VERIFY_FLAGS:-}" bash "$import" --from "$DIST" --key "$KEY" $PF --pins-only --dry-run "$V2" "$TARGET" > "$work/err" 2>&1 || fail "--pins-only --dry-run accepted"
grep -q "pass one" "$work/err" || fail "pins-only with dry-run: $(cat "$work/err")"
! AXLE_INTAKE_TOKEN=t COSIGN_VERIFY_FLAGS="${COSIGN_VERIFY_FLAGS:-}" bash "$import" --from "$DIST" --key "$KEY" $PF --pins-only --intake https://hub.example.test "$V2" "$TARGET" > "$work/err" 2>&1 || fail "--pins-only --intake accepted"
grep -q "does not post" "$work/err" || fail "pins-only with intake: $(cat "$work/err")"
ok "--pins-only: verified at source, wrote the pins, copied nothing"

# 2. Import: copy by digest with referrers, verify at the target, write pins.
out=$(run_import "$V2" "$TARGET")
printf '    %s\n' "${out//$'\n'/$'\n'    }"
grep -q "4 copied, 0 already present" <<< "$out" || fail "first import counts"
grep -qx "  registry: $TARGET/axle/charts" "$pins" || fail "pins axle.registry"
spoke_v=$V2; [ "$mode" = mock ] || spoke_v=$V1   # real mode published the charts with V1 only
grep -qx "    axle-spoke: \"$spoke_v\"" "$pins" || fail "pins axle.charts.axle-spoke"
grep -qE "^  rag-api: \"0\.0\.0-dev\.[0-9]{14}\"$" "$pins" || fail "pins modules.rag-api"
grep -qx "  gateway: $TARGET/axle/gateway@$G2" "$pins" || fail "pins images.gateway"
grep -qx "  sidecar: $TARGET/axle/sidecar@$S1" "$pins" || fail "pins images.sidecar"
grep -qx "packs: {}" "$pins" || fail "pins packs empty map"
if [ "$mode" = real ]; then
  # shellcheck disable=SC2086
  cosign verify $COSIGN_VERIFY_FLAGS --key "$KEY" "$TARGET/axle/gateway@$G2" > /dev/null 2>&1 || fail "target signature"
  # shellcheck disable=SC2086
  cosign verify-attestation $COSIGN_VERIFY_FLAGS --key "$KEY" --type spdxjson "$TARGET/axle/gateway@$G2" > /dev/null 2>&1 || fail "target SBOM attestation"
  [ "$(crane digest "$TARGET/axle/charts/axle-spoke:$V1")" = "$(jq -r '.charts[] | select(.name == "axle-spoke") | .digest' "$work/m2/release.json")" ] || fail "chart tag at target"
  if python3 -c "import yaml" 2> /dev/null; then
    python3 -c "import yaml,sys; d=yaml.safe_load(open(sys.argv[1])); assert d['packs'] == {} and d['images']['gateway'].endswith(sys.argv[2])" "$pins" "$G2" || fail "pins YAML"
  fi
fi
ok "import: 4 artifacts copied by digest, verified at the target with the release key, pins written"

# 3. Idempotent re-run.
out=$(run_import "$V2" "$TARGET")
grep -q "0 copied, 4 already present" <<< "$out" || fail "second import should copy nothing: $out"
ok "re-run: nothing copied, 4 already present"

# 3b. Catalog intake (plan unit A7), against a fake curl that records the request: --intake posts the imported
# manifest (every ref in the target registry, digests unchanged, `import` says what was verified) with the token;
# the workflow script posts release.json with the job's OIDC token. A refused post fails the run.
mkdir -p "$work/curlbin" "$work/curl"
cat > "$work/curlbin/curl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
d="$FAKE_CURL_DIR" out="" body="" post=0 headers=()
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -w|--retry) shift 2 ;;
    -H) headers+=("$2"); shift 2 ;;
    -X) [ "$2" = POST ] && post=1; shift 2 ;;
    --data-binary) body="${2#@}"; shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
if [ "$post" = 0 ]; then printf '%s\n' "$url" > "$d/token-url"; printf '{"value":"oidc.token.sig"}'; exit 0; fi
printf '%s\n' "$url" > "$d/url"; printf '%s\n' "$url" >> "$d/urls"; printf '%s\n' "${headers[@]}" > "$d/headers"; cp "$body" "$d/body.json"
status="${FAKE_INTAKE_STATUS:-201}"
if [ -n "${FAKE_FAIL_URL:-}" ] && [ "$url" = "$FAKE_FAIL_URL" ]; then status=503; fi
if [ "$status" = 403 ]; then echo '{"error":"scope releases:write required"}' > "$out"
elif [ "$status" = 503 ]; then echo '{"error":"hub unavailable"}' > "$out"
else printf '{"version":"v","provenance":"%s","buildId":"b","recorded":%s,"present":%s,"releases":[]}' "${FAKE_PROVENANCE:-imported}" "$([ "$status" = 201 ] && echo 4 || echo 0)" "$([ "$status" = 201 ] && echo 0 || echo 4)" > "$out"; fi
printf '%s' "$status"
EOF
chmod +x "$work/curlbin/curl"
export FAKE_CURL_DIR="$work/curl"
if [ "$mode" = mock ]; then mdig=$(dg 9); else mdig=$(crane digest "$DIST/releases:$V2"); fi
intake_import() { PATH="$work/curlbin:$PATH" run_import --intake https://hub.example.test "$@"; }
! intake_import "$V2" "$TARGET" > "$work/err" 2>&1 || fail "--intake without AXLE_INTAKE_TOKEN accepted"
grep -q "needs AXLE_INTAKE_TOKEN" "$work/err" || fail "missing token message: $(cat "$work/err")"
out=$(AXLE_INTAKE_TOKEN=hub-token-for-test intake_import --dry-run "$V2" "$TARGET")
grep -q "dry run: nothing posted" <<< "$out" || fail "dry run intake message"
[ ! -e "$work/curl/body.json" ] || fail "dry run posted"
out=$(AXLE_INTAKE_TOKEN=hub-token-for-test intake_import "$V2" "$TARGET")
grep -q "4 new, 0 already present (provenance imported)" <<< "$out" || fail "intake summary: $out"
[ "$(cat "$work/curl/url")" = https://hub.example.test/api/releases/intake ] || fail "intake url $(cat "$work/curl/url")"
grep -qx "Authorization: Bearer hub-token-for-test" "$work/curl/headers" || fail "intake token header"
b="$work/curl/body.json"
[ "$(jq -r .registry "$b")" = "$TARGET/axle" ] || fail "body registry"
[ "$(jq -r '.import | "\(.registry) \(.from) \(.verified)"' "$b")" = "$TARGET/axle $DIST/releases@$mdig true" ] || fail "body import block: $(jq -c .import "$b")"
[ "$(jq -r '.images[] | select(.name == "gateway") | "\(.repository)@\(.digest)"' "$b")" = "$TARGET/axle/gateway@$G2" ] || fail "body gateway ref"
[ "$(jq -r --arg d "$DIST/" '[.. | strings | select(startswith($d))] | length' "$b")" = 1 ] || fail "a source registry ref survived: $(jq -c --arg d "$DIST/" '[.. | strings | select(startswith($d))]' "$b")"
out=$(AXLE_INTAKE_TOKEN=t FAKE_INTAKE_STATUS=200 intake_import "$V2" "$TARGET")
grep -q "0 new, 4 already present" <<< "$out" || fail "re-post summary: $out"
! AXLE_INTAKE_TOKEN=t FAKE_INTAKE_STATUS=403 intake_import "$V2" "$TARGET" > "$work/err" 2>&1 || fail "refused intake accepted"
grep -q "answered 403: scope releases:write required" "$work/err" || fail "refused intake message: $(cat "$work/err")"
ok "--intake: imported manifest posted with target refs and the verification, re-post counted present, refusal fails"

mkdir -p "$work/intake"
echo '{"version":"v"}' > "$work/intake/release.json"
out=$(PATH="$work/curlbin:$PATH" FAKE_PROVENANCE=workflow-main ACTIONS_ID_TOKEN_REQUEST_URL='https://tokens.example.test/?api-version=2.0' ACTIONS_ID_TOKEN_REQUEST_TOKEN=req \
  AXLE_RELEASES_INTAKE_URL=https://hub.example.test/api/releases/intake bash "$root/.github/scripts/release_intake.sh" "$work/intake/release.json")
grep -q "RELEASE_INTAKE v workflow-main run b: 4 recorded, 0 already present" <<< "$out" || fail "workflow intake summary: $out"
[ "$(cat "$work/curl/token-url")" = 'https://tokens.example.test/?api-version=2.0&audience=axle-releases' ] || fail "token audience $(cat "$work/curl/token-url")"
grep -qx "Authorization: Bearer oidc.token.sig" "$work/curl/headers" || fail "workflow intake bearer"
! grep -qi "^X-Axle-Release-Digest:" "$work/curl/headers" || fail "unexpected digest header without digest"
cmp -s "$work/intake/release.json" "$work/curl/body.json" || fail "workflow intake body is not release.json"
! PATH="$work/curlbin:$PATH" FAKE_INTAKE_STATUS=403 ACTIONS_ID_TOKEN_REQUEST_URL='https://tokens.example.test/?x=1' ACTIONS_ID_TOKEN_REQUEST_TOKEN=req \
  AXLE_RELEASES_INTAKE_URL=https://hub.example.test/api/releases/intake bash "$root/.github/scripts/release_intake.sh" "$work/intake/release.json" > "$work/err" 2>&1 || fail "workflow intake refusal ignored"
! AXLE_RELEASES_INTAKE_URL=https://hub.example.test/api/releases/intake bash "$root/.github/scripts/release_intake.sh" "$work/intake/release.json" > /dev/null 2>&1 || fail "workflow intake without id-token permission"

# Sibling release.digest + multi-hub fanout (AXLE_RELEASES_INTAKE_URLS) + deduplication + partial failure
test_digest="sha256:$(printf '%064d' 42)"
test_digest2="sha256:$(printf '%064d' 43)"
printf '%s\n' "$test_digest" > "$work/intake/release.digest"
rm -f "$work/curl/urls"
out=$(PATH="$work/curlbin:$PATH" FAKE_PROVENANCE=workflow-main ACTIONS_ID_TOKEN_REQUEST_URL='https://tokens.example.test/?api-version=2.0' ACTIONS_ID_TOKEN_REQUEST_TOKEN=req \
  AXLE_RELEASES_INTAKE_URL=https://hub1.example.test/api/releases/intake \
  AXLE_RELEASES_INTAKE_URLS="https://hub1.example.test/api/releases/intake, https://hub2.example.test/api/releases/intake" \
  bash "$root/.github/scripts/release_intake.sh" "$work/intake/release.json")
[ "$(wc -l < "$work/curl/urls" | tr -d ' ')" = 2 ] || fail "expected 2 deduplicated intake URLs, got $(cat "$work/curl/urls")"
grep -qx "https://hub1.example.test/api/releases/intake" "$work/curl/urls" || fail "hub1 missing"
grep -qx "https://hub2.example.test/api/releases/intake" "$work/curl/urls" || fail "hub2 missing"
grep -qx "X-Axle-Release-Digest: $test_digest" "$work/curl/headers" || fail "sibling digest header missing: $(cat "$work/curl/headers")"

rm -f "$work/curl/urls"
! PATH="$work/curlbin:$PATH" FAKE_PROVENANCE=workflow-tag FAKE_FAIL_URL=https://hub1.example.test/api/releases/intake \
  ACTIONS_ID_TOKEN_REQUEST_URL='https://tokens.example.test/?api-version=2.0' ACTIONS_ID_TOKEN_REQUEST_TOKEN=req \
  AXLE_RELEASES_INTAKE_URLS="https://hub1.example.test/api/releases/intake,https://hub2.example.test/api/releases/intake" \
  AXLE_RELEASE_DIGEST="$test_digest2" \
  bash "$root/.github/scripts/release_intake.sh" "$work/intake/release.json" > "$work/err" 2>&1 || fail "partial multi-hub failure ignored"
grep -qx "https://hub2.example.test/api/releases/intake" "$work/curl/urls" || fail "partial failure did not continue to hub2"
grep -qx "X-Axle-Release-Digest: $test_digest2" "$work/curl/headers" || fail "explicit AXLE_RELEASE_DIGEST header missing"

! PATH="$work/curlbin:$PATH" ACTIONS_ID_TOKEN_REQUEST_URL='https://tokens.example.test/?x=1' ACTIONS_ID_TOKEN_REQUEST_TOKEN=req \
  AXLE_RELEASES_INTAKE_URLS="https://hub1.example.test/api/releases/intake" AXLE_RELEASE_DIGEST="sha256:nothex" \
  bash "$root/.github/scripts/release_intake.sh" "$work/intake/release.json" > "$work/err" 2>&1 || fail "malformed digest accepted"
grep -q "AXLE_RELEASE_DIGEST must be sha256:" "$work/err" || fail "malformed digest error: $(cat "$work/err")"
ok "release_intake.sh: OIDC token, multi-hub fanout + dedupe, X-Axle-Release-Digest, and refusal/partial-failure handling"

# 3c. Tenant packs (EC import 2026-10-28 copied tenants/tenant-a-energy, another customer's persona pack): shared packs
# always, a tenant pack only for a tenant the installation declares (--tenants), the rest listed as skipped and neither
# copied, pinned nor posted. Kinds come from the manifest; a pack without one is classified by its name; an unknown
# kind is skipped. (Mock mode; test_distribute.sh runs the same selection against a real registry.)
if [ "$mode" = mock ]; then
  V4=0.0.0-dev.20261028120000 T4="$TARGET/acme-fleet"
  jq -n --arg r "$DIST" --arg v "$V4" --arg h "$(dg 21)" --arg s "$(dg 22)" --arg a "$(dg 23)" --arg o "$(dg 24)" --arg x "$(dg 25)" '{
    schemaVersion: 1, version: $v, commit: ("1" * 40), registry: $r, images: [], charts: [],
    packs: [{name: "hub", version: "0.3.30", repository: "\($r)/packs/hub", digest: $h, kind: "shared"},
            {name: "spoke-base", version: "0.4.45", repository: "\($r)/packs/spoke-base", digest: $s},
            {name: "tenants/acme", version: "0.1.0", repository: "\($r)/packs/tenants/acme", digest: $a, kind: "tenant", tenant: "acme"},
            {name: "tenants/tenant-a-energy", version: "0.3.12", repository: "\($r)/packs/tenants/tenant-a-energy", digest: $o},
            {name: "mystery", version: "1.0.0", repository: "\($r)/packs/mystery", digest: $x, kind: "public"}]}' > "$store/$(f "$DIST/releases@$(dg 20)").json"
  put "$DIST/releases:$V4" "$(dg 20)"; put "$DIST/releases@$(dg 20)" "$(dg 20)"
  for e in hub:21 spoke-base:22 tenants/acme:23 tenants/tenant-a-energy:24 mystery:25; do put "$DIST/packs/${e%:*}@$(dg "${e##*:}")" "$(dg "${e##*:}")"; done
  : > "$store/log"
  out=$(run_import --dry-run --tenants acme "$V4" "$T4")
  grep -q "skipped  pack tenants/tenant-a-energy: tenant pack of tenant-a-energy, not a tenant of this installation (--tenants: acme)" <<< "$out" || fail "dry run skip line: $out"
  ! grep -q "verified pack tenants/tenant-a-energy" <<< "$out" || fail "dry run verified the other tenant's pack"
  out=$(AXLE_INTAKE_TOKEN=t intake_import --tenants "acme" "$V4" "$T4")
  printf '    %s\n' "${out//$'\n'/$'\n'    }"
  grep -q "3 copied, 0 already present, 2 skipped" <<< "$out" || fail "tenant pack counts: $out"
  grep -q "skipped  pack mystery: unknown pack kind public" <<< "$out" || fail "unknown kind not skipped: $out"
  for p in hub spoke-base tenants/acme; do grep -q "copied   pack $p " <<< "$out" || fail "$p not copied: $out"; done
  ! grep -q "tenant-a-energy\|mystery" "$store/log" || fail "a skipped pack was copied: $(cat "$store/log")"
  [ ! -e "$store/$(f "$T4/axle/packs/tenants/tenant-a-energy@$(dg 24)")" ] || fail "the other tenant's pack is in the target"
  # shellcheck disable=SC2015  # third command runs when the && chain is false, including a failing middle command
  grep -qx "  tenants/acme:" "$pins" && grep -qx "  spoke-base:" "$pins" || fail "own packs not pinned: $(cat "$pins")"
  ! grep -q "tenant-a-energy\|mystery" "$pins" || fail "a skipped pack was pinned: $(cat "$pins")"
  [ "$(jq -r '[.packs[].name] | join(" ")' "$work/curl/body.json")" = "hub spoke-base tenants/acme" ] || fail "intake packs: $(jq -c .packs "$work/curl/body.json")"
  out=$(run_import "$V4" "$TARGET/no-tenants")
  grep -q "2 copied, 0 already present, 3 skipped" <<< "$out" || fail "without --tenants: $out"
  grep -q "skipped  pack tenants/acme: tenant pack of acme, not a tenant of this installation (--tenants: none)" <<< "$out" || fail "no --tenants skip line: $out"
  out=$(run_import --tenants "acme, tenant-a-energy" "$V4" "$TARGET/both")
  grep -q "4 copied, 0 already present, 1 skipped" <<< "$out" || fail "two declared tenants: $out"
  ! run_import --tenants "Acme" "$V4" "$T4" > "$work/err" 2>&1 || fail "bad slug accepted"
  grep -q "Acme is not a tenant slug" "$work/err" || fail "bad slug message: $(cat "$work/err")"
  ok "tenant packs: shared and declared tenants' packs imported; another tenant's pack and an unknown kind skipped, not copied, pinned or posted"

  # 3c2. Customer-qualified tenant packs: two customers may share a spoke slug.
  # --customer selects tenants/<customer>/<slug>; without --customer the slug-only
  # layout stays in force and a customer-qualified pack is not copied.
  V5=0.0.0-dev.20261028130000
  jq -n --arg r "$DIST" --arg v "$V5" --arg h "$(dg 21)" --arg s "$(dg 22)" \
    --arg a "$(dg 26)" --arg b "$(dg 27)" --arg l "$(dg 28)" '{
    schemaVersion: 1, version: $v, commit: ("1" * 40), registry: $r, images: [], charts: [],
    packs: [{name: "hub", version: "0.3.30", repository: "\($r)/packs/hub", digest: $h, kind: "shared"},
            {name: "spoke-base", version: "0.4.45", repository: "\($r)/packs/spoke-base", digest: $s, kind: "shared"},
            {name: "tenants/tenant-a/operations", version: "0.2.0", repository: "\($r)/packs/tenants/tenant-a/operations", digest: $a, kind: "tenant", tenant: "operations", customer: "tenant-a"},
            {name: "tenants/tenant-b/operations", version: "0.2.0", repository: "\($r)/packs/tenants/tenant-b/operations", digest: $b, kind: "tenant", tenant: "operations", customer: "tenant-b"},
            {name: "tenants/operations", version: "0.1.0", repository: "\($r)/packs/tenants/operations", digest: $l, kind: "tenant", tenant: "operations"}]}' > "$store/$(f "$DIST/releases@$(dg 29)").json"
  put "$DIST/releases:$V5" "$(dg 29)"; put "$DIST/releases@$(dg 29)" "$(dg 29)"
  for e in hub:21 spoke-base:22 tenants/tenant-a/operations:26 tenants/tenant-b/operations:27 tenants/operations:28; do
    put "$DIST/packs/${e%:*}@$(dg "${e##*:}")" "$(dg "${e##*:}")"
  done
  : > "$store/log"
  out=$(run_import --customer tenant-a --tenants operations "$V5" "$TARGET/cust-a")
  grep -q "copied   pack tenants/tenant-a/operations " <<< "$out" || fail "customer tenant-a pack not copied: $out"
  ! grep -q "tenants/tenant-b/operations" "$store/log" || fail "the other customer's pack was copied: $(cat "$store/log")"
  ! grep -q "copied   pack tenants/operations " <<< "$out" || fail "legacy pack copied while a customer-qualified pack exists: $out"
  grep -qx "  tenants/tenant-a/operations:" "$pins" || fail "customer pack not pinned: $(cat "$pins")"
  ! grep -q "tenants/tenant-b/operations\|tenants/operations:" "$pins" || fail "a skipped pack was pinned: $(cat "$pins")"
  : > "$store/log"
  out=$(run_import --customer tenant-b --tenants operations "$V5" "$TARGET/cust-b")
  grep -q "copied   pack tenants/tenant-b/operations " <<< "$out" || fail "customer tenant-b pack not copied: $out"
  ! grep -q "tenants/tenant-a/operations" "$store/log" || fail "tenant-a pack reached tenant-b: $(cat "$store/log")"
  : > "$store/log"
  out=$(run_import --tenants operations "$V5" "$TARGET/legacy-ops")
  grep -q "copied   pack tenants/operations " <<< "$out" || fail "legacy slug-only pack not copied without --customer: $out"
  ! grep -q "tenants/tenant-a/operations\|tenants/tenant-b/operations" "$store/log" || fail "customer-qualified pack copied without --customer: $(cat "$store/log")"
  # Customer set, unbound legacy pack: skip it rather than guessing the owner.
  V6=0.0.0-dev.20261028140000
  jq -n --arg r "$DIST" --arg v "$V6" --arg h "$(dg 21)" --arg l "$(dg 28)" '{
    schemaVersion: 1, version: $v, commit: ("1" * 40), registry: $r, images: [], charts: [],
    packs: [{name: "hub", version: "0.3.30", repository: "\($r)/packs/hub", digest: $h, kind: "shared"},
            {name: "tenants/operations", version: "0.1.0", repository: "\($r)/packs/tenants/operations", digest: $l, kind: "tenant", tenant: "operations"}]}' > "$store/$(f "$DIST/releases@$(dg 30)").json"
  put "$DIST/releases:$V6" "$(dg 30)"; put "$DIST/releases@$(dg 30)" "$(dg 30)"
  out=$(run_import --customer tenant-a --tenants operations "$V6" "$TARGET/mixed-legacy")
  ! grep -q "copied   pack tenants/operations " <<< "$out" || fail "unbound legacy pack copied for a customer fleet: $out"
  grep -q "skipped  pack tenants/operations:" <<< "$out" || fail "unbound legacy pack not skipped: $out"
  # Explicit binding on the manifest lets the same customer take the legacy pack.
  V7=0.0.0-dev.20261028150000
  jq -n --arg r "$DIST" --arg v "$V7" --arg h "$(dg 21)" --arg l "$(dg 28)" '{
    schemaVersion: 1, version: $v, commit: ("1" * 40), registry: $r, images: [], charts: [],
    packs: [{name: "hub", version: "0.3.30", repository: "\($r)/packs/hub", digest: $h, kind: "shared"},
            {name: "tenants/operations", version: "0.1.0", repository: "\($r)/packs/tenants/operations", digest: $l, kind: "tenant", tenant: "operations", customer: "tenant-a"}]}' > "$store/$(f "$DIST/releases@$(dg 31)").json"
  put "$DIST/releases:$V7" "$(dg 31)"; put "$DIST/releases@$(dg 31)" "$(dg 31)"
  out=$(run_import --customer tenant-a --tenants operations "$V7" "$TARGET/bound-legacy")
  grep -q "copied   pack tenants/operations " <<< "$out" || fail "manifest-bound legacy pack not copied: $out"
  grep -qx "    customer: tenant-a" "$pins" || fail "bound legacy customer not pinned: $(cat "$pins")"
  out=$(run_import --customer tenant-a --tenants operations --legacy-packs operations "$V6" "$TARGET/allow-legacy")
  grep -q "copied   pack tenants/operations " <<< "$out" || fail "allowlisted legacy pack not copied: $out"
  ! run_import --customer "Tenant-A" --tenants operations "$V5" "$TARGET/cust-a" > "$work/err" 2>&1 || fail "bad customer accepted"
  grep -q "Tenant-A is not a customer id" "$work/err" || fail "bad customer message: $(cat "$work/err")"
  ok "customer-qualified tenant packs: each customer gets only its own pack; legacy slug-only keys still resolve"
fi

# 3d. Split Artifact Registry layout (e.g. GCP axle-images + axle-charts via --no-axle-suffix + --charts-registry).
gcp_base="$TARGET/example-proj"
gcp_images="$gcp_base/axle-images"
gcp_charts="$gcp_base/axle-charts"
out=$(AXLE_INTAKE_TOKEN=gcp-token intake_import --no-axle-suffix --charts-registry "$gcp_charts" "$V2" "$gcp_images")
grep -q "4 copied, 0 already present" <<< "$out" || fail "split-registry copy counts: $out"
grep -qx "  registry: $gcp_charts" "$pins" || fail "split-registry pins axle.registry: $(cat "$pins")"
grep -qx "  gateway: $gcp_images/gateway@$G2" "$pins" || fail "split-registry pins images.gateway: $(cat "$pins")"
grep -qx "  sidecar: $gcp_images/sidecar@$S1" "$pins" || fail "split-registry pins images.sidecar: $(cat "$pins")"
b="$work/curl/body.json"
[ "$(jq -r .registry "$b")" = "$gcp_base" ] || fail "split-registry intake registry: $(jq -r .registry "$b")"
[ "$(jq -r .import.registry "$b")" = "$gcp_base" ] || fail "split-registry import.registry: $(jq -r .import.registry "$b")"
[ "$(jq -r '.images[] | select(.name == "gateway") | .repository' "$b")" = "$gcp_images/gateway" ] || fail "split-registry intake image repo"
[ "$(jq -r '.charts[] | select(.name == "axle-spoke") | .repository' "$b")" = "$gcp_charts/axle-spoke" ] || fail "split-registry intake chart repo: $(jq -c .charts "$b")"
! run_import --charts-registry "no-slash-host" "$V2" "$gcp_images" > "$work/err" 2>&1 || fail "charts-registry without path accepted"
grep -q -- "--charts-registry must be <host>/<path>" "$work/err" || fail "charts-registry error: $(cat "$work/err")"
ok "split Artifact Registry (--no-axle-suffix + --charts-registry): images, charts, pins, and intake rewritten cleanly"

# 4. Refusals: wrong key; an artifact signed by another key; an unsigned manifest.
! KEY="$work/rogue.pub" run_import "$V2" "$TARGET/other" > "$work/err" 2>&1 || fail "wrong key accepted"
grep -q "does not verify" "$work/err" || fail "wrong key message: $(cat "$work/err")"
if [ "$mode" = real ]; then
  mkdir -p "$work/frag"; image intruder three "$work/rogue.key" > /dev/null; publish "$V3"
  ! run_import "$V3" "$TARGET" > "$work/err" 2>&1 || fail "artifact signed by another key accepted"
  grep -q "intruder" "$work/err" || fail "intruder message: $(cat "$work/err")"
  (cd "$work/m2" && oras push --plain-http "$DIST/releases:v9.9.9" --artifact-type application/vnd.axle.release.v1+json "release.json:application/vnd.axle.release.v1+json" > /dev/null)
else
  echo "$S1" >> "$store/bad"
  ! run_import "$V2" "$TARGET/third" > "$work/err" 2>&1 || fail "artifact failing verification accepted"
  grep -q "sidecar" "$work/err" || fail "bad artifact message: $(cat "$work/err")"
  put "$DIST/releases:v9.9.9" "$(dg 8)"; put "$DIST/releases@$(dg 8)" "$(dg 8)"; echo "sha256:$(printf %064d 8)" >> "$store/bad"
fi
! run_import v9.9.9 "$TARGET" > "$work/err" 2>&1 || fail "unsigned manifest accepted"
grep -q "release manifest .* does not verify" "$work/err" || fail "unsigned manifest message: $(cat "$work/err")"
ok "refused: wrong key, an artifact signed by another key, an unsigned manifest"
echo "PASS: import-release ($mode mode)"
