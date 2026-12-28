#!/usr/bin/env bash
# Export one commit as a single-commit snapshot with no history.
#
# Usage: tools/oss/export-snapshot.sh <commit> <out-dir>
#
# Run it from a checkout of the source repository. The snapshot is a new
# repository at <out-dir> with one commit and no remote. A manifest is written
# beside it at <out-dir>.manifest.json and is not part of that commit.
# SCRUB_DENYLIST must be set. The script does not push and does not create a
# remote repository.
set -euo pipefail

unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE

here=$(cd "$(dirname "$0")" && pwd)
plan="$here/export_plan.py"
scan="$here/scan.sh"

if [[ $# -ne 2 ]]; then
  echo "usage: tools/oss/export-snapshot.sh <commit> <out-dir>" >&2
  exit 2
fi

commit_arg=$1
out_arg=$2

python3 "$plan" denylist

prefixes="$here/exclude-prefixes.txt"
if [[ ! -f $scan || ! -f $plan ]]; then
  echo "tools/oss/scan.sh is missing" >&2
  exit 2
fi
if [[ ! -f $prefixes ]]; then
  echo "tools/oss/exclude-prefixes.txt is missing" >&2
  exit 2
fi

root=$(git rev-parse --show-toplevel)
sha=$(git -C "$root" rev-parse --verify "${commit_arg}^{commit}")
out_abs=$(python3 -c 'import os, sys; print(os.path.abspath(sys.argv[1]))' "$out_arg")
manifest="${out_abs}.manifest.json"

if [[ -z $out_abs || $out_abs == / ]]; then
  echo "out directory is not a safe path" >&2
  exit 2
fi
if [[ -e $out_abs || -L $out_abs ]]; then
  echo "out directory already exists" >&2
  exit 2
fi
if [[ -e $manifest || -L $manifest ]]; then
  echo "manifest already exists" >&2
  exit 2
fi
if ! python3 "$plan" outside --root "$root" --out "$out_abs"; then
  echo "out directory is inside the source repository" >&2
  exit 2
fi

work=$(mktemp -d)
keep=0
cleanup() {
  local rc=$?
  if [[ $keep -ne 1 && -f $work/created ]]; then
    rm -rf -- "$out_abs" "$manifest" || true
  fi
  rm -rf -- "$work"
  exit "$rc"
}
trap cleanup EXIT

# Classify before extracting. A missing or unsafe scrub file exits without
# writing the source tree into the work directory.
if ! git -C "$root" cat-file -e "${sha}:oss/SCRUB.md" 2>/dev/null; then
  echo "oss/SCRUB.md is missing at ${sha}" >&2
  exit 2
fi
git -C "$root" show "${sha}:oss/SCRUB.md" >"$work/scrub.md"
git -C "$root" ls-tree -r -z --name-only "$sha" >"$work/source.z"
python3 "$plan" exclusions \
  --scrub "$work/scrub.md" \
  --source "$work/source.z" \
  --prefixes "$prefixes" \
  --output "$work/excluded.tsv"

tree=$work/tree
mkdir -p "$tree"
git -C "$root" archive --format=tar "$sha" | tar -C "$tree" -xf -
python3 "$plan" remove --root "$tree" --exclusions "$work/excluded.tsv"

mkdir -p "$work/template" "$work/hooks"
: >"$work/gitconfig"
: >"$work/exclude"
git -C "$tree" init -q -b main --template="$work/template"
git -C "$tree" config core.hooksPath "$work/hooks"
git -C "$tree" config core.excludesFile "$work/exclude"
git -C "$tree" config user.name "Axle snapshot"
git -C "$tree" config user.email "snapshot@example.com"
git -C "$tree" config commit.gpgsign false
git -C "$tree" add -A
if git -C "$tree" diff --cached --quiet; then
  echo "snapshot tree is empty" >&2
  exit 2
fi
git -C "$tree" commit -q -m "Snapshot of ${sha}"

if git -C "$tree" rev-parse --verify 'HEAD^' >/dev/null 2>&1; then
  echo "snapshot commit has a parent" >&2
  exit 2
fi
count=$(git -C "$tree" rev-list --count --all)
if [[ $count -ne 1 ]]; then
  echo "snapshot history is not one commit" >&2
  exit 2
fi
remotes=$(git -C "$tree" remote)
if [[ -n $remotes ]]; then
  echo "snapshot has a remote" >&2
  exit 2
fi

scan_out=$work/scan.out
scan_err=$work/scan.err
set +e
(
  cd "$tree" || exit 1
  SCRUB_DENYLIST="$SCRUB_DENYLIST" bash "$scan"
) >"$scan_out" 2>"$scan_err"
scan_rc=$?
set -e
if [[ $scan_rc -ne 0 ]]; then
  cat "$scan_out"
  cat "$scan_err" >&2
  exit "$scan_rc"
fi

cat >"$work/gitleaks.toml" <<'EOF'
title = "snapshot"
[extend]
useDefault = true
EOF
: >"$work/gitleaks-ignore"
gl_err=$work/gitleaks.err
: >"$gl_err"
gl_rc=0
set +e
if command -v gitleaks >/dev/null 2>&1; then
  env -u GITLEAKS_CONFIG -u GITLEAKS_CONFIG_TOML \
    gitleaks detect \
    --source "$tree" \
    --config "$work/gitleaks.toml" \
    --gitleaks-ignore-path "$work/gitleaks-ignore" \
    --redact=100 \
    --no-banner \
    --log-level error \
    --exit-code 1 \
    --report-format json \
    --report-path "$work/gitleaks.json" \
    >"$work/gitleaks.stdout" 2>"$gl_err"
  gl_rc=$?
elif command -v docker >/dev/null 2>&1; then
  docker run --rm \
    -v "$tree:/repo" \
    -v "$work:/report" \
    -v "$work/gitleaks.toml:/config.toml:ro" \
    -v "$work/gitleaks-ignore:/ignore:ro" \
    ghcr.io/gitleaks/gitleaks:v8.24.3 \
    detect --source /repo --config /config.toml \
    --gitleaks-ignore-path /ignore \
    --redact=100 --no-banner --log-level error --exit-code 1 \
    --report-format json --report-path /report/gitleaks.json \
    >"$work/gitleaks.stdout" 2>"$gl_err"
  gl_rc=$?
else
  echo "gitleaks is not available" >&2
  gl_rc=2
fi
set -e
if [[ $gl_rc -eq 1 ]]; then
  python3 "$plan" gitleaks-summary --report "$work/gitleaks.json" --root "$tree" || true
  exit 1
fi
if [[ $gl_rc -ne 0 ]]; then
  echo "gitleaks failed" >&2
  if [[ -s $gl_err ]]; then
    cat "$gl_err" >&2
  fi
  exit 2
fi

git -C "$tree" ls-files -z >"$work/included.z"
snap=$(git -C "$tree" rev-parse HEAD)
python3 "$plan" manifest \
  --source-commit "$sha" \
  --snapshot-commit "$snap" \
  --source-paths "$work/source.z" \
  --included "$work/included.z" \
  --exclusions "$work/excluded.tsv" \
  --output "$work/manifest.json"

mkdir -p -- "$(dirname "$out_abs")"
chmod 600 "$work/manifest.json"
touch "$work/created"
mv "$tree" "$out_abs"
mv "$work/manifest.json" "$manifest"
keep=1
