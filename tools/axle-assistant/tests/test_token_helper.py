"""The client-credentials helper prints only the access token."""

from __future__ import annotations

import importlib.util
import io
import json
import subprocess
import unittest
import urllib.error
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

_PATH = (
    Path(__file__).resolve().parents[1]
    / "examples"
    / "print-client-credentials-token.py"
)
_spec = importlib.util.spec_from_file_location("print_client_credentials_token", _PATH)
helper = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(helper)

SECRET = "generated-client-secret-value"
TOKEN = "header.payload.sig"


class Response:
    def __init__(self, body: bytes):
        self._body = body

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


def keychain_ok(argv, capture_output, text):
    assert argv[:3] == ["security", "find-generic-password", "-s"]
    return subprocess.CompletedProcess(argv, 0, stdout=SECRET + "\n", stderr="")


class TokenHelperTest(unittest.TestCase):
    def test_prints_only_the_access_token(self):
        seen = {}

        def urlopen(req, timeout):
            seen["url"] = req.full_url
            seen["body"] = req.data.decode()
            self.assertNotIn(SECRET, req.full_url)
            return Response(
                json.dumps(
                    {
                        "access_token": TOKEN,
                        "token_type": "Bearer",
                        "refresh_token": "nope",
                    }
                ).encode()
            )

        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = helper.main(
                [
                    "--issuer",
                    "https://auth.example.test/realms/hub",
                    "--client-id",
                    "axle-responder-claude-code",
                ],
                run=keychain_ok,
                urlopen=urlopen,
            )
        self.assertEqual(code, 0)
        self.assertEqual(out.getvalue(), TOKEN + "\n")
        self.assertNotIn(SECRET, out.getvalue())
        self.assertNotIn("refresh_token", out.getvalue())
        self.assertEqual(err.getvalue(), "")
        self.assertEqual(
            seen["url"],
            "https://auth.example.test/realms/hub/protocol/openid-connect/token",
        )
        self.assertIn("grant_type=client_credentials", seen["body"])
        self.assertIn(SECRET, seen["body"])

    def test_failure_does_not_print_the_secret(self):
        def urlopen(req, timeout):
            raise urllib.error.HTTPError(
                req.full_url,
                401,
                "unauthorized",
                hdrs=None,
                fp=io.BytesIO(b'{"error":"invalid_client"}'),
            )

        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            code = helper.main(
                [
                    "--issuer",
                    "https://auth.example.test/realms/hub",
                    "--client-id",
                    "axle-responder-claude-code",
                ],
                run=keychain_ok,
                urlopen=urlopen,
            )
        self.assertEqual(code, 1)
        self.assertEqual(out.getvalue(), "")
        self.assertNotIn(SECRET, err.getvalue())
        self.assertIn("401", err.getvalue())

    def test_secret_service_store_uses_secret_tool(self):
        seen = {}

        def secret_tool(argv, capture_output, text):
            seen["argv"] = argv
            return subprocess.CompletedProcess(argv, 0, stdout=SECRET, stderr="")

        def urlopen(req, timeout):
            return Response(json.dumps({"access_token": TOKEN}).encode())

        out = io.StringIO()
        with redirect_stdout(out), redirect_stderr(io.StringIO()):
            code = helper.main(
                [
                    "--issuer",
                    "https://auth.example.test/realms/hub",
                    "--client-id",
                    "axle-responder-codex",
                    "--keychain-service",
                    "axle-responder-codex.hub",
                    "--store",
                    "secret-service",
                ],
                run=secret_tool,
                urlopen=urlopen,
            )
        self.assertEqual(code, 0)
        self.assertEqual(out.getvalue(), TOKEN + "\n")
        self.assertEqual(
            seen["argv"],
            [
                "secret-tool",
                "lookup",
                "service",
                "axle-responder-codex.hub",
                "account",
                "client-secret",
            ],
        )

    def test_issuer_rejects_userinfo(self):
        with self.assertRaises(helper.TokenError):
            helper.token_endpoint("https://user:secret@auth.example.test/realms/hub")


if __name__ == "__main__":
    unittest.main()
