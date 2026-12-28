#!/usr/bin/env bash
# marketing-diagram-svg self-test (skill-local portable)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCR="$ROOT/scripts"
FIX="$ROOT/references/fixtures"
EX="$ROOT/references/kit/v0/examples"
TOK="$ROOT/references/tokens.synthetic-teal-coral.json"
OUT="${TMPDIR:-/tmp}/mds-selftest-$$"
mkdir -p "$OUT"
trap 'rm -rf "$OUT"' EXIT

python3 -c "import xml.etree.ElementTree as ET; ET.parse('$ROOT/references/kit/v0/symbols.svg')"
python3 "$SCR/inject-brand-tokens.py" --mode detect --in "$EX/minimal-hub-spoke.svg"
python3 "$SCR/inject-brand-tokens.py" --mode detect --in "$ROOT/references/kit/v0/symbols.svg"
set +e
python3 "$SCR/inject-brand-tokens.py" --mode detect --in "$FIX/legacy-bw-swatch.svg"
rc=$?
set -e
[[ "$rc" -ne 0 ]] || { echo "FAIL: detect should catch BW fixture"; exit 1; }

python3 "$SCR/inject-brand-tokens.py" --tokens "$TOK" --in "$EX/minimal-hub-spoke.svg" --out "$OUT/teal.svg" --mode rewrite --fail-on-bw
python3 "$SCR/inject-brand-tokens.py" --tokens "$TOK" --in "$FIX/var-no-fallback.svg" --out "$OUT/nofb.svg" --mode rewrite
grep -qiE '#0b3d4a' "$OUT/nofb.svg"

python3 "$SCR/inject-brand-tokens.py" --tokens "$TOK" --in "$FIX/legacy-bw-swatch.svg" --out "$OUT/scrub.svg" --mode rewrite --fail-on-bw
if grep -qiE '#331956|#fdc65c' "$OUT/scrub.svg"; then echo "legacy brand colors remain in scrub.svg" >&2; exit 1; fi

set +e
python3 "$SCR/inject-brand-tokens.py" --in "$FIX/legacy-bw-swatch.svg" --out "$OUT/css.svg" --mode cssvars --fail-on-bw
rc=$?
set -e
[[ "$rc" -ne 0 ]] || { echo "FAIL: cssvars --fail-on-bw should exit 1"; exit 1; }

python3 "$SCR/check-shell-no-div-graph.py" "$FIX/shell-hub-chrome-ok.html"
set +e
python3 "$SCR/check-shell-no-div-graph.py" "$FIX/shell-id-hub.html"
rc=$?
set -e
[[ "$rc" -ne 0 ]] || { echo "FAIL: id-hub shell should fail"; exit 1; }

python3 - <<PY
from pathlib import Path
import re
ex = Path("$EX")
def vb(p):
    t = p.read_text()
    m = re.search(r'viewBox\s*=\s*"([^"]+)"', t)
    return m.group(1) if m else None
a, b = vb(ex/"minimal-hub-spoke.svg"), vb(ex/"minimal-hub-spoke.wire.svg")
assert a and a == b, (a, b)
print("viewBox parity OK", a)
PY
echo "SELFTEST PASS"
