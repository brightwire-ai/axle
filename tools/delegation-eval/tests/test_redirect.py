"""Delegation eval urllib client drops Authorization when a redirect changes origin."""

from __future__ import annotations

import json
import sys
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

TOOL_DIR = Path(__file__).resolve().parent.parent
if str(TOOL_DIR) not in sys.path:
    sys.path.insert(0, str(TOOL_DIR))

from delegation_eval.runner import make_openai_invoker  # noqa: E402
from delegation_eval.suite import EvalPrompt  # noqa: E402

TOKEN = "delegation-redirect-token-0123456789"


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
        body = json.dumps(
            {
                "choices": [{"message": {"content": "ok", "tool_calls": []}}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1},
            }
        ).encode()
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


class DelegationRedirectTest(unittest.TestCase):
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
        invoke = make_openai_invoker(base_url=self.origin_url, api_key=TOKEN)
        prompt = EvalPrompt(
            id="p1",
            category="direct_main",
            prompt="hello",
            expected_action="direct",
            expected_specialists=(),
            claimed_domain=False,
        )
        invoke(prompt, "system", {"type": "function"}, "model")
        self.assertTrue(_Capture.seen, "redirect target received no request")
        self.assertIsNone(_Capture.seen[-1]["authorization"])
        self.assertNotIn(TOKEN, str(_Capture.seen))

    def test_get_redirect_drops_authorization(self):
        from delegation_eval.httputil import urlopen

        req = urllib.request.Request(
            self.origin_url + "/probe",
            headers={"Authorization": f"Bearer {TOKEN}"},
            method="GET",
        )
        with urlopen(req, timeout=5) as resp:
            resp.read()
        self.assertTrue(_Capture.seen, "redirect target received no request")
        self.assertIsNone(_Capture.seen[-1]["authorization"])
