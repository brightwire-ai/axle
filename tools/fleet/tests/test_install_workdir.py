"""Install work directory privacy, secret-file writes, registry token cleanup, and llm_probe redirects."""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
LIB = ROOT / "fleet-template" / "tools" / "install" / "lib.sh"
PROBE = ROOT / "fleet-template" / "tools" / "install" / "llm_probe.py"
TOKEN = "llm-probe-redirect-token-0123456789"


def _source_lib(env, script):
    merged = {**os.environ, **env}
    return subprocess.run(
        ["bash", "-c", f'. "{LIB}"; {script}'],
        env=merged,
        capture_output=True,
        text=True,
    )


class InstallWorkdirTest(unittest.TestCase):
    def test_unset_run_creates_a_private_temp_directory(self):
        env = {
            k: v
            for k, v in os.environ.items()
            if k not in ("RUN", "RUNNER_TEMP", "GITHUB_ACTIONS")
        }
        r = subprocess.run(
            [
                "bash",
                "-c",
                f'. "{LIB}"; python3 -c \'import os,stat,sys; p=os.environ["RUN"]; st=os.lstat(p); '
                "sys.exit(0 if stat.S_ISDIR(st.st_mode) and st.st_uid==os.getuid() and (st.st_mode & 0o077)==0 else 1)'; "
                'printf "%s\\n" "$RUN"',
            ],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        path = r.stdout.strip().splitlines()[-1]
        self.addCleanup(lambda: subprocess.run(["rm", "-rf", path], check=False))
        self.assertNotEqual(path, "/tmp/axle-install")
        self.assertTrue(os.path.isdir(path), path)
        mode = stat.S_IMODE(os.lstat(path).st_mode)
        self.assertEqual(mode, 0o700)
        self.assertEqual(os.lstat(path).st_uid, os.getuid())

    def test_github_actions_unset_run_uses_the_legacy_private_directory(self):
        legacy = Path("/tmp/axle-install")
        existed = legacy.exists()
        previous_mode = stat.S_IMODE(legacy.lstat().st_mode) if existed else None
        env = {k: v for k, v in os.environ.items() if k != "RUN"}
        env["GITHUB_ACTIONS"] = "true"
        r = subprocess.run(
            ["bash", "-c", f'. "{LIB}"; printf "%s\\n" "$RUN"'],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip().splitlines()[-1], "/tmp/axle-install")
        st = legacy.lstat()
        self.assertTrue(stat.S_ISDIR(st.st_mode))
        self.assertEqual(st.st_uid, os.getuid())
        self.assertEqual(stat.S_IMODE(st.st_mode) & 0o022, 0)
        if not existed:
            self.assertEqual(stat.S_IMODE(st.st_mode), 0o700)
            self.addCleanup(
                lambda: subprocess.run(["rm", "-rf", str(legacy)], check=False)
            )
        elif previous_mode is not None:
            self.addCleanup(lambda: os.chmod(legacy, previous_mode))

    def test_github_actions_refuses_a_world_writable_legacy_directory(self):
        legacy = Path("/tmp/axle-install")
        existed = legacy.exists()
        previous_mode = stat.S_IMODE(legacy.lstat().st_mode) if existed else None
        if not existed:
            legacy.mkdir(mode=0o700)
        os.chmod(legacy, 0o777)

        def restore():
            if existed and previous_mode is not None:
                os.chmod(legacy, previous_mode)
            elif not existed:
                subprocess.run(["rm", "-rf", str(legacy)], check=False)

        self.addCleanup(restore)
        env = {k: v for k, v in os.environ.items() if k != "RUN"}
        env["GITHUB_ACTIONS"] = "true"
        r = subprocess.run(
            ["bash", "-c", f'. "{LIB}"; printf "%s\\n" "$RUN"'],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(r.returncode, 0, r.stdout)
        self.assertRegex(r.stderr.lower(), r"writ|mode|permission")

    def test_caller_run_must_be_owned_and_not_group_or_world_writable(self):
        with tempfile.TemporaryDirectory() as tmp:
            wide = Path(tmp) / "wide"
            wide.mkdir()
            os.chmod(wide, 0o777)
            r = _source_lib({"RUN": str(wide)}, 'printf "%s\\n" "$RUN"')
            self.assertNotEqual(r.returncode, 0, r.stdout)
            self.assertRegex(r.stderr.lower(), r"own|writ|mode|permission")

    def test_secret_write_refuses_a_symlink(self):
        with tempfile.TemporaryDirectory() as tmp:
            run = Path(tmp) / "run"
            run.mkdir(mode=0o700)
            target = Path(tmp) / "outside"
            target.write_text("keep-me")
            link = run / "secret"
            link.symlink_to(target)
            defined = _source_lib({"RUN": str(run)}, "type write_private >/dev/null")
            self.assertEqual(defined.returncode, 0, defined.stderr)
            r = _source_lib(
                {"RUN": str(run)},
                f'printf "token-value" | write_private "{link}"',
            )
            self.assertNotEqual(r.returncode, 0, r.stdout + r.stderr)
            self.assertEqual(target.read_text(), "keep-me")

    def test_registry_token_file_is_removed_after_helm_login(self):
        sys.path.insert(0, str(HERE))
        from test_install_steps import Seat

        seat = Seat(self)
        mint = seat.tmp / "mint.sh"
        mint.write_text(
            '#!/usr/bin/env bash\nwhile [ $# -gt 0 ]; do [ "$1" = --report ] && echo "| x | random | created |" > "$2"; shift; done\n'
        )
        r = seat.step("secrets.sh", MINT=str(mint))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("helm registry login", seat.calls())
        self.assertFalse(
            (seat.run_dir / "acr-token").exists(),
            "registry token file remained after helm login",
        )

    def test_repo_secrets_removes_the_registry_token_file(self):
        sys.path.insert(0, str(HERE))
        from test_install_steps import SECRET, Seat

        seat = Seat(self)
        for k in ("ID", "INSTALL-ID", "PRIVATE-KEY"):
            seat.kv("kv-ax1-admin", f"admin--GITHUB-APP-{k}", SECRET)
        r = seat.step("repo-secrets.sh")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertFalse(
            (seat.run_dir / "acr-token").exists(),
            "registry token file remained after repo-secrets.sh",
        )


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
            {"choices": [{"message": {"content": "pong"}, "finish_reason": "stop"}]}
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


class LlmProbeRedirectTest(unittest.TestCase):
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
        sys.path.insert(0, str(PROBE.parent))
        import llm_probe

        self.probe = llm_probe

    def test_post_redirect_drops_authorization(self):
        status, _data, _text = self.probe.request(
            self.origin_url, TOKEN, "/v1/chat/completions", {"model": "auto"}, 5
        )
        self.assertEqual(status, 200)
        self.assertTrue(_Capture.seen, "redirect target received no request")
        self.assertIsNone(_Capture.seen[-1]["authorization"])
        self.assertNotIn(TOKEN, str(_Capture.seen))

    def test_get_redirect_drops_authorization(self):
        import urllib.request

        req = urllib.request.Request(
            self.origin_url + "/probe",
            headers={"Authorization": f"Bearer {TOKEN}"},
            method="GET",
        )
        with self.probe.urlopen(req, timeout=5) as resp:
            resp.read()
        self.assertTrue(_Capture.seen, "redirect target received no request")
        self.assertIsNone(_Capture.seen[-1]["authorization"])
