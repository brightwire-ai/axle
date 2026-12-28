#!/usr/bin/env bash
# Object storage helpers (plan unit A3): every service copy of the Node url.js / objects.js / fake-storage.js is
# byte-identical to tools/objects/node, every embedded block (single-file programs, embed.mjs) matches the canonical
# source, and the canonical tests pass against the fake GCS and Blob endpoints.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }

for f in url.js objects.js fake-storage.js; do
  orig="$HERE/node/$f"
  copies=$(grep -rlF --include='*.js' --include='*.mjs' "Canonical copy: tools/objects/node/$f" "$REPO/services" "$REPO/modules" "$REPO/charts" 2>/dev/null | grep -vE '/(node_modules|dist)/' | sort || true)
  # Embedded blocks (single-file programs) are checked by embed.mjs below, not byte for byte.
  copies=$(while IFS= read -r c; do if [ -n "$c" ] && ! grep -qF 'BEGIN EMBEDDED tools/objects/node/' "$c"; then echo "$c"; fi; done <<< "$copies")
  [ -n "$copies" ] || fail "no service copies of $f"
  n=0
  while IFS= read -r c; do
    cmp -s "$orig" "$c" || fail "${c#"$REPO"/} differs from tools/objects/node/$f"
    n=$((n + 1))
  done <<< "$copies"
  echo "$f: $n identical copies"
done

embedded=$(grep -rlF --include='*.js' --include='*.mjs' 'BEGIN EMBEDDED tools/objects/node/' "$REPO/services" "$REPO/modules" "$REPO/charts" 2>/dev/null | grep -vE '/(node_modules|dist)/' | sort || true)
if [ -n "$embedded" ]; then
  # shellcheck disable=SC2086
  node "$HERE/embed.mjs" --check $embedded
fi

# Shell helper: every axle-objects.sh is byte-identical to tools/objects/axle-objects.sh and sits next to an
# identity-token.sh (it sources that file); no hook that sources it still calls the GCS JSON API inline.
copies=$(find "$REPO/modules" "$REPO/charts" "$REPO/services" -name axle-objects.sh -not -path '*/node_modules/*' | sort)
[ -n "$copies" ] || fail "no copies of axle-objects.sh"
n=0
while IFS= read -r c; do
  cmp -s "$HERE/axle-objects.sh" "$c" || fail "${c#"$REPO"/} differs from tools/objects/axle-objects.sh"
  [ -f "$(dirname "$c")/identity-token.sh" ] || fail "${c#"$REPO"/} has no identity-token.sh beside it"
  for s in "$(dirname "$c")"/*.sh; do
    case "$(basename "$s")" in axle-objects.sh|identity-token.sh) continue ;; esac
    if grep -q 'axle-objects.sh' "$s" && grep -q 'storage.googleapis.com' "$s"; then
      fail "${s#"$REPO"/} sources axle-objects.sh but still calls the GCS JSON API"
    fi
  done
  n=$((n + 1))
done <<< "$copies"
echo "axle-objects.sh: $n identical copies"
bash -n "$HERE/axle-objects.sh"
bash "$HERE/test-shell.sh"

node --test "$HERE"/node/test/*.test.js
