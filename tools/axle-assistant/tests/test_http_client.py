"""Poller HTTP client: redirect header handling, body cap, and mcpBase URL checks."""

import json
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import axle_assistant as aa  # noqa: E402


def _serve(handler):
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server


class PollerHttpClientTest(unittest.TestCase):
    def cfg(self, base):
        return {
            "mcpBase": base,
            "responder": "claude-code",
            "tokenCommand": ["print-token"],
            "harness": ["claude", "-p"],
        }

    def test_mcpbase_requires_https_except_loopback(self):
        aa.load_config_dict(self.cfg("https://mcp.example.test"))
        aa.load_config_dict(self.cfg("http://127.0.0.1:9"))
        aa.load_config_dict(self.cfg("http://localhost:9"))
        aa.load_config_dict(self.cfg("http://[::1]:9"))
        for bad in (
            "http://mcp.example.test",
            "http://example.test",
            "ftp://mcp.example.test",
            "mcp.example.test",
        ):
            with self.subTest(bad=bad):
                with self.assertRaises(aa.ConfigError):
                    aa.load_config_dict(self.cfg(bad))

    def test_redirect_does_not_forward_authorization(self):
        seen = {"auth": "unset"}

        class Dest(BaseHTTPRequestHandler):
            def do_GET(self):
                seen["auth"] = self.headers.get("authorization")
                raw = json.dumps({"ok": True}).encode()
                self.send_response(200)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def log_message(self, fmt, *args):
                return

        dest = _serve(Dest)
        dest_url = f"http://127.0.0.1:{dest.server_address[1]}/landed"

        class Src(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(302)
                self.send_header("location", dest_url)
                self.end_headers()

            def log_message(self, fmt, *args):
                return

        src = _serve(Src)
        try:
            status, body = aa.http_json(
                {"mcpBase": f"http://127.0.0.1:{src.server_address[1]}"},
                "secret-bearer",
                "GET",
                "/start",
            )
            self.assertEqual(status, 200)
            self.assertEqual(body, {"ok": True})
            self.assertIsNone(seen["auth"])
        finally:
            src.shutdown()
            src.server_close()
            dest.shutdown()
            dest.server_close()

    def test_response_body_is_capped(self):
        limit = getattr(aa, "MAX_HTTP_BODY", 8 * 1024 * 1024)
        response = mock.MagicMock(status=200)
        response.read.return_value = b"x" * (limit + 1)
        response.__enter__.return_value = response
        with mock.patch.object(aa._OPENER, "open", return_value=response):
            with self.assertRaises(aa.HttpStatusError):
                aa.http_json({"mcpBase": "http://127.0.0.1"}, "tok", "GET", "/me")
        response.read.assert_called()
        args, _kwargs = response.read.call_args
        self.assertTrue(args, "body read must pass a size bound")
        self.assertLessEqual(args[0], limit + 1)


if __name__ == "__main__":
    unittest.main()
