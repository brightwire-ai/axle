"""Eval harness urllib clients drop Authorization when a redirect changes origin."""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from modeleval.router_fixtures import remote_classifier
from modeleval.toolsafe import remote_call

TOKEN = "modeleval-redirect-token-0123456789"


class _Capture(BaseHTTPRequestHandler):
    seen = []

    def log_message(self, *_args):
        return

    def _record(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        type(self).seen.append(
            {
                "method": self.command,
                "authorization": self.headers.get("Authorization"),
                "body": raw,
            }
        )
        if self.path.startswith("/auto_router/"):
            payload = {"routing_decision": {"model": "small"}}
        else:
            payload = {
                "choices": [{"message": {"content": "pong"}, "finish_reason": "stop"}]
            }
        body = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = _record
    do_POST = _record


def _redirector(target):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            return

        def _redirect(self):
            length = int(self.headers.get("Content-Length") or 0)
            if length:
                self.rfile.read(length)
            self.send_response(302)
            self.send_header("Location", target + self.path)
            self.send_header("Content-Length", "0")
            self.end_headers()

        do_GET = _redirect
        do_POST = _redirect

    return Handler


def _servers():
    _Capture.seen = []
    capture = ThreadingHTTPServer(("127.0.0.1", 0), _Capture)
    threading.Thread(target=capture.serve_forever, daemon=True).start()
    capture_url = f"http://127.0.0.1:{capture.server_address[1]}"
    origin = ThreadingHTTPServer(("127.0.0.1", 0), _redirector(capture_url))
    threading.Thread(target=origin.serve_forever, daemon=True).start()
    origin_url = f"http://127.0.0.1:{origin.server_address[1]}"
    return origin, capture, origin_url


def test_toolsafe_post_redirect_drops_authorization():
    origin, capture, origin_url = _servers()
    try:
        remote_call(origin_url, TOKEN)("alias", {"messages": []})
        assert _Capture.seen, "redirect target received no request"
        assert _Capture.seen[-1]["authorization"] is None
        assert TOKEN not in str(_Capture.seen)
    finally:
        origin.shutdown()
        capture.shutdown()
        origin.server_close()
        capture.server_close()


def test_router_classifier_post_redirect_drops_authorization():
    origin, capture, origin_url = _servers()
    try:
        remote_classifier(origin_url, TOKEN, {}, "small")(
            {"messages": [{"role": "user", "content": "hi"}]}
        )
        assert _Capture.seen, "redirect target received no request"
        assert _Capture.seen[-1]["authorization"] is None
        assert TOKEN not in str(_Capture.seen)
    finally:
        origin.shutdown()
        capture.shutdown()
        origin.server_close()
        capture.server_close()


def test_get_redirect_drops_authorization():
    import urllib.request

    from modeleval.httputil import urlopen

    origin, capture, origin_url = _servers()
    try:
        req = urllib.request.Request(
            origin_url + "/probe",
            headers={"Authorization": f"Bearer {TOKEN}"},
            method="GET",
        )
        with urlopen(req, timeout=5) as resp:
            resp.read()
        assert _Capture.seen, "redirect target received no request"
        assert _Capture.seen[-1]["authorization"] is None
    finally:
        origin.shutdown()
        capture.shutdown()
        origin.server_close()
        capture.server_close()
