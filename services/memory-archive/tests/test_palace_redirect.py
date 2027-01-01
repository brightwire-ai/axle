"""Palace hub client: redirects are not followed and never receive the bearer."""

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from memory_archive.palace import PalaceHub, PalaceHubError

TOKEN = "hub-bearer-token-value"


def test_palace_hub_does_not_send_the_bearer_on_a_redirect():
    seen = {"redirect_auth": None, "target_auth": "unset", "target_hits": 0}

    class TargetHandler(BaseHTTPRequestHandler):
        def do_POST(self):
            seen["target_hits"] += 1
            seen["target_auth"] = self.headers.get("Authorization")
            length = int(self.headers.get("content-length") or 0)
            self.rfile.read(length)
            body = json.dumps({"jsonrpc": "2.0", "id": 1, "result": {}}).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, fmt, *args):
            return

    target = ThreadingHTTPServer(("127.0.0.1", 0), TargetHandler)
    target_thread = threading.Thread(target=target.serve_forever, daemon=True)
    target_thread.start()
    target_url = f"http://127.0.0.1:{target.server_address[1]}/mcp"

    class RedirectHandler(BaseHTTPRequestHandler):
        def do_POST(self):
            seen["redirect_auth"] = self.headers.get("Authorization")
            length = int(self.headers.get("content-length") or 0)
            self.rfile.read(length)
            self.send_response(302)
            self.send_header("Location", target_url)
            self.send_header("content-length", "0")
            self.end_headers()

        def log_message(self, fmt, *args):
            return

    redirect = ThreadingHTTPServer(("127.0.0.1", 0), RedirectHandler)
    redirect_thread = threading.Thread(target=redirect.serve_forever, daemon=True)
    redirect_thread.start()
    try:
        hub = PalaceHub(f"http://127.0.0.1:{redirect.server_address[1]}/mcp", TOKEN)
        with pytest.raises(PalaceHubError):
            hub.get_drawer("d1")
        assert seen["redirect_auth"] == f"Bearer {TOKEN}"
        assert seen["target_hits"] == 0
        assert seen["target_auth"] == "unset"
    finally:
        redirect.shutdown()
        redirect.server_close()
        target.shutdown()
        target.server_close()
