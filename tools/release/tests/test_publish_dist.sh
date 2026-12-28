#!/usr/bin/env bash
# The publish job must not pull a built image back out of the source registry (#2173).
# push_local_dist.sh writes the SBOM from the local docker image and pushes that image.
# This test stops the source registry before that step. A pull would fail. The destination
# digest must still equal the digest the source push reported.
#
# Needs docker, crane, curl, openssl, python3, and sudo (to trust the test registry's
# certificate in /etc/docker/certs.d, which the daemon reads without a restart). syft v1.55.0
# (the version build-images.yml pins) is downloaded into the work directory. Without docker the
# workflow contract still runs and the registry proof is skipped.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
script="$root/.github/scripts/push_local_dist.sh"
wf="$root/.github/workflows/build-images.yml"
work=$(mktemp -d)
src_cid="" dst_cid=""
cert_dirs=()
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok - $*"; }
as_root() { if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo -n "$@"; fi; }
cleanup() {
  [ -n "$src_cid" ] && docker rm -f "$src_cid" >/dev/null 2>&1 || true
  [ -n "$dst_cid" ] && docker rm -f "$dst_cid" >/dev/null 2>&1 || true
  local d
  if [ "${#cert_dirs[@]}" -gt 0 ]; then
    for d in "${cert_dirs[@]}"; do as_root rm -rf "$d" || true; done
  fi
  rm -rf "$work"
}
trap cleanup EXIT

contract() {
  python3 - "$wf" "$script" <<'PY'
import pathlib, sys
wf, script = map(pathlib.Path, sys.argv[1:])
lines = []
for line in wf.read_text(encoding="utf-8").splitlines():
    if line.lstrip().startswith("#"):
        continue
    lines.append(line)
body = "\n".join(lines)
bad = []
if "crane copy" in body:
    bad.append("publish workflow still runs crane copy")
if 'syft scan "registry:' in body or "syft scan 'registry:" in body:
    bad.append("publish workflow still scans a registry image")
if "push_local_dist.sh" not in body:
    bad.append("publish workflow does not call push_local_dist.sh")
if 'crane digest "$dst:$TAG"' not in body:
    bad.append("digest equality check is gone")
if "release_manifest.py image" not in body:
    bad.append("release manifest invocation is gone")
if "CRANE_INSECURE" in body:
    bad.append("workflow sets CRANE_INSECURE")
for needle in (
    'bash .github/scripts/cosign_retry.sh attest --yes --key "$KEY" --type spdxjson --predicate "$RUNNER_TEMP/sbom.spdx.json" "$src"',
    'bash .github/scripts/cosign_retry.sh sign --yes --key "$KEY"',
    'bash .github/scripts/cosign_retry.sh attest --yes --key "$KEY" --type slsaprovenance1 --predicate "$RUNNER_TEMP/provenance-dist.json" "$dst@$DIGEST"',
    'bash .github/scripts/cosign_retry.sh attest --yes --key "$KEY" --type spdxjson --predicate "$RUNNER_TEMP/sbom.spdx.json" "$dst@$DIGEST"',
    'bash .github/scripts/sigstore_refs.sh "$dst@$DIGEST"',
):
    if needle not in body:
        bad.append("missing unchanged step: " + needle)
text = script.read_text(encoding="utf-8")
if 'scan "docker:' not in text:
    bad.append("script does not scan docker:")
if "registry:" in text:
    bad.append("script names a registry scan source")
if bad:
    print("\n".join(bad), file=sys.stderr)
    sys.exit(1)
PY
  ok "workflow keeps the digest check, signing, and release manifest, and does not pull"
}

contract

for t in docker crane curl openssl python3; do
  command -v "$t" >/dev/null || { echo "SKIP: $t not installed; registry proof not exercised"; exit 0; }
done
docker info >/dev/null 2>&1 || { echo "SKIP: docker is not running; registry proof not exercised"; exit 0; }
as_root true || fail "sudo is required to install the test registry certificate"

syft_sha=bb65249542db5fedeeb4d3f9b018b75e7264dbfbbb10486f044581a92f90490d
curl -fsSL -o "$work/syft.tgz" https://github.com/anchore/syft/releases/download/v1.55.0/syft_1.55.0_linux_amd64.tar.gz
echo "$syft_sha  $work/syft.tgz" | sha256sum -c -
mkdir -p "$work/bin"
tar -xzf "$work/syft.tgz" -C "$work/bin" syft
mv "$work/bin/syft" "$work/bin/syft-real"
cat > "$work/bin/syft" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$SYFT_ARGS"
exec "$SYFT_REAL" "$@"
EOF
chmod +x "$work/bin/syft"
export SYFT="$work/bin/syft" SYFT_ARGS="$work/syft.args" SYFT_REAL="$work/bin/syft-real" CRANE_INSECURE=1

openssl req -x509 -newkey rsa:2048 -keyout "$work/key.pem" -out "$work/cert.pem" -days 1 -nodes \
  -subj /CN=localhost -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" >/dev/null 2>&1
chmod 644 "$work/key.pem" "$work/cert.pem"
start_reg() {
  docker run -d --rm -p "127.0.0.1::5000" \
    -v "$work:/certs:ro" \
    -e REGISTRY_HTTP_TLS_CERTIFICATE=/certs/cert.pem \
    -e REGISTRY_HTTP_TLS_KEY=/certs/key.pem \
    registry:2
}
src_cid=$(start_reg)
dst_cid=$(start_reg)
src_port=$(docker port "$src_cid" 5000/tcp | sed -nE 's/^127\.0\.0\.1:([0-9]+)$/\1/p')
dst_port=$(docker port "$dst_cid" 5000/tcp | sed -nE 's/^127\.0\.0\.1:([0-9]+)$/\1/p')
[[ "$src_port" =~ ^[0-9]+$ && "$dst_port" =~ ^[0-9]+$ ]] || fail "registry host port was not allocated"
for p in "$src_port" "$dst_port"; do
  dir="/etc/docker/certs.d/127.0.0.1:$p"
  cert_dirs+=("$dir")
  as_root mkdir -p "$dir"
  as_root cp "$work/cert.pem" "$dir/ca.crt"
  for _ in $(seq 50); do curl -fsS -k "https://127.0.0.1:$p/v2/" >/dev/null 2>&1 && break; sleep 0.2; done
  curl -fsS -k "https://127.0.0.1:$p/v2/" >/dev/null || fail "registry on $p did not answer"
done

mkdir -p "$work/ctx"
echo hello > "$work/ctx/hello"
printf 'FROM scratch\nCOPY hello /hello\n' > "$work/ctx/Dockerfile"
docker build -t "axle-build/example:ci" "$work/ctx" >&2
src_ref="127.0.0.1:$src_port/src/axle-images/example"
dst_repo="127.0.0.1:$dst_port/dist/axle/example"
tag="dev-aaaaaaa"
docker tag "axle-build/example:ci" "$src_ref:$tag"
docker push "$src_ref:$tag" >&2
digest=$(crane digest --insecure "$src_ref:$tag")
[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "source digest $digest"
# The image is local. Stop the source so any pull fails the step.
docker stop "$src_cid" >/dev/null
src_cid=""

: > "$work/syft.args"
out=$(LOCAL="$src_ref:$tag" DST="$dst_repo" TAG="$tag" DIGEST="$digest" SBOM="$work/sbom.json" \
  bash "$script") || fail "push_local_dist failed with the source registry stopped"
printf '%s\n' "$out" | grep -q '^AXLE_REGISTRY_FULL_IMAGE_PULLS=0 ' || fail "missing pull marker: $out"
grep -q "docker:$src_ref:$tag" "$work/syft.args" || fail "syft args: $(cat "$work/syft.args")"
if grep -q 'registry:' "$work/syft.args"; then fail "syft scanned a registry: $(cat "$work/syft.args")"; fi
got=$(crane digest --insecure "$dst_repo:$tag")
[ "$got" = "$digest" ] || fail "destination digest $got != $digest"
python3 - "$work/sbom.json" <<'PY'
import json, sys
doc = json.load(open(sys.argv[1], encoding="utf-8"))
assert doc["spdxVersion"].startswith("SPDX-"), doc.get("spdxVersion")
assert doc.get("packages"), "SBOM has no packages"
PY
ok "source registry stopped: local SBOM, destination digest matches, no registry scan"

: > "$work/syft.args"
if LOCAL="$src_ref:$tag" DST="$dst_repo" TAG="dev-mismatch" DIGEST="sha256:$(printf '0%.0s' {1..64})" SBOM="$work/sbom-bad.json" \
  bash "$script" >/dev/null 2>"$work/mismatch.err"; then
  fail "a wrong digest was accepted"
fi
grep -q 'expected' "$work/mismatch.err" || fail "mismatch error did not name the expected digest: $(cat "$work/mismatch.err")"
ok "digest mismatch fails closed"

if LOCAL="axle-build/missing:ci" DST="$dst_repo" TAG="dev-missing" DIGEST="$digest" SBOM="$work/sbom-missing.json" \
  bash "$script" >/dev/null 2>"$work/missing.err"; then
  fail "a missing local image was accepted"
fi
grep -q 'not in the docker daemon' "$work/missing.err" || fail "missing-image error: $(cat "$work/missing.err")"
if crane digest --insecure "$dst_repo:dev-missing" >/dev/null 2>&1; then fail "missing image was pushed"; fi
ok "missing local image is not pushed"

echo "PASS: publish dist"
