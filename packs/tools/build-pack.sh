#!/usr/bin/env bash
# Regenerate (or check) the `files:` section of a pack's pack.yaml.
#
#   tools/build-pack.sh <pack-dir>            rewrite pack.yaml with fresh sha256 entries
#   tools/build-pack.sh --check <pack-dir>    exit 1 if pack.yaml is stale or lists unknown files
#
# Contract (charts/axle-spoke verify-pack init container): every file shipped
# under /pack except pack.yaml and pack.sig is listed as
#   - path: <relative path>
#     sha256: <64 hex>
# and nothing unlisted is present. Only the shipped trees are hashed
# (SHIPPED_DIRS: skills/, groups/<id>/skills/ for profile-gated groups, plugins/,
# defaults/, templates/; a pack may lack all but skills/); fixtures/, README and build files
# are build inputs, not pack content, and a listed path that is absent from the
# image fails verify-pack. The `files:` section must be the last
# top-level key in pack.yaml; everything above it is authored by hand.
# Signing (pack.sig over pack.yaml) is tools/sign-pack.sh, run by Cloud Build
# after this check and before the image build.
SHIPPED_DIRS="skills groups plugins defaults templates"
set -euo pipefail

mode="write"
if [ "${1:-}" = "--check" ]; then mode=check; shift; fi
pack_dir="${1:?usage: build-pack.sh [--check] <pack-dir>}"
manifest="$pack_dir/pack.yaml"
[ -f "$manifest" ] || { echo "missing $manifest" >&2; exit 1; }

# Refuse build artefacts and editor junk instead of hashing them.
if junk=$(cd "$pack_dir" && find . -type f \( -name '*.pyc' -o -path '*/__pycache__/*' -o -path '*/node_modules/*' -o -name '.DS_Store' -o -name '*.swp' \) | sort) && [ -n "$junk" ]; then
  echo "refusing to ship build artefacts:" >&2; echo "$junk" >&2; exit 1
fi

head=$(awk '/^files:/{exit} {print}' "$manifest")
grep -q '^files:' "$manifest" || head=$(cat "$manifest")

[ -d "$pack_dir/skills" ] || { echo "missing shipped directory $pack_dir/skills" >&2; exit 1; }
present_dirs=$(cd "$pack_dir" && for d in $SHIPPED_DIRS; do [ -d "$d" ] && printf '%s ' "$d" || true; done)  # `|| true`: a missing optional tree (templates/) must not end the subshell under set -e
# Collect path<TAB>sha256 so gitignored plugin dist/ entries that are absent
# from a fresh checkout can be kept from the current manifest.
entries=$(mktemp)
trap 'rm -f "$entries"' EXIT
# shellcheck disable=SC2086  # fixed list of directory names
(cd "$pack_dir" && find $present_dirs -type f -print0 \
  | LC_ALL=C sort -z \
  | while IFS= read -r -d '' f; do
      printf '%s\t%s\n' "$f" "$(sha256sum "$f" | cut -c1-64)"
    done) >"$entries"

# Keep listed plugins/<id>/dist/ files that this checkout does not contain.
# Those build outputs are gitignored under packs/, and dropping them breaks
# consumers that require the recorded hashes.
if grep -q '^files:' "$manifest"; then
  current_path=""
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "  - path: "*)
        current_path="${line#  - path: }"
        ;;
      "    sha256: "*)
        current_sha="${line#    sha256: }"
        case "$current_path" in
          plugins/*/dist/*)
            if [ ! -f "$pack_dir/$current_path" ] \
              && ! grep -F -q "$current_path"$'\t' "$entries"; then
              printf '%s\t%s\n' "$current_path" "$current_sha" >>"$entries"
            fi
            ;;
        esac
        current_path=""
        ;;
    esac
  done < <(awk 'BEGIN{p=0} /^files:/{p=1; next} p{print}' "$manifest")
fi

body=$(LC_ALL=C sort "$entries" | while IFS=$'\t' read -r rel digest; do
  [ -n "$rel" ] || continue
  printf '  - path: %s\n    sha256: %s\n' "$rel" "$digest"
done)

new="$(printf '%s\n' "$head" | sed -e :a -e '/^\n*$/{$d;N;ba' -e '}')
files:
$body
"
if [ "$mode" = check ]; then
# shellcheck disable=SC1003  # sed $a\ appends a newline
  if [ "$(cat "$manifest")" = "$(printf '%s' "$new" | sed -e '$a\')" ] || [ "$(printf '%s' "$new")" = "$(cat "$manifest")" ]; then
    echo "pack.yaml hashes up to date ($(printf '%s\n' "$body" | grep -c 'sha256:') files)"; exit 0
  fi
  echo "pack.yaml is stale; run tools/build-pack.sh $pack_dir" >&2
  diff <(cat "$manifest") <(printf '%s' "$new") >&2 || true
  exit 1
fi
printf '%s' "$new" > "$manifest"
echo "wrote $manifest ($(printf '%s\n' "$body" | grep -c 'sha256:') files)"
