#!/usr/bin/env bash
# identity-token.sh: every copy is byte-identical to the original, and the helper mints a token from a
# fake metadata server (gcp) and a fake Entra authority (azure) without leaking the assertion into argv.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
ORIG="$HERE/identity-token.sh"
fail() { echo "FAIL: $*" >&2; exit 1; }

copies=$(find "$REPO/modules" "$REPO/charts" "$REPO/services/module-tools" -name identity-token.sh -not -path '*/node_modules/*' | sort)
[ -n "$copies" ] || fail "no copies of identity-token.sh found under modules/ or charts/"
n=0
while IFS= read -r f; do
  cmp -s "$ORIG" "$f" || fail "$f differs from tools/identity/identity-token.sh"
  n=$((n + 1))
done <<< "$copies"
echo "identical copies: $n"
# Every hook script that sources the helper must no longer talk to the metadata server itself.
while IFS= read -r f; do
  d=$(dirname "$f")
  for s in "$d"/*.sh; do
    [ "$(basename "$s")" = identity-token.sh ] && continue
    if grep -q 'identity-token.sh' "$s" && grep -qE '169\.254\.169\.254|metadata\.google\.internal' "$s"; then
      fail "$s sources identity-token.sh but still calls the metadata server"
    fi
  done
done <<< "$copies"
bash -n "$ORIG" || fail "identity-token.sh does not parse"

tmp=$(mktemp -d); trap 'rm -rf "$tmp"; kill "${PID:-0}" 2>/dev/null || true' EXIT
cat > "$tmp/fake.py" <<'PY'
import json, sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs
class H(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        if self.path.startswith('/computeMetadata/') and self.headers.get('Metadata-Flavor') == 'Google':
            return self.reply({'access_token': 'gcp-tok', 'expires_in': 3599, 'token_type': 'Bearer'})
        self.reply({'error': 'nope'}, 404)
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get('Content-Length', 0))).decode()
        q = parse_qs(body)
        with open(sys.argv[2], 'a') as f: f.write(json.dumps({'path': self.path, 'form': q}) + '\n')
        if self.path == '/tenant-1/oauth2/v2.0/token' and q.get('grant_type') == ['client_credentials'] and q.get('client_assertion') == ['projected.jwt.token']:
            return self.reply({'token_type': 'Bearer', 'expires_in': 3599, 'ext_expires_in': 3599, 'access_token': 'azure-tok-' + q['scope'][0]})
        self.reply({'error': 'invalid_request'}, 400)
    def reply(self, obj, status=200):
        b = json.dumps(obj).encode()
        self.send_response(status); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
srv = HTTPServer(('127.0.0.1', 0), H)
print('listening %d' % srv.server_address[1], flush=True)
srv.serve_forever()
PY
: > "$tmp/calls.log"
python3 "$tmp/fake.py" 0 "$tmp/calls.log" > "$tmp/fake.out" 2>&1 &
PID=$!
for _ in $(seq 1 100); do P=$(sed -nE 's/^listening ([0-9]+)$/\1/p' "$tmp/fake.out"); [ -n "$P" ] && break; sleep 0.1; done
[ -n "${P:-}" ] || fail "fake server did not start"

# gcp (default provider): metadata server, scope ignored.
t=$(bash -c "source '$ORIG'; AXLE_METADATA_TOKEN_URL=http://127.0.0.1:$P/computeMetadata/v1/instance/service-accounts/default/token axle_identity_token objects")
[ "$t" = gcp-tok ] || fail "gcp token (got '$t')"
# azure: client assertion from the projected file, scope map, authority override.
printf 'projected.jwt.token\n' > "$tmp/token"
t=$(bash -c "source '$ORIG'; AXLE_CLOUD_PROVIDER=azure AZURE_TENANT_ID=tenant-1 AZURE_CLIENT_ID=client-1 AZURE_FEDERATED_TOKEN_FILE='$tmp/token' AZURE_AUTHORITY_HOST=http://127.0.0.1:$P axle_identity_token objects")
[ "$t" = "azure-tok-https://storage.azure.com/.default" ] || fail "azure objects token (got '$t')"
t=$(bash -c "source '$ORIG'; AXLE_CLOUD_PROVIDER=azure AZURE_TENANT_ID=tenant-1 AZURE_CLIENT_ID=client-1 AZURE_FEDERATED_TOKEN_FILE='$tmp/token' AZURE_AUTHORITY_HOST=http://127.0.0.1:$P/ axle_identity_token secrets")
[ "$t" = "azure-tok-https://vault.azure.net/.default" ] || fail "azure secrets token (got '$t')"
t=$(bash -c "source '$ORIG'; AXLE_CLOUD_PROVIDER=azure AZURE_TENANT_ID=tenant-1 AZURE_CLIENT_ID=client-1 AZURE_FEDERATED_TOKEN_FILE='$tmp/token' AZURE_AUTHORITY_HOST=http://127.0.0.1:$P axle_identity_token https://custom.example/.default")
[ "$t" = "azure-tok-https://custom.example/.default" ] || fail "azure custom scope (got '$t')"
grep -q '"client_assertion_type": \["urn:ietf:params:oauth:client-assertion-type:jwt-bearer"\]' "$tmp/calls.log" || fail "assertion type not sent"
grep -q '"client_id": \["client-1"\]' "$tmp/calls.log" || fail "client id not sent"
# Failures: missing file, unknown provider, bad response; nothing on stdout.
if out=$(bash -c "source '$ORIG'; AXLE_CLOUD_PROVIDER=azure AZURE_TENANT_ID=t AZURE_CLIENT_ID=c AZURE_FEDERATED_TOKEN_FILE='$tmp/missing' AZURE_AUTHORITY_HOST=http://127.0.0.1:$P axle_identity_token" 2>/dev/null); then fail "missing token file should fail"; fi
[ -z "$out" ] || fail "stdout must stay empty on failure"
if bash -c "source '$ORIG'; AXLE_CLOUD_PROVIDER=aws axle_identity_token" 2>/dev/null; then fail "unknown provider should fail"; fi
if bash -c "source '$ORIG'; AXLE_METADATA_TOKEN_URL=http://127.0.0.1:$P/nope axle_identity_token" 2>/dev/null; then fail "404 should fail"; fi
if bash -c "source '$ORIG'; AXLE_CLOUD_PROVIDER=azure AZURE_TENANT_ID=other AZURE_CLIENT_ID=c AZURE_FEDERATED_TOKEN_FILE='$tmp/token' AZURE_AUTHORITY_HOST=http://127.0.0.1:$P axle_identity_token" 2>/dev/null; then fail "authority 400 should fail"; fi
echo "PASS: $(basename "$0")"
