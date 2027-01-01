#!/usr/bin/env bash
# Bump and regenerate every pack a branch touches, plus every pack that bakes one in.
#
#   packs/tools/regen-changed-packs.sh <base-ref>
#
# Run from the repository root or from packs/. Pack paths are resolved against
# the git toplevel so both working directories see the same changed files and
# the same base manifests.
#
# A change under spoke-base/ is not self-contained: `extends: spoke-base` means
# tools/compose-pack.sh bakes the parent's trees into the child at compose time,
# so every pack extending it ships new bytes and needs its own patch bump and a
# fresh files[] section. This walks `git diff <base-ref>...HEAD`, maps the changed
# paths to pack dirs, closes that set over `extends:`, and for each pack bumps the
# patch component (only when `version:` still matches <base-ref> — a pack already
# bumped on this branch, or new on it, is left alone) and then runs
# build-pack.sh and build-pack.sh --check. A second run on the same
# branch is a no-op: the versions already differ from the base and the hashes are
# already current.
#
# After rebasing onto a newer base, rerun this script with that base. A pack
# whose version still matches the new base is bumped from that base, so the
# next free patch is chosen. Lint fails when a changed pack version is not
# strictly greater than the version on the base branch.
#
# Regeneration keeps existing files[] entries for gitignored plugin dist/
# files that are absent from a fresh checkout.
#
# No commits and no push: the caller commits the result.
#
# pack.yaml is read line-wise for the top-level `extends:` / `version:` keys
# rather than with a YAML parser, so this runs without pyyaml installed.
set -euo pipefail

base_ref="${1:?usage: regen-changed-packs.sh <base-ref>}"

die() { echo "regen-changed-packs: $*" >&2; exit 1; }

repo_root=$(git rev-parse --show-toplevel 2>/dev/null) \
  || die "not a git checkout"
cd "$repo_root" || die "cannot enter $repo_root"

if [ -f packs/tools/build-pack.sh ]; then
  pack_root=packs
  tools_dir=packs/tools
elif [ -f tools/build-pack.sh ]; then
  pack_root=.
  tools_dir=tools
else
  die "cannot find build-pack.sh from the repository root or packs/"
fi

git rev-parse --verify --quiet "$base_ref^{commit}" >/dev/null \
  || die "unknown base ref: $base_ref"

# Path of a pack-relative name from the git toplevel.
pack_path() {
  if [ "$pack_root" = . ]; then
    printf '%s\n' "$1"
  else
    printf '%s/%s\n' "$pack_root" "$1"
  fi
}

# Value of the first top-level `<key>: <value>` line on stdin. The match is
# anchored at column 0, so a `version:` nested under some other key is never
# picked up; the value is the first whitespace-delimited word after the colon.
field_from_stdin() {
  local key="$1" line value
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "$key":*) ;;
      *) continue ;;
    esac
    value="${line#"$key":}"
    value="${value#"${value%%[![:space:]]*}"}"   # strip leading whitespace
    value="${value%%[[:space:]]*}"               # keep the first word
    printf '%s\n' "$value"
    return 0
  done
  return 0
}

top_level_field() { field_from_stdin "$2" < "$1"; }

# Every pack dir in the repo, in the order we regenerate them: spoke-base, hub,
# hub-customer, departments/*, tenants/* — the base before its dependants. departments/_template
# ships only pack.yaml.example and drops out here.
all_packs=()
for d in "$pack_root"/spoke-base "$pack_root"/hub "$pack_root"/hub-customer \
  "$pack_root"/departments/*/ "$pack_root"/tenants/*/; do
  d="${d%/}"
  if [ "$pack_root" = . ]; then
    d="${d#./}"
  else
    d="${d#"$pack_root"/}"
  fi
  if [ -f "$(pack_path "$d")/pack.yaml" ]; then
    all_packs+=("$d")
  fi
done
[ "${#all_packs[@]}" -gt 0 ] \
  || die "no pack.yaml found under spoke-base/, hub/, hub-customer/, departments/ or tenants/"

# `selected` is a space-separated list of pack dirs (no pack dir contains a space).
selected=""
in_set() {
  local want="$1" p
  # shellcheck disable=SC2086  # deliberate word splitting of the list
  for p in $selected; do
    if [ "$p" = "$want" ]; then return 0; fi
  done
  return 1
}

# (1) changed files -> pack dirs. spoke-base/, hub/ and hub-customer/ are packs at the first path
# component, departments/ and tenants/ at the second; everything else (tools/,
# schemas/, README.md, .github/) belongs to no pack and is ignored.
changed=$(git -c core.quotePath=false diff --name-only "$base_ref...HEAD") \
  || die "git diff --name-only $base_ref...HEAD failed"

while IFS= read -r f; do
  [ -n "$f" ] || continue
  if [ "$pack_root" != . ]; then
    case "$f" in
      "$pack_root"/*) f="${f#"$pack_root"/}" ;;
      *) continue ;;
    esac
  fi
  case "$f" in
    spoke-base/*|hub/*|hub-customer/*)
      pack="${f%%/*}"
      ;;
    departments/*/*|tenants/*/*)
      tail_path="${f#*/}"
      pack="${f%%/*}/${tail_path%%/*}"
      ;;
    *)
      continue
      ;;
  esac
  # A pack deleted on this branch has nothing left to regenerate.
  [ -f "$(pack_path "$pack")/pack.yaml" ] || continue
  if ! in_set "$pack"; then selected="$selected $pack"; fi
done <<<"$changed"

if [ -z "$selected" ]; then
  echo "no changed packs between $base_ref and HEAD"
  exit 0
fi

# (2) close the set over `extends:`: a pack that bakes in a selected pack ships new
# bytes too. Repeat until a pass adds nothing, so a chain (a pack extending a pack
# that itself extends spoke-base) is covered as well.
while :; do
  added=0
  for pack in "${all_packs[@]}"; do
    if in_set "$pack"; then continue; fi
    parent=$(top_level_field "$(pack_path "$pack")/pack.yaml" extends)
    [ -n "$parent" ] || continue
    # shellcheck disable=SC2086  # deliberate word splitting of the list
    for sel in $selected; do
      # `extends:` names the base pack by directory name (`spoke-base`), so accept
      # both the bare name and the full path form.
      if [ "$parent" = "$sel" ] || [ "$parent" = "${sel##*/}" ]; then
        selected="$selected $pack"
        added=1
        break
      fi
    done
  done
  if [ "$added" -eq 0 ]; then break; fi
done

# (3) bump + regenerate, in the stable order of all_packs.
for pack in "${all_packs[@]}"; do
  if ! in_set "$pack"; then continue; fi
  manifest="$(pack_path "$pack")/pack.yaml"

  cur=$(top_level_field "$manifest" version)
  [ -n "$cur" ] || die "no top-level 'version:' line in $manifest"

  # A pack that is new on this branch has no pack.yaml at the base ref; it counts
  # as already bumped. `|| true` so a missing path is not a failure under set -e.
  base_manifest=$(git show "$base_ref:$manifest" 2>/dev/null || true)
  base_version=$(field_from_stdin version <<<"$base_manifest")

  if [ -n "$base_version" ] && [ "$cur" = "$base_version" ]; then
    case "$cur" in
      *.*.*) ;;
      *) die "$manifest version '$cur' is not X.Y.Z" ;;
    esac
    rest="${cur#*.}"
    major="${cur%%.*}"
    minor="${rest%%.*}"
    patch="${rest#*.}"
    for part in "$major" "$minor" "$patch"; do
      case "$part" in
        ''|*[!0-9]*) die "$manifest version '$cur' is not a numeric X.Y.Z" ;;
      esac
    done
    new="$major.$minor.$((patch + 1))"

    # Rewrite the first top-level `version:` line in place, leaving every other
    # byte of the hand-authored head alone.
    tmp="$manifest.regen.$$"
    bumped=0
    while IFS= read -r line || [ -n "$line" ]; do
      if [ "$bumped" -eq 0 ]; then
        case "$line" in
          version:*) line="version: $new"; bumped=1 ;;
        esac
      fi
      printf '%s\n' "$line"
    done < "$manifest" > "$tmp"
    [ "$bumped" -eq 1 ] || { rm -f "$tmp"; die "no 'version:' line to bump in $manifest"; }
    cat "$tmp" > "$manifest"   # write through, so the manifest's own mode survives
    rm -f "$tmp"
    [ "$(top_level_field "$manifest" version)" = "$new" ] \
      || die "failed to bump version in $manifest"
    note="$cur -> $new"
  else
    note="$cur unchanged version"
  fi

  "$tools_dir/build-pack.sh" "$(pack_path "$pack")" >/dev/null \
    || die "$tools_dir/build-pack.sh $pack failed"
  "$tools_dir/build-pack.sh" --check "$(pack_path "$pack")" >/dev/null \
    || die "$tools_dir/build-pack.sh --check $pack still stale after regeneration"

  echo "regen $pack $note"
done
