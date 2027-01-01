#!/usr/bin/env bash
# Install the pinned lint tools into .tools/. Safe to re-run: a matching
# install is left in place. Versions live in ci/lint-versions.env.
# Each downloaded asset is checked against ci/lint-tool-checksums.env
# before it is unpacked or installed. A missing or mismatched checksum
# fails closed.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
# shellcheck disable=SC1091
source "$ROOT/ci/lint-versions.env"
# shellcheck disable=SC1091
source "$ROOT/ci/lint-tool-checksums.env"

BIN="$ROOT/.tools/bin"
PY="$ROOT/.tools/py"
STAMP="$ROOT/.tools/installed-versions"
mkdir -p "$BIN" "$PY"

export PATH="$BIN:$PATH"
export PYTHONPATH="$PY${PYTHONPATH:+:$PYTHONPATH}"

stamp_body=$(grep -E '^[A-Z0-9_]+=' "$ROOT/ci/lint-versions.env")

python_ok() {
  python3 - <<'PY'
import os, sys
sys.path.insert(0, os.environ["PYTHONPATH"].split(":")[0])
import jsonschema, yaml, yamllint
raise SystemExit(0 if yamllint.__version__ == os.environ["YAMLLINT_VERSION"] else 1)
PY
}

tools_ok() {
  [[ -f $STAMP ]] || return 1
  [[ $(cat "$STAMP") == "$stamp_body" ]] || return 1
  [[ -x $BIN/ruff && -x $BIN/biome && -x $BIN/shellcheck && -x $BIN/actionlint && -x $BIN/tflint ]] || return 1
  # Capture version text, then search it. A pipe into `grep -q` under pipefail
  # fails when grep exits early and the tool is killed with SIGPIPE.
  local out
  out=$("$BIN/ruff" version 2>&1 || true)
  grep -F -q "$RUFF_VERSION" <<<"$out" || { echo "lint-tools: ruff: $out" >&2; return 1; }
  out=$("$BIN/biome" --version 2>&1 || true)
  grep -F -q "$BIOME_VERSION" <<<"$out" || { echo "lint-tools: biome: $out" >&2; return 1; }
  out=$("$BIN/shellcheck" --version 2>&1 || true)
  grep -F -q "$SHELLCHECK_VERSION" <<<"$out" || { echo "lint-tools: shellcheck: $out" >&2; return 1; }
  out=$("$BIN/actionlint" -version 2>&1 || true)
  grep -F -q "$ACTIONLINT_VERSION" <<<"$out" || { echo "lint-tools: actionlint: $out" >&2; return 1; }
  out=$("$BIN/tflint" --version 2>&1 || true)
  grep -F -q "$TFLINT_VERSION" <<<"$out" || { echo "lint-tools: tflint: $out" >&2; return 1; }
  grep -F -q "$TFLINT_RULESET_TERRAFORM_VERSION" <<<"$out" || { echo "lint-tools: tflint ruleset: $out" >&2; return 1; }
  YAMLLINT_VERSION="$YAMLLINT_VERSION" python_ok || { echo "lint-tools: yamllint ${YAMLLINT_VERSION} did not import" >&2; return 1; }
}

# tflint reads GITHUB_TOKEN for the ruleset release lookup. Pass it through
# when set, and do not print it. An unset token stays unset so a local run
# without one remains unauthenticated. LINT_TOOLS_INIT_BACKOFF is the retry
# delay in seconds per attempt (default 2); tests set it to 0.
init_tflint() {
  local config=$1
  local attempt init_ok=0
  local backoff=${LINT_TOOLS_INIT_BACKOFF:-2}
  echo "lint-tools: tflint --init (ruleset ${TFLINT_RULESET_TERRAFORM_VERSION})"
  for attempt in 1 2 3 4 5; do
    if [[ -n ${GITHUB_TOKEN:-} ]]; then
      if GITHUB_TOKEN="$GITHUB_TOKEN" tflint --init --config "$config"; then
        init_ok=1
        break
      fi
    else
      if env -u GITHUB_TOKEN tflint --init --config "$config"; then
        init_ok=1
        break
      fi
    fi
    echo "lint-tools: tflint --init failed (attempt ${attempt}); retrying" >&2
    sleep $((attempt * backoff))
  done
  if [[ $init_ok -ne 1 ]]; then
    echo "lint-tools: tflint --init failed" >&2
    return 1
  fi
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{ print $1 }'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{ print $1 }'
  else
    echo "lint-tools: sha256sum or shasum is required" >&2
    exit 1
  fi
}

verify_sha256() {
  local file=$1 expected=$2
  local actual
  if [[ -z $expected ]]; then
    echo "lint-tools: missing checksum for $(basename "$file")" >&2
    return 1
  fi
  actual=$(sha256_file "$file")
  if [[ $actual != "$expected" ]]; then
    echo "lint-tools: checksum mismatch for $(basename "$file"): got ${actual}, expected ${expected}" >&2
    return 1
  fi
}

# Unit tests source this file and call init_tflint. A direct run installs.
if [[ ${LINT_TOOLS_SOURCE_ONLY:-} == 1 ]]; then
  if [[ ${BASH_SOURCE[0]} != "$0" ]]; then
    return 0
  fi
  exit 0
fi

if tools_ok; then
  exit 0
fi

os=$(uname -s)
machine=$(uname -m)
case "$os:$machine" in
  Linux:x86_64)
    ruff_asset="ruff-x86_64-unknown-linux-gnu.tar.gz"
    shell_asset="shellcheck-v${SHELLCHECK_VERSION}.linux.x86_64.tar.gz"
    action_asset="actionlint_${ACTIONLINT_VERSION}_linux_amd64.tar.gz"
    tflint_asset="tflint_linux_amd64.zip"
    biome_asset="biome-linux-x64"
    ruff_sha256=$RUFF_SHA256_LINUX_X86_64
    biome_sha256=$BIOME_SHA256_LINUX_X86_64
    shell_sha256=$SHELLCHECK_SHA256_LINUX_X86_64
    action_sha256=$ACTIONLINT_SHA256_LINUX_X86_64
    tflint_sha256=$TFLINT_SHA256_LINUX_X86_64
    ;;
  Linux:aarch64)
    ruff_asset="ruff-aarch64-unknown-linux-gnu.tar.gz"
    shell_asset="shellcheck-v${SHELLCHECK_VERSION}.linux.aarch64.tar.xz"
    action_asset="actionlint_${ACTIONLINT_VERSION}_linux_arm64.tar.gz"
    tflint_asset="tflint_linux_arm64.zip"
    biome_asset="biome-linux-arm64"
    ruff_sha256=$RUFF_SHA256_LINUX_AARCH64
    biome_sha256=$BIOME_SHA256_LINUX_AARCH64
    shell_sha256=$SHELLCHECK_SHA256_LINUX_AARCH64
    action_sha256=$ACTIONLINT_SHA256_LINUX_AARCH64
    tflint_sha256=$TFLINT_SHA256_LINUX_AARCH64
    ;;
  Darwin:arm64)
    ruff_asset="ruff-aarch64-apple-darwin.tar.gz"
    shell_asset="shellcheck-v${SHELLCHECK_VERSION}.darwin.aarch64.tar.gz"
    action_asset="actionlint_${ACTIONLINT_VERSION}_darwin_arm64.tar.gz"
    tflint_asset="tflint_darwin_arm64.zip"
    biome_asset="biome-darwin-arm64"
    ruff_sha256=$RUFF_SHA256_DARWIN_ARM64
    biome_sha256=$BIOME_SHA256_DARWIN_ARM64
    shell_sha256=$SHELLCHECK_SHA256_DARWIN_ARM64
    action_sha256=$ACTIONLINT_SHA256_DARWIN_ARM64
    tflint_sha256=$TFLINT_SHA256_DARWIN_ARM64
    ;;
  Darwin:x86_64)
    ruff_asset="ruff-x86_64-apple-darwin.tar.gz"
    shell_asset="shellcheck-v${SHELLCHECK_VERSION}.darwin.x86_64.tar.gz"
    action_asset="actionlint_${ACTIONLINT_VERSION}_darwin_amd64.tar.gz"
    tflint_asset="tflint_darwin_amd64.zip"
    biome_asset="biome-darwin-x64"
    ruff_sha256=$RUFF_SHA256_DARWIN_X86_64
    biome_sha256=$BIOME_SHA256_DARWIN_X86_64
    shell_sha256=$SHELLCHECK_SHA256_DARWIN_X86_64
    action_sha256=$ACTIONLINT_SHA256_DARWIN_X86_64
    tflint_sha256=$TFLINT_SHA256_DARWIN_X86_64
    ;;
  *)
    echo "lint-tools: unsupported platform $os $machine" >&2
    exit 1
    ;;
esac

tmp=$(mktemp -d)
cleanup() { rm -rf "$tmp"; }
trap cleanup EXIT

fetch() {
  local url=$1 dest=$2 expected=$3
  curl -fsSL --retry 3 --retry-delay 2 -o "$dest" "$url"
  verify_sha256 "$dest" "$expected"
}

install_from_archive() {
  local archive=$1 name=$2
  local extract="$tmp/extract-$name"
  mkdir -p "$extract"
  case $archive in
    *.tar.gz) tar -xzf "$archive" -C "$extract" ;;
    *.tar.xz) tar -xJf "$archive" -C "$extract" ;;
    *.zip) unzip -q -o "$archive" -d "$extract" ;;
    *)
      echo "lint-tools: unknown archive $archive" >&2
      exit 1
      ;;
  esac
  local found
  found=$(find "$extract" -type f -name "$name" | head -n 1)
  if [[ -z $found ]]; then
    echo "lint-tools: $name not found in $archive" >&2
    exit 1
  fi
  install -m 0755 "$found" "$BIN/$name"
}

echo "lint-tools: installing ruff ${RUFF_VERSION}"
fetch "https://github.com/astral-sh/ruff/releases/download/${RUFF_VERSION}/${ruff_asset}" "$tmp/ruff.tar.gz" "$ruff_sha256"
install_from_archive "$tmp/ruff.tar.gz" ruff

echo "lint-tools: installing biome ${BIOME_VERSION}"
fetch "https://github.com/biomejs/biome/releases/download/@biomejs/biome@${BIOME_VERSION}/${biome_asset}" "$tmp/biome" "$biome_sha256"
install -m 0755 "$tmp/biome" "$BIN/biome"

echo "lint-tools: installing shellcheck ${SHELLCHECK_VERSION}"
fetch "https://github.com/koalaman/shellcheck/releases/download/v${SHELLCHECK_VERSION}/${shell_asset}" "$tmp/$shell_asset" "$shell_sha256"
install_from_archive "$tmp/$shell_asset" shellcheck

echo "lint-tools: installing actionlint ${ACTIONLINT_VERSION}"
fetch "https://github.com/rhysd/actionlint/releases/download/v${ACTIONLINT_VERSION}/${action_asset}" "$tmp/actionlint.tar.gz" "$action_sha256"
install_from_archive "$tmp/actionlint.tar.gz" actionlint

echo "lint-tools: installing tflint ${TFLINT_VERSION}"
fetch "https://github.com/terraform-linters/tflint/releases/download/v${TFLINT_VERSION}/${tflint_asset}" "$tmp/tflint.zip" "$tflint_sha256"
install_from_archive "$tmp/tflint.zip" tflint

echo "lint-tools: installing yamllint ${YAMLLINT_VERSION} and doc-lint libraries"
python3 -m pip install --disable-pip-version-check --no-cache-dir --target "$PY" \
  "yamllint==${YAMLLINT_VERSION}" \
  "pyyaml>=6,<7" \
  "jsonschema>=4.18,<5"

# The ruleset checksum is a GitHub release asset. That CDN answers 618 when the
# download blips, and tflint does not retry. This step is not report-only.
init_tflint "$ROOT/terraform/.tflint.hcl"

printf '%s\n' "$stamp_body" >"$STAMP"
if ! tools_ok; then
  echo "lint-tools: installed tools did not match ci/lint-versions.env" >&2
  exit 1
fi
echo "lint-tools: ready"
