"""Unit tests for release_gate.py and release_testbed_wake.sh (#1908)."""

import contextlib
import http.server
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
from datetime import datetime
from pathlib import Path
from unittest import TestCase, main
from zoneinfo import ZoneInfo

SCRIPTS_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPTS_DIR))


def run_git(repo: Path, *args: str) -> str:
    res = subprocess.run(
        ["git", "-C", str(repo), *args],
        check=True,
        capture_output=True,
        text=True,
    )
    return res.stdout.strip()


def make_comment(author: str, body: str, created_at: str) -> dict:
    return {
        "id": abs(hash((author, created_at, body))) % 10**9,
        "user": {"login": author},
        "created_at": created_at,
        "body": body,
    }


def make_report(
    build: str,
    result: str = "pass",
    deployment: str = "the testbed deployment",
) -> str:
    return (
        "[hub-agent]\n\n"
        "## Report\n"
        f"deployment: {deployment}\n"
        "subject: https://github.com/example-org/axle/issues/1708\n"
        f"build: {build}\n"
        f"result: {result}\n\n"
        "### Checked\n"
        "- conformance: pass\n"
    )


def make_hub_verify(
    build: str,
    status: str = "PASS",
    deployment: str = "the testbed deployment",
    issue: str = "https://github.com/example-org/axle/issues/1708",
    marker: str = "[hub-agent]",
    extra_headers: str = "",
) -> str:
    prefix = f"{marker}\n\n" if marker else ""
    build_line = f"build: {build}\n" if build is not None else ""
    return (
        f"{prefix}"
        f"## hub-verify: {status}\n"
        f"deployment: {deployment}\n"
        f"issue: {issue}\n"
        f"{build_line}"
        f"{extra_headers}\n"
        "### Checked\n"
        "- conformance: pass\n"
    )


class ReleaseGateTest(TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.repo = self.tmp / "repo"
        self.repo.mkdir()
        run_git(self.repo, "init", "-q", "-b", "main")
        run_git(self.repo, "config", "user.name", "Tester")
        run_git(self.repo, "config", "user.email", "tester@example.test")
        (self.repo / "README.md").write_text("init\n")
        run_git(self.repo, "add", "README.md")
        run_git(self.repo, "commit", "-qm", "init")
        run_git(self.repo, "tag", "v0.1.0")

        self.digest = "sha256:" + "a" * 64
        self.manifest = self.tmp / "release.json"
        self.manifest.write_text(
            json.dumps(
                {
                    "version": "0.0.0-dev.20261208120000",
                    "commit": "1" * 40,
                }
            )
        )

    def commit_file_and_tag(self, relpath: str, content: str, tag: str):
        p = self.repo / relpath
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content)
        run_git(self.repo, "add", relpath)
        run_git(self.repo, "commit", "-qm", f"add {relpath}")
        run_git(self.repo, "tag", tag)

    def test_passes_with_verified_version_report_for_non_gcp_diff(self):
        import release_gate

        self.commit_file_and_tag("services/mcp/outlook/src/a.ts", "x\n", "v0.2.0")
        comments = [
            make_comment(
                "axle-hub-agent[bot]",
                make_report("0.0.0-dev.20261208120000", "pass"),
                "2026-12-08T12:15:00Z",
            )
        ]
        ok, msg = release_gate.evaluate_release_gate(
            manifest_path=self.manifest,
            manifest_digest=self.digest,
            tag="v0.2.0",
            comments=comments,
            allowed_reporters={"axle-hub-agent[bot]"},
            git_dir=self.repo,
        )
        self.assertTrue(ok, msg)
        self.assertIn("verified", msg.lower())

    def test_hub_verify_pass_matches_version_and_digest(self):
        import release_gate

        self.commit_file_and_tag("services/mcp/outlook/src/a.ts", "x\n", "v0.2.0")
        version_comments = [
            make_comment(
                "axle-hub-agent[bot]",
                make_hub_verify("0.0.0-dev.20261208120000", "PASS"),
                "2026-12-08T12:15:00Z",
            )
        ]
        ok, msg = release_gate.evaluate_release_gate(
            manifest_path=self.manifest,
            manifest_digest=self.digest,
            tag="v0.2.0",
            comments=version_comments,
            allowed_reporters={"axle-hub-agent[bot]"},
            git_dir=self.repo,
        )
        self.assertTrue(ok, msg)
        self.assertIn("verified", msg.lower())

        digest_comments = [
            make_comment(
                "axle-hub-agent[bot]",
                make_hub_verify(f"ghcr.io/example/releases@{self.digest}", "PASS"),
                "2026-12-08T12:20:00Z",
            )
        ]
        ok, msg = release_gate.evaluate_release_gate(
            manifest_path=self.manifest,
            manifest_digest=self.digest,
            tag="v0.2.0",
            comments=digest_comments,
            allowed_reporters={"axle-hub-agent[bot]"},
            git_dir=self.repo,
        )
        self.assertTrue(ok, msg)
        self.assertIn("verified", msg.lower())

    def test_hub_verify_fail_and_blocked_block_release(self):
        import release_gate

        self.commit_file_and_tag("services/sidecar/index.js", "x\n", "v0.2.0")
        for status, expected in (("FAIL", "fail"), ("BLOCKED", "blocked")):
            comments = [
                make_comment(
                    "axle-hub-agent[bot]",
                    make_hub_verify("0.0.0-dev.20261208120000", status),
                    "2026-12-08T12:15:00Z",
                )
            ]
            ok, msg = release_gate.evaluate_release_gate(
                manifest_path=self.manifest,
                manifest_digest=self.digest,
                tag="v0.2.0",
                comments=comments,
                allowed_reporters={"axle-hub-agent[bot]"},
                git_dir=self.repo,
            )
            self.assertFalse(ok, msg)
            self.assertIn(expected, msg.lower())

    def test_hub_verify_latest_status_overrides_earlier(self):
        import release_gate

        self.commit_file_and_tag("services/sidecar/index.js", "x\n", "v0.2.0")
        pass_then_fail = [
            make_comment(
                "axle-hub-agent[bot]",
                make_hub_verify("0.0.0-dev.20261208120000", "PASS"),
                "2026-12-08T12:10:00Z",
            ),
            make_comment(
                "axle-hub-agent[bot]",
                make_hub_verify("0.0.0-dev.20261208120000", "FAIL"),
                "2026-12-08T12:20:00Z",
            ),
        ]
        ok, msg = release_gate.evaluate_release_gate(
            manifest_path=self.manifest,
            manifest_digest=self.digest,
            tag="v0.2.0",
            comments=pass_then_fail,
            allowed_reporters={"axle-hub-agent[bot]"},
            git_dir=self.repo,
        )
        self.assertFalse(ok, msg)
        self.assertIn("fail", msg.lower())

        fail_then_pass = [
            make_comment(
                "axle-hub-agent[bot]",
                make_hub_verify("0.0.0-dev.20261208120000", "FAIL"),
                "2026-12-08T12:10:00Z",
            ),
            make_comment(
                "axle-hub-agent[bot]",
                make_hub_verify("0.0.0-dev.20261208120000", "PASS"),
                "2026-12-08T12:25:00Z",
            ),
        ]
        ok, msg = release_gate.evaluate_release_gate(
            manifest_path=self.manifest,
            manifest_digest=self.digest,
            tag="v0.2.0",
            comments=fail_then_pass,
            allowed_reporters={"axle-hub-agent[bot]"},
            git_dir=self.repo,
        )
        self.assertTrue(ok, msg)
        self.assertIn("verified", msg.lower())

    def test_hub_verify_ignores_malformed_headings_and_missing_build_or_marker(self):
        import release_gate

        malformed = [
            make_hub_verify("0.0.0-dev.20261208120000", "UNKNOWN"),
            make_hub_verify("0.0.0-dev.20261208120000", ""),
            make_hub_verify("0.0.0-dev.20261208120000", "PASSED"),
            make_hub_verify("0.0.0-dev.20261208120000", "PASS extra"),
            make_hub_verify("0.0.0-dev.20261208120000", "pass"),
            "[hub-agent]\n\n## hub-verify:\nPASS\nbuild: 0.0.0-dev.20261208120000\n",
            make_hub_verify(None, "PASS"),
            make_hub_verify("", "PASS"),
            make_hub_verify("0.0.0-dev.20261208120000", "PASS", marker=""),
        ]
        for body in malformed:
            with self.subTest(body=body):
                self.assertIsNone(release_gate.parse_report_comment(body))

    def test_hub_verify_parses_headers_until_subsection_and_heading_wins(self):
        import release_gate

        body = (
            "[hub-agent]\n\n"
            "## hub-verify: FAIL\n"
            "deployment: the testbed deployment\n"
            "issue: https://github.com/example-org/axle/issues/1708\n"
            "build: 0.0.0-dev.20261208120000\n"
            "result: pass\n\n"
            "### Checked\n"
            "build: ignored-after-subsection\n"
            "result: pass\n"
        )
        parsed = release_gate.parse_report_comment(body)
        self.assertEqual(
            parsed,
            {
                "deployment": "the testbed deployment",
                "issue": "https://github.com/example-org/axle/issues/1708",
                "build": "0.0.0-dev.20261208120000",
                "result": "fail",
            },
        )
        self.assertEqual(
            release_gate.parse_report_comment(body.replace("\n", "\r\n")),
            parsed,
        )

    def test_hub_verify_rejects_untrusted_reporter(self):
        import release_gate

        self.commit_file_and_tag("services/sidecar/index.js", "x\n", "v0.2.0")
        comments = [
            make_comment(
                "random-user",
                make_hub_verify("0.0.0-dev.20261208120000", "PASS"),
                "2026-12-08T12:15:00Z",
            )
        ]
        ok, msg = release_gate.evaluate_release_gate(
            manifest_path=self.manifest,
            manifest_digest=self.digest,
            tag="v0.2.0",
            comments=comments,
            allowed_reporters={"axle-hub-agent[bot]"},
            git_dir=self.repo,
        )
        self.assertFalse(ok, msg)

    def test_passes_with_digest_match_and_ignores_partial_prefix(self):
        import release_gate

        self.commit_file_and_tag("charts/axle-hub/Chart.yaml", "v\n", "v0.2.0")
        comments = [
            make_comment(
                "axle-hub-agent[bot]",
                make_report("0.0.0-dev.2026120812000", "pass"),
                "2026-12-08T12:10:00Z",
            )
        ]
        ok, _ = release_gate.evaluate_release_gate(
            manifest_path=self.manifest,
            manifest_digest=self.digest,
            tag="v0.2.0",
            comments=comments,
            allowed_reporters={"axle-hub-agent[bot]"},
            git_dir=self.repo,
        )
        self.assertFalse(ok)

        comments.append(
            make_comment(
                "axle-hub-agent[bot]",
                make_report(f"ghcr.io/example/releases@{self.digest}", "pass"),
                "2026-12-08T12:20:00Z",
            )
        )
        ok, msg = release_gate.evaluate_release_gate(
            manifest_path=self.manifest,
            manifest_digest=self.digest,
            tag="v0.2.0",
            comments=comments,
            allowed_reporters={"axle-hub-agent[bot]"},
            git_dir=self.repo,
        )
        self.assertTrue(ok, msg)

    def test_ignores_untrusted_author_and_honors_latest_status(self):
        import release_gate

        self.commit_file_and_tag("services/sidecar/index.js", "x\n", "v0.2.0")
        comments = [
            make_comment(
                "random-user",
                make_report("0.0.0-dev.20261208120000", "pass"),
                "2026-12-08T12:10:00Z",
            )
        ]
        ok, _ = release_gate.evaluate_release_gate(
            manifest_path=self.manifest,
            manifest_digest=self.digest,
            tag="v0.2.0",
            comments=comments,
            allowed_reporters={"axle-hub-agent[bot]"},
            git_dir=self.repo,
        )
        self.assertFalse(ok)

        # Trusted pass followed by trusted fail -> fails closed
        comments.extend(
            [
                make_comment(
                    "axle-hub-agent[bot]",
                    make_report("0.0.0-dev.20261208120000", "pass"),
                    "2026-12-08T12:11:00Z",
                ),
                make_comment(
                    "axle-hub-agent[bot]",
                    make_report("0.0.0-dev.20261208120000", "fail"),
                    "2026-12-08T12:30:00Z",
                ),
            ]
        )
        ok, msg = release_gate.evaluate_release_gate(
            manifest_path=self.manifest,
            manifest_digest=self.digest,
            tag="v0.2.0",
            comments=comments,
            allowed_reporters={"axle-hub-agent[bot]"},
            git_dir=self.repo,
        )
        self.assertFalse(ok)
        self.assertIn("fail", msg.lower())

    def test_gcp_delta_requires_gcp_soak_or_report_while_docs_do_not(self):
        import release_gate

        self.commit_file_and_tag("terraform/gcp/main.tf", "# gcp\n", "v0.2.0")
        comments = [
            make_comment(
                "axle-hub-agent[bot]",
                make_report("0.0.0-dev.20261208120000", "pass"),
                "2026-12-08T12:15:00Z",
            )
        ]
        ok, msg = release_gate.evaluate_release_gate(
            manifest_path=self.manifest,
            manifest_digest=self.digest,
            tag="v0.2.0",
            comments=comments,
            allowed_reporters={"axle-hub-agent[bot]"},
            git_dir=self.repo,
        )
        self.assertFalse(ok)
        self.assertIn("terraform/gcp/main.tf", msg)

        ok, msg = release_gate.evaluate_release_gate(
            manifest_path=self.manifest,
            manifest_digest=self.digest,
            tag="v0.2.0",
            comments=comments,
            allowed_reporters={"axle-hub-agent[bot]"},
            gcp_soaked=True,
            git_dir=self.repo,
        )
        self.assertTrue(ok, msg)

        # Or a passing GCP soak report
        comments.append(
            make_comment(
                "axle-hub-agent[bot]",
                make_report(
                    "0.0.0-dev.20261208120000", "pass", deployment="gcp canary"
                ),
                "2026-12-08T12:40:00Z",
            )
        )
        ok, msg = release_gate.evaluate_release_gate(
            manifest_path=self.manifest,
            manifest_digest=self.digest,
            tag="v0.2.0",
            comments=comments,
            allowed_reporters={"axle-hub-agent[bot]"},
            gcp_soaked=False,
            git_dir=self.repo,
        )
        self.assertTrue(ok, msg)

    def test_docs_touching_gcp_name_do_not_require_gcp_soak(self):
        import release_gate

        self.commit_file_and_tag("docs/runbooks/gcp-notes.md", "doc\n", "v0.2.0")
        comments = [
            make_comment(
                "axle-hub-agent[bot]",
                make_report("0.0.0-dev.20261208120000", "pass"),
                "2026-12-08T12:15:00Z",
            )
        ]
        ok, msg = release_gate.evaluate_release_gate(
            manifest_path=self.manifest,
            manifest_digest=self.digest,
            tag="v0.2.0",
            comments=comments,
            allowed_reporters={"axle-hub-agent[bot]"},
            git_dir=self.repo,
        )
        self.assertTrue(ok, msg)

    def test_break_glass_requires_reason(self):
        import release_gate

        self.commit_file_and_tag("services/a.txt", "x\n", "v0.2.0")
        ok, _ = release_gate.evaluate_release_gate(
            manifest_path=self.manifest,
            manifest_digest=self.digest,
            tag="v0.2.0",
            comments=[],
            allowed_reporters=set(),
            break_glass=True,
            break_glass_reason="   ",
            git_dir=self.repo,
        )
        self.assertFalse(ok)

        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            ok, msg = release_gate.evaluate_release_gate(
                manifest_path=self.manifest,
                manifest_digest=self.digest,
                tag="v0.2.0",
                comments=[],
                allowed_reporters=set(),
                break_glass=True,
                break_glass_reason="Emergency CVE patch",
                git_dir=self.repo,
            )
        self.assertTrue(ok, msg)
        self.assertIn("Emergency CVE patch", msg)

    def test_main_uses_default_reporters_when_env_is_empty(self):
        import release_gate

        self.commit_file_and_tag("services/a.txt", "x\n", "v0.2.0")
        comments = [
            make_comment(
                "axle-hub-agent[bot]",
                make_report("0.0.0-dev.20261208120000", "pass"),
                "2026-12-08T12:15:00Z",
            )
        ]

        class CommentsHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_GET(self):
                payload = json.dumps(comments).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        server = http.server.HTTPServer(("127.0.0.1", 0), CommentsHandler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            env = {
                **os.environ,
                "GH_TOKEN": "tok-test",
                "GITHUB_API_URL": f"http://127.0.0.1:{server.server_address[1]}",
                "AXLE_TESTBED_ISSUE": "",
                "AXLE_TESTBED_REPORTERS": "",
            }
            old_env = os.environ.copy()
            os.environ.clear()
            os.environ.update(env)
            try:
                buf = io.StringIO()
                with contextlib.redirect_stdout(buf):
                    rc = release_gate.main(
                        [
                            "--manifest",
                            str(self.manifest),
                            "--digest",
                            self.digest,
                            "--tag",
                            "v0.2.0",
                            "--repo",
                            "example-org/axle",
                            "--git-dir",
                            str(self.repo),
                        ]
                    )
            finally:
                os.environ.clear()
                os.environ.update(old_env)
            self.assertEqual(rc, 0, buf.getvalue())
            self.assertIn("verified", buf.getvalue().lower())
        finally:
            server.shutdown()
            server.server_close()


class WakeHandler(http.server.BaseHTTPRequestHandler):
    received = []

    def log_message(self, *_args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        body = json.loads(self.rfile.read(length) or b"{}")
        WakeHandler.received.append(
            (self.path, self.headers.get("Authorization"), body)
        )
        self.send_response(204)
        self.end_headers()


class ReleaseTestbedWakeTest(TestCase):
    def setUp(self):
        WakeHandler.received = []
        self.server = http.server.HTTPServer(("127.0.0.1", 0), WakeHandler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.tmp = Path(tempfile.mkdtemp())
        self.manifest = self.tmp / "release.json"
        self.manifest.write_text(
            json.dumps({"version": "0.0.0-dev.20261208120000", "commit": "a" * 40})
        )

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def run_wake(self, dt_chicago: datetime, **env_overrides):
        epoch = str(int(dt_chicago.timestamp()))
        env = {
            **os.environ,
            "GITHUB_API_URL": f"http://127.0.0.1:{self.port}",
            "AXLE_TESTBED_DISPATCH_REPO": "example-org/testbed-fleet",
            "AXLE_TESTBED_DISPATCH_TOKEN": "tok-123",
            "AXLE_TESTBED_TZ": "America/Chicago",
            "AXLE_TESTBED_NOW_EPOCH": epoch,
            "GITHUB_SHA": "a" * 40,
            **env_overrides,
        }
        return subprocess.run(
            ["bash", str(SCRIPTS_DIR / "release_testbed_wake.sh"), str(self.manifest)],
            env=env,
            capture_output=True,
            text=True,
        )

    def test_skips_when_unconfigured(self):
        tz = ZoneInfo("America/Chicago")
        r = self.run_wake(
            datetime(2026, 12, 9, 10, 0, tzinfo=tz),
            AXLE_TESTBED_DISPATCH_REPO="",
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(WakeHandler.received, [])

    def test_skips_outside_awake_window(self):
        tz = ZoneInfo("America/Chicago")
        for closed_dt in [
            datetime(2026, 12, 12, 12, 0, tzinfo=tz),  # Saturday
            datetime(2026, 12, 7, 4, 15, tzinfo=tz),  # Monday before 04:30
            datetime(2026, 12, 11, 21, 5, tzinfo=tz),  # Friday after 21:00
        ]:
            r = self.run_wake(closed_dt)
            self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(WakeHandler.received, [])

    def test_dispatches_inside_awake_window(self):
        tz = ZoneInfo("America/Chicago")
        r = self.run_wake(datetime(2026, 12, 9, 10, 0, tzinfo=tz))
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(len(WakeHandler.received), 1)
        path, auth, body = WakeHandler.received[0]
        self.assertEqual(path, "/repos/example-org/testbed-fleet/dispatches")
        self.assertEqual(auth, "Bearer tok-123")
        self.assertEqual(body["event_type"], "axle-release-main")
        self.assertEqual(body["client_payload"]["version"], "0.0.0-dev.20261208120000")


if __name__ == "__main__":
    main()
