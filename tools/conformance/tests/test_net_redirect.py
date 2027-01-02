"""Authenticated urllib requests must not forward Authorization across an origin change."""

import os
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

from conformance.net import Net  # noqa: E402

TOKEN = "conformance-redirect-token-0123456789"


class _Capture(BaseHTTPRequestHandler):
    seen = []

    def log_message(self, *_args):
        return

    def _record(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        type(self).seen.append(
            {
                "method": self.command,
                "path": self.path,
                "authorization": self.headers.get("Authorization"),
            }
        )
        body = b'{"ok":true}'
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


class NetRedirectTest(unittest.TestCase):
    def setUp(self):
        _Capture.seen = []
        self.capture = ThreadingHTTPServer(("127.0.0.1", 0), _Capture)
        threading.Thread(target=self.capture.serve_forever, daemon=True).start()
        self.addCleanup(self.capture.shutdown)
        self.addCleanup(self.capture.server_close)
        capture_url = f"http://127.0.0.1:{self.capture.server_address[1]}"
        self.origin = ThreadingHTTPServer(("127.0.0.1", 0), _redirector(capture_url))
        threading.Thread(target=self.origin.serve_forever, daemon=True).start()
        self.addCleanup(self.origin.shutdown)
        self.addCleanup(self.origin.server_close)
        self.origin_url = f"http://127.0.0.1:{self.origin.server_address[1]}"
        self.net = Net()

    def _assert_stripped(self, method):
        res = self.net.request(
            method,
            self.origin_url + "/probe",
            headers={"authorization": f"Bearer {TOKEN}"},
            body={"ping": True} if method == "POST" else None,
        )
        self.assertEqual(res.status, 200, res.error or res.text())
        self.assertTrue(_Capture.seen, "redirect target received no request")
        self.assertIsNone(
            _Capture.seen[-1]["authorization"],
            f"{method} redirect forwarded Authorization to another origin",
        )
        self.assertNotIn(TOKEN, str(_Capture.seen))

    def test_get_redirect_drops_authorization_on_origin_change(self):
        self._assert_stripped("GET")

    def test_post_redirect_drops_authorization_on_origin_change(self):
        self._assert_stripped("POST")
