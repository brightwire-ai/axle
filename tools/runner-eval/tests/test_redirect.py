"""Runner eval dispatch drops Authorization when a redirect changes origin."""

from __future__ import annotations

import os
import sys
import tempfile
import threading
import unittest
import unittest.mock
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from runner_eval.__main__ import main as cli_main  # noqa: E402

TOKEN = "runner-eval-redirect-token-0123456789"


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


class RunnerEvalRedirectTest(unittest.TestCase):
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

    def test_post_redirect_drops_authorization(self):
        env = {
            "RUNNER_EVAL_DISPATCH_URL": self.origin_url + "/dispatch",
            "RUNNER_EVAL_TOKEN": TOKEN,
        }
        with (
            tempfile.TemporaryDirectory() as dest,
            unittest.mock.patch.dict(os.environ, env, clear=False),
        ):
            rc = cli_main(
                [
                    "hub",
                    "replay-overlay-identity",
                    "--dest",
                    dest,
                    "--card-id",
                    "123",
                    "--dispatch",
                ]
            )
        self.assertEqual(rc, 0)
        self.assertTrue(_Capture.seen, "redirect target received no request")
        self.assertIsNone(_Capture.seen[-1]["authorization"])
        self.assertNotIn(TOKEN, str(_Capture.seen))

    def test_get_redirect_drops_authorization(self):
        from runner_eval.httputil import urlopen

        req = urllib.request.Request(
            self.origin_url + "/probe",
            headers={"Authorization": f"Bearer {TOKEN}"},
            method="GET",
        )
        with urlopen(req, timeout=5) as resp:
            resp.read()
        self.assertTrue(_Capture.seen, "redirect target received no request")
        self.assertIsNone(_Capture.seen[-1]["authorization"])
