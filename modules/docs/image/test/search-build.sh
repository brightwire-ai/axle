#!/bin/sh
# Static-build proof for docs local search (F6). Writes a sample wiki page,
# runs docusaurus build, and checks the phrase against the emitted index.
# No network. Leaves the build directory; removes the temporary docs tree.
set -eu
ROOT=$(CDPATH='' cd -- "$(dirname "$0")/.." && pwd)
SITE="$ROOT/site"
OUT="${1:-/tmp/docs-search-build}"
cleanup() { rm -rf "$SITE/docs" "$SITE/.docusaurus" "$SITE/build"; }
trap cleanup EXIT
rm -rf "$OUT"
mkdir -p "$SITE/docs/wiki" "$OUT"
# Keep a homepage another fixture already wrote (the freshness image test
# places the search index.md first). Copy it only when this script runs alone.
if [ ! -f "$SITE/docs/index.md" ]; then
  cp "$ROOT/test/fixtures/search/index.md" "$SITE/docs/index.md"
fi
cp "$ROOT/test/fixtures/search/pricing.md" "$SITE/docs/wiki/pricing.md"
(
  cd "$SITE"
  SITE_TITLE=Smoke SITE_URL=https://docs.example.invalid \
    node node_modules/@docusaurus/core/bin/docusaurus.mjs build --out-dir "$OUT"
)
test -f "$OUT/index.html"
node "$ROOT/test/assert-search-index.js" "$OUT" "$SITE"
