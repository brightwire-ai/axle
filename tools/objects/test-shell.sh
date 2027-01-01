#!/usr/bin/env bash
# axle-objects.sh against the fake Cloud Storage and Blob endpoints (node/fake-storage.js) with a fake metadata
# token server: put/get/stat/list/rm for gs://, az:// and bare bucket names, keys that need encoding, paging,
# and no token in argv or output.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fail() { echo "FAIL: $*" >&2; exit 1; }
tmp=$(mktemp -d)
cleanup() { kill "${FPID:-0}" 2>/dev/null || true; rm -rf "$tmp"; }
trap cleanup EXIT

cat > "$tmp/serve.mjs" <<'JS'
import { createServer } from 'node:http';
const { fakeStorage } = await import(process.argv[2]);
const s = await fakeStorage({ token: 'shell-objects-token', listPage: 2 });
const md = createServer((req, res) => {
  const ok = req.headers['metadata-flavor'] === 'Google';
  res.writeHead(ok ? 200 : 403, { 'content-type': 'application/json' });
  res.end(ok ? JSON.stringify({ access_token: 'shell-objects-token', expires_in: 3599 }) : '{}');
});
await new Promise((r) => md.listen(0, '127.0.0.1', r));
console.log(`${s.gcsEndpoint} ${s.blobEndpoint} http://127.0.0.1:${md.address().port}/token`);
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
JS
coproc FAKE { node "$tmp/serve.mjs" "$HERE/node/fake-storage.js"; }
FPID=$FAKE_PID
read -r GCS BLOB MD <&"${FAKE[0]}"
export AXLE_GCS_ENDPOINT=$GCS AZURE_BLOB_ENDPOINT=$BLOB AXLE_METADATA_TOKEN_URL=$MD AXLE_CLOUD_PROVIDER=gcp
# Hooks ship the helper next to identity-token.sh; mirror that layout.
mkdir -p "$tmp/lib" && cp "$HERE/axle-objects.sh" "$HERE/../identity/identity-token.sh" "$tmp/lib/"
# shellcheck source=axle-objects.sh
. "$tmp/lib/axle-objects.sh"

printf 'dump-bytes\n' > "$tmp/dump.sql.gz"
for base in example-acme-backups gs://example-acme-backups az://stax1prod/acme-backups; do
  url=$(axle_objects_join "$base" "acme/modules/planka/pre-upgrade 20261022T000000Z.sql.gz")
  case "$base" in az://*) want="az://stax1prod/acme-backups/acme/modules/planka/pre-upgrade 20261022T000000Z.sql.gz" ;;
    *) want="gs://example-acme-backups/acme/modules/planka/pre-upgrade 20261022T000000Z.sql.gz" ;; esac
  [ "$url" = "$want" ] || fail "join $base -> $url"
  ver=$(axle_objects put "$url" "$tmp/dump.sql.gz" application/gzip)
  [ -n "$ver" ] || fail "put $base printed no version"
  st=$(axle_objects stat "$url"); [ "$st" = "$ver" ] || fail "stat $base does not report the put version ($st vs $ver)"
  [ -z "$(axle_objects stat "${url}.missing")" ] || fail "stat of a missing object printed a version"
  axle_objects get "$url" "$tmp/back"
  cmp -s "$tmp/dump.sql.gz" "$tmp/back" || fail "get $base returned other bytes"
  ! axle_objects get "${url}.missing" "$tmp/none" 2>"$tmp/err" || fail "get of a missing object succeeded"
  grep -q 'HTTP 404' "$tmp/err" || fail "missing get error has no status"
  [ ! -e "$tmp/none" ] || fail "failed get of a missing object created $tmp/none"
  printf 'keep-existing\n' > "$tmp/keep"
  ! axle_objects get "${url}.missing" "$tmp/keep" 2>"$tmp/err" || fail "get of a missing object overwrote the destination"
  grep -qx 'keep-existing' "$tmp/keep" || fail "failed get mutated an existing destination"
  leftover=$(find "$tmp" -maxdepth 1 -name '.axle-objects-get.*' | head -n1 || true)
  [ -z "$leftover" ] || fail "failed get left a temp download $leftover"
  for i in 1 2 3; do axle_objects put "$(axle_objects_join "$base" "acme/site/f$i.html")" "$tmp/dump.sql.gz" text/html > /dev/null; done
  axle_objects put "$(axle_objects_join "$base" "acme/site/sub/")" "$tmp/dump.sql.gz" > /dev/null
  listed=$(axle_objects list "$(axle_objects_join "$base" "acme/site/")" | tr '\n' ' ')
  [ "$listed" = "acme/site/f1.html acme/site/f2.html acme/site/f3.html " ] || fail "list $base (paged, markers skipped): $listed"
  axle_objects rm "$url"
  axle_objects rm "$url"
  [ -z "$(axle_objects stat "$url")" ] || fail "rm $base left the object"
  echo "ok $base"
done
! axle_objects get s3://x/y "$tmp/n" 2>/dev/null || fail "s3:// accepted"
! axle_objects get az://Bad/c/k "$tmp/n" 2>/dev/null || fail "invalid account accepted"
! grep -rq --exclude=serve.mjs shell-objects-token "$tmp" 2>/dev/null || fail "token written to a file"
echo "axle-objects.sh: ok"
