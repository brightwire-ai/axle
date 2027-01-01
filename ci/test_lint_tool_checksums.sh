#!/usr/bin/env bash
# Checksum pins exist for every lint tool and platform, and a mismatch fails closed.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
CHECKSUMS="$ROOT/ci/lint-tool-checksums.env"
SCRIPT="$ROOT/ci/lint-tools.sh"

fail() {
  echo "test_lint_tool_checksums: $*" >&2
  exit 1
}

[[ -f $CHECKSUMS ]] || fail "missing $CHECKSUMS"

# shellcheck disable=SC1090
source "$CHECKSUMS"

platforms=(LINUX_X86_64 LINUX_AARCH64 DARWIN_ARM64 DARWIN_X86_64)
tools=(RUFF BIOME SHELLCHECK ACTIONLINT TFLINT)
for tool in "${tools[@]}"; do
  for platform in "${platforms[@]}"; do
    var="${tool}_SHA256_${platform}"
    value=${!var:-}
    [[ $value =~ ^[0-9a-f]{64}$ ]] || fail "$var is missing or not a SHA-256"
  done
done

# The pattern is literal source text from lint-tools.sh.
# shellcheck disable=SC2016
grep -F -q 'verify_sha256 "$dest" "$expected"' "$SCRIPT" \
  || fail "lint-tools.sh does not verify downloads"
grep -F -q 'ci/lint-tool-checksums.env' "$SCRIPT" \
  || fail "lint-tools.sh does not load checksum pins"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
printf 'payload\n' >"$tmp/asset"
good=$(sha256sum "$tmp/asset" | awk '{ print $1 }')

export LINT_TOOLS_SOURCE_ONLY=1
# shellcheck disable=SC1090,SC1091
source "$SCRIPT"

verify_sha256 "$tmp/asset" "$good"

set +e
mismatch_out=$(verify_sha256 "$tmp/asset" "0000000000000000000000000000000000000000000000000000000000000000" 2>&1)
mismatch_rc=$?
empty_out=$(verify_sha256 "$tmp/asset" "" 2>&1)
empty_rc=$?
set -e
[[ $mismatch_rc -ne 0 ]] || fail "checksum mismatch was accepted"
grep -Fq 'checksum mismatch' <<<"$mismatch_out" || fail "mismatch error was not clear: $mismatch_out"
[[ $empty_rc -ne 0 ]] || fail "missing checksum was accepted"
grep -Fq 'missing checksum' <<<"$empty_out" || fail "missing checksum error was not clear: $empty_out"

echo "test_lint_tool_checksums: ok"
