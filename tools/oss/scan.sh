#!/usr/bin/env bash
# Publication scan for tracked files outside oss/.
#
# Patterns come only from the environment variable SCRUB_DENYLIST. This
# script does not contain a name list. The variable's format is documented
# in oss/SCRUB.md (oss/ is not published).
#
# SCRUB_DENYLIST is a newline-separated list of POSIX extended regular
# expressions. Blank lines and lines whose first non-whitespace character
# is # are ignored. Carriage returns are stripped so a secret edited on
# another system still splits into expressions.
#
# Exit 0: no tracked file outside oss/ matches.
# Exit 1: at least one match. Each hit is printed as path:line: and the
#         matching text is not printed. A path match with no content match
#         is reported as path:1:.
# Exit 2: SCRUB_DENYLIST is unset, has no expression, or an expression is
#         not a valid extended regular expression.
set -euo pipefail

if [[ ! -v SCRUB_DENYLIST ]]; then
  echo "SCRUB_DENYLIST is unset" >&2
  exit 2
fi

root=$(git rev-parse --show-toplevel)
cd "$root"

patterns=$(mktemp)
content=$(mktemp)
paths=$(mktemp)
hits=$(mktemp)
trap 'rm -f "$patterns" "$content" "$paths" "$hits"' EXIT

printf '%s\n' "$SCRUB_DENYLIST" | tr -d '\r' | awk '
  /^[[:space:]]*#/ { next }
  /^[[:space:]]*$/ { next }
  { print }
' >"$patterns"

if [[ ! -s "$patterns" ]]; then
  echo "SCRUB_DENYLIST has no expression" >&2
  exit 2
fi

set +e
git grep -n -I -E -f "$patterns" -- ':!oss/**' >"$content"
gstatus=$?
set -e
if [[ $gstatus -eq 2 ]]; then
  echo "SCRUB_DENYLIST has an expression git grep rejected" >&2
  exit 2
fi
if [[ $gstatus -eq 0 ]]; then
  sed -E 's/^([^:]*):([0-9]+):.*/\1:\2:/' "$content" >>"$hits"
fi

set +e
git ls-files | awk 'index($0, "oss/") != 1' | grep -E -f "$patterns" >"$paths"
pstatus=$?
set -e
if [[ $pstatus -eq 2 ]]; then
  echo "SCRUB_DENYLIST has an expression grep rejected" >&2
  exit 2
fi
if [[ $pstatus -eq 0 ]]; then
  while IFS= read -r path; do
    [[ -z $path ]] && continue
    if [[ ! -s "$hits" ]] || ! awk -v p="$path" 'index($0, p":") == 1 { found = 1 } END { exit !found }' "$hits"; then
      printf '%s:1:\n' "$path" >>"$hits"
    fi
  done <"$paths"
fi

if [[ ! -s $hits ]]; then
  exit 0
fi

sort -u "$hits"
exit 1
