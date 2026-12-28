#!/usr/bin/env bash
# Apply the build-time patches listed in enabled.txt to the installed OpenClaw
# dist. Hard-fails when a patch script is missing, reports a missing anchor, or
# exits non-zero. Run from the Dockerfile; also usable locally against an
# extracted `npm pack openclaw@<version>` tree for anchor checks (--check).
#
#   OPENCLAW_DIST=/path/to/openclaw/dist OPENCLAW_ROOT=/path/to/openclaw apply.sh [--check]
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIST="${OPENCLAW_DIST:?OPENCLAW_DIST is required}"
ROOT="${OPENCLAW_ROOT:-$(dirname "$DIST")}"
mode="apply"; [ "${1:-}" = "--check" ] && mode="check"

[ -d "$DIST" ] || { echo "[patches] dist not found: $DIST" >&2; exit 1; }
# Keep newlines: more than one enabled patch must stay separate names.
# Spaces and CR are stripped so a trailing space cannot miss the script.
enabled="$(grep -vE '^\s*(#|$)' "$here/enabled.txt" | tr -d ' \t\r' | sort -u || true)"
if [ -z "$enabled" ]; then
  echo "[patches] no patches enabled (enabled.txt); dist left pristine"
  exit 0
fi
rc=0
stamp="$(mktemp)"
for name in $enabled; do
  script="$here/$name/patch.py"
  if [ ! -f "$script" ]; then
    echo "[patches] $name: enabled but $script does not exist" >&2; rc=1; continue
  fi
  echo "[patches] $mode $name"
  if ! python3 "$script" --dist "$DIST" --root "$ROOT" --mode "$mode"; then
    echo "[patches] $name: FAILED (anchor missing or script error); refusing to build a half-patched image" >&2
    rc=1
  fi
done
# Every patched or installed JS module must still parse: an anchor can match
# while the replacement is not valid JS (hub outage).
if [ "$mode" = "apply" ] && [ $rc -eq 0 ]; then
  if command -v node >/dev/null 2>&1; then
    while IFS= read -r f; do
      if ! node --check "$f" >/dev/null 2>&1; then
        echo "[patches] syntax check FAILED: $f" >&2; node --check "$f" >&2 || true; rc=1
      fi
    done < <(find "$DIST" -newer "$stamp" -type f \( -name '*.js' -o -name '*.mjs' -o -name '*.cjs' \) -not -path '*/node_modules/*')
    [ $rc -eq 0 ] && echo "[patches] syntax check ok"
  else
    echo "[patches] node not found; cannot syntax-check patched modules" >&2; rc=1
  fi
fi
rm -f "$stamp"
[ $rc -eq 0 ] && echo "[patches] done: $(echo "$enabled" | tr '\n' ' ')"
exit $rc
