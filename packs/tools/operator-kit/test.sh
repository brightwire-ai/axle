#!/usr/bin/env bash
# Fake-server fixtures for operator-kit chat CLI (OP07a acceptance).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
CHAT="$ROOT/chat"
chmod +x "$CHAT"

TMP="$(mktemp -d)"
trap 'kill ${SRV_PID:-0} 2>/dev/null || true; rm -rf "$TMP"' EXIT

# Minimal Mattermost-ish API on localhost
cat >"$TMP/server.py" <<'PY'
import json, os
from http.server import BaseHTTPRequestHandler, HTTPServer

HOST_OK = os.environ.get("FAKE_HOST", "threads.test.example")
TOKEN = os.environ.get("FAKE_TOKEN", "test-token-only")
POSTS = {}
CHANNEL = "chan-1"
ROOT = "post-root-1"

POSTS[ROOT] = {
  "id": ROOT,
  "channel_id": CHANNEL,
  "root_id": "",
  "message": "hello root",
  "user_id": "u1",
}
POSTS["post-reply-1"] = {
  "id": "post-reply-1",
  "channel_id": CHANNEL,
  "root_id": ROOT,
  "message": "reply one",
  "user_id": "u2",
}
created = []

class H(BaseHTTPRequestHandler):
  def log_message(self, *a):
    pass
  def _auth(self):
    a = self.headers.get("Authorization", "")
    return a == f"Bearer {TOKEN}"
  def _read(self):
    n = int(self.headers.get("Content-Length", 0))
    return self.rfile.read(n).decode() if n else ""
  def _json(self, code, obj):
    b = json.dumps(obj).encode()
    self.send_response(code)
    self.send_header("Content-Type", "application/json")
    self.send_header("Content-Length", str(len(b)))
    self.end_headers()
    self.wfile.write(b)
  def do_GET(self):
    if not self._auth():
      return self._json(401, {"message": "invalid token"})
    p = self.path.split("?", 1)[0]
    if p.endswith("/thread"):
      pid = p.split("/")[-2]
      order = [ROOT, "post-reply-1"] if pid == ROOT else [pid]
      posts = {k: POSTS[k] for k in order if k in POSTS}
      return self._json(200, {"order": order, "posts": posts})
    if "/posts/" in p:
      pid = p.rstrip("/").split("/")[-1]
      if pid in POSTS:
        return self._json(200, POSTS[pid])
      return self._json(404, {"message": "not found"})
    if "/channels/name/" in p:
      return self._json(200, {"id": CHANNEL, "name": "it"})
    return self._json(404, {"message": "nope"})
  def do_POST(self):
    if not self._auth():
      return self._json(401, {"message": "invalid token"})
    body = json.loads(self._read() or "{}")
    created.append(body)
    pid = f"post-new-{len(created)}"
    POSTS[pid] = {"id": pid, **body, "user_id": "op"}
    open(os.environ["CREATED_PATH"], "w").write(json.dumps(created))
    return self._json(201, POSTS[pid])

port = int(os.environ["PORT"])
HTTPServer(("127.0.0.1", port), H).serve_forever()
PY

PORT=8765
export PORT
export CREATED_PATH="$TMP/created.json"
echo '[]' >"$CREATED_PATH"
export FAKE_TOKEN=test-token-only
python3 "$TMP/server.py" &
SRV_PID=$!
sleep 0.3

export OPERATOR_KIT_BASE_URL="http://127.0.0.1:${PORT}"
export OPERATOR_KIT_TOKEN="$FAKE_TOKEN"
export OPERATOR_KIT_TEAM=team1

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok: $*"; }

# 1) thread-read returns whole thread
PERMA="https://threads.test.example/team1/pl/post-root-1"
out="$("$CHAT" thread-read "$PERMA")"
echo "$out" | python3 -c 'import json,sys; d=json.load(sys.stdin); assert "post-root-1" in d["posts"] and "post-reply-1" in d["posts"], d' \
  || fail "thread-read incomplete"
pass "thread-read whole thread"

# 2) post carries marker
"$CHAT" post "$PERMA" "please verify email" >/dev/null
python3 - "$CREATED_PATH" <<'PY' || fail "marker missing"
import json,sys
created=json.load(open(sys.argv[1]))
assert created, "no posts"
m=created[-1]["message"]
assert "_(via Claude Code)_" in m, m
assert m.strip().endswith("_(via Claude Code)_")
assert created[-1].get("root_id")=="post-root-1"
print("marker ok")
PY
pass "post marker + root_id"

# 3) missing token fails, no fallback
unset OPERATOR_KIT_TOKEN
export OPERATOR_KIT_TOKEN_FILE="$TMP/empty-token"
: >"$OPERATOR_KIT_TOKEN_FILE"
if "$CHAT" thread-read "$PERMA" >/dev/null 2>"$TMP/err"; then
  fail "expected missing token failure"
fi
grep -qi 'no mm-pat\|empty\|token' "$TMP/err" || fail "error should mention token: $(cat "$TMP/err")"
pass "missing token fails"

# 4) cross-host refused
export OPERATOR_KIT_TOKEN="$FAKE_TOKEN"
if "$CHAT" post --host other.example "$PERMA" "x" >/dev/null 2>"$TMP/err2"; then
  fail "expected cross-host refuse"
fi
grep -qi 'cross-host' "$TMP/err2" || fail "expected cross-host message: $(cat "$TMP/err2")"
pass "cross-host refused"

echo "ALL operator-kit tests passed"
