"""Tests for harness launch identity: harness_launch events, the version probe, and responder correlation."""

from __future__ import annotations

import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
import urllib.parse
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import axle_assistant as aa  # noqa: E402

SERVER_TOOLS = [
    "mention_queue_ack",
    "assistant_turn_get",
    "assistant_reply",
    "docs_read",
]
PROMPT_TEXT = "TOP_SECRET_PROMPT_TEXT_2673"
PRIOR_TEXT = "PRIOR_SECRET_CONVERSATION_2673"
BEARER_TOKEN = "secret-bearer-token-2673"
JWT_LIKE = "eyJhbGciOiJIUzI1NiJ9.payload2673.sig2673456789"
ENV_SECRET = "ENV_SECRET_VALUE_2673"
LEAK_MARKERS = (
    PROMPT_TEXT,
    PRIOR_TEXT,
    BEARER_TOKEN,
    "eyJhbGciOiJIUzI1NiJ9",
    ENV_SECRET,
)


class FakeEdge:
    def __init__(self, mentions=None):
        self.mentions = list(mentions or [])
        self.wait_queries = []
        self.heartbeats = []
        self.releases = []
        self.renews = []

    def __call__(self, cfg, token, method, path, body, timeout):
        if path == "/me":
            return 200, {
                "role": "hub-admin",
                "scopes": ["mentions:read", "mentions:ack"],
                "allowedTools": list(SERVER_TOOLS),
            }
        if path.startswith("/mentions/wait"):
            query = urllib.parse.urlsplit(path).query
            self.wait_queries.append(urllib.parse.parse_qs(query))
            return 200, {"mentions": list(self.mentions)}
        if path == "/mentions/heartbeat":
            self.heartbeats.append(body)
            return 200, {"ok": True}
        if path == "/mentions/release":
            self.releases.append(body)
            return 200, {"ok": True}
        if path == "/mentions/renew":
            self.renews.append(body)
            return 200, {"ok": True}
        raise aa.ConfigError(f"unexpected {method} {path}")


def multi_config(state_file: str, **extra) -> dict:
    raw = {
        "mcpBase": "http://127.0.0.1",
        "responder": "alpha",
        "tokenCommand": ["print-token"],
        "timeoutSeconds": 0,
        "heartbeatSeconds": 30,
        "stateFile": state_file,
        "harnesses": [
            {
                "name": "first-cursor",
                "provider": "cursor-agent",
                "authCheck": False,
                "harness": ["stub-cursor", "-p"],
                "allowedToolsFlag": None,
            },
            {
                "name": "second-codex",
                "provider": "codex",
                "authCheck": False,
                "command": ["stub-codex", "exec"],
                "allowedToolsFlag": None,
            },
        ],
    }
    raw.update(extra)
    return aa.load_config_dict(raw)


def single_config(harness: list[str], **extra) -> dict:
    raw = {
        "mcpBase": "http://127.0.0.1",
        "responder": "alpha",
        "tokenCommand": ["print-token"],
        "harness": harness,
        "timeoutSeconds": 0,
        "heartbeatSeconds": 30,
    }
    raw.update(extra)
    return aa.load_config_dict(raw)


def turn_row(post_id: str = "turn:" + "a" * 24) -> dict:
    return {
        "postId": post_id,
        "kind": "turn",
        "turnId": "turn-2673",
        "door": "open-webui",
        "rule": "door-open-webui",
        "responder": "alpha",
        "text": PROMPT_TEXT,
        "conversation": [{"text": PRIOR_TEXT}],
    }


def parse_events(raw: str) -> list[dict]:
    events = []
    for line in raw.splitlines():
        line = line.strip()
        if line.startswith("{"):
            events.append(json.loads(line))
    return events


def events_named(events: list[dict], name: str) -> list[dict]:
    return [e for e in events if e.get("event") == name]


def completed(returncode: int, stdout: str = "", stderr: str = ""):
    return subprocess.CompletedProcess(["x"], returncode, stdout, stderr)


def make_executable(directory: str, name: str) -> str:
    path = os.path.join(directory, name)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write("#!/bin/sh\nexit 0\n")
    os.chmod(path, 0o755)
    return path


class IdentityTestCase(unittest.TestCase):
    def setUp(self):
        aa._harness_version_cache.clear()
        self.addCleanup(aa._harness_version_cache.clear)

    def assert_no_leak(self, *blobs: str) -> None:
        for blob in blobs:
            for marker in LEAK_MARKERS:
                self.assertNotIn(marker, blob)


class MentionEnvTest(IdentityTestCase):
    def test_queue_responder_matches_responder_and_harness_stays_distinct(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = multi_config(str(Path(tmp) / "state.json"))
            env = aa.mention_env(cfg, turn_row(), harness_name="second-codex")
        self.assertEqual(env["AXLE_RESPONDER"], "alpha")
        self.assertEqual(env["AXLE_QUEUE_RESPONDER"], "alpha")
        self.assertEqual(env["AXLE_HARNESS"], "second-codex")

    def test_single_harness_env_sets_queue_responder(self):
        env = aa.mention_env(single_config(["stub-harness", "-p"]), turn_row())
        self.assertEqual(env["AXLE_RESPONDER"], "alpha")
        self.assertEqual(env["AXLE_QUEUE_RESPONDER"], "alpha")


class MultiHarnessLaunchTest(IdentityTestCase):
    def test_failover_order_names_executing_harness_and_claim_keeps_responder(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = multi_config(str(Path(tmp) / "state.json"))
            row = turn_row()
            edge = FakeEdge(mentions=[row])
            seen = []
            out = io.StringIO()

            def run_harness(argv, env):
                # The launch record is already on stdout when the process starts.
                seen.append(
                    {
                        "argv0": argv[0],
                        "responder": env["AXLE_RESPONDER"],
                        "queueResponder": env["AXLE_QUEUE_RESPONDER"],
                        "harness": env["AXLE_HARNESS"],
                        "launchesBefore": len(
                            events_named(parse_events(out.getvalue()), "harness_launch")
                        ),
                    }
                )
                return 0

            with contextlib.redirect_stdout(out):
                result = aa.poll_once(
                    cfg,
                    BEARER_TOKEN,
                    edge,
                    run_harness,
                    model_auth_config={"failoverOrder": ["codex", "cursor"]},
                )

        self.assertEqual(result, "answered")
        # The queue claim is still made and kept under the configured responder.
        self.assertEqual(len(edge.wait_queries), 1)
        self.assertEqual(edge.wait_queries[0]["responder"], ["alpha"])
        self.assertTrue(edge.heartbeats)
        for payload in edge.heartbeats + edge.renews + edge.releases:
            self.assertEqual(payload["responder"], "alpha")
        self.assertEqual(edge.releases, [])
        # Exactly one harness ran, and it was the reordered second entry.
        self.assertEqual(
            seen,
            [
                {
                    "argv0": "stub-codex",
                    "responder": "alpha",
                    "queueResponder": "alpha",
                    "harness": "second-codex",
                    "launchesBefore": 1,
                }
            ],
        )
        events = parse_events(out.getvalue())
        self.assertEqual(
            events_named(events, "harness_launch"),
            [
                {
                    "event": "harness_launch",
                    "postId": row["postId"],
                    "responder": "alpha",
                    "harness": "second-codex",
                    "provider": "codex",
                    "attempt": 0,
                    "harnessVersion": None,
                }
            ],
        )
        self.assert_no_leak(out.getvalue())

    def test_quota_failover_reports_attempt_and_exit_carries_responder(self):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = multi_config(str(Path(tmp) / "state.json"))
            row = turn_row()
            edge = FakeEdge(mentions=[row])
            started = []

            def run_harness(argv, env):
                started.append(argv[0])
                if argv[0] == "stub-codex":
                    return (
                        1,
                        f"HTTP 429 Too Many Requests: Bearer {JWT_LIKE} {PROMPT_TEXT}",
                    )
                return 0

            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                result = aa.poll_once(
                    cfg,
                    BEARER_TOKEN,
                    edge,
                    run_harness,
                    model_auth_config={"failoverOrder": ["codex", "cursor"]},
                )

        self.assertEqual(result, "answered")
        self.assertEqual(started, ["stub-codex", "stub-cursor"])
        self.assertEqual(edge.releases, [])
        events = parse_events(out.getvalue())
        launches = events_named(events, "harness_launch")
        self.assertEqual(
            [(e["harness"], e["provider"], e["attempt"]) for e in launches],
            [("second-codex", "codex", 0), ("first-cursor", "cursor", 1)],
        )
        for launch in launches:
            self.assertEqual(launch["responder"], "alpha")
            self.assertEqual(launch["postId"], row["postId"])
            self.assertEqual(
                set(launch),
                {
                    "event",
                    "postId",
                    "responder",
                    "harness",
                    "provider",
                    "attempt",
                    "harnessVersion",
                },
            )
        exits = events_named(events, "harness_exit")
        self.assertEqual(len(exits), 1)
        self.assertEqual(exits[0]["postId"], row["postId"])
        self.assertEqual(exits[0]["responder"], "alpha")
        self.assertEqual(exits[0]["harness"], "second-codex")
        self.assertEqual(exits[0]["exitCategory"], "quota_exhausted")
        self.assertIn("harnessVersion", exits[0])
        self.assertIsNone(exits[0]["harnessVersion"])
        # A launch and its exit correlate by postId and harness.
        self.assertEqual(
            (launches[0]["postId"], launches[0]["harness"]),
            (exits[0]["postId"], exits[0]["harness"]),
        )
        self.assert_no_leak(json.dumps(launches), json.dumps(exits))

    def test_custom_provider_is_reported_as_custom_without_a_probe(self):
        with tempfile.TemporaryDirectory() as tmp:
            raw_harnesses = [
                {
                    "name": "house-runner",
                    "authCheck": False,
                    "harness": ["stub-runner", "-p"],
                    "allowedToolsFlag": None,
                }
            ]
            cfg = multi_config(str(Path(tmp) / "state.json"), harnesses=raw_harnesses)
            edge = FakeEdge(mentions=[turn_row()])
            out = io.StringIO()
            with (
                contextlib.redirect_stdout(out),
                mock.patch.object(aa, "probe_harness_version") as probe,
            ):
                result = aa.poll_once(cfg, BEARER_TOKEN, edge, lambda argv, env: 0)
        self.assertEqual(result, "answered")
        probe.assert_not_called()
        launches = events_named(parse_events(out.getvalue()), "harness_launch")
        self.assertEqual(len(launches), 1)
        self.assertEqual(launches[0]["harness"], "house-runner")
        self.assertEqual(launches[0]["provider"], "custom")
        self.assertIsNone(launches[0]["harnessVersion"])


class SingleHarnessLaunchTest(IdentityTestCase):
    def _run(self, version_result, harness_code=1):
        """Run one single-harness poll through the real subprocess path with subprocess.run faked."""
        row = turn_row()
        edge = FakeEdge(mentions=[row])
        calls = []
        out = io.StringIO()

        def fake_run(argv, **kwargs):
            is_probe = list(argv[1:]) == ["--version"]
            calls.append(
                {
                    "probe": is_probe,
                    "argv": list(argv),
                    "env": dict(kwargs.get("env") or {}),
                    "timeout": kwargs.get("timeout"),
                    "launchesBefore": len(
                        events_named(parse_events(out.getvalue()), "harness_launch")
                    ),
                }
            )
            if is_probe:
                if isinstance(version_result, BaseException):
                    raise version_result
                return version_result
            return completed(
                harness_code, f"model output {PROMPT_TEXT}", f"Bearer {JWT_LIKE}"
            )

        with tempfile.TemporaryDirectory() as tmp:
            exe = make_executable(tmp, "claude")
            cfg = single_config([exe, "-p", "prompt"])
            with (
                mock.patch.dict(os.environ, {"AXLE_TEST_SECRET_2673": ENV_SECRET}),
                mock.patch.object(aa.subprocess, "run", side_effect=fake_run),
                contextlib.redirect_stdout(out),
            ):
                result = aa.poll_once(cfg, BEARER_TOKEN, edge)
        return result, row, edge, calls, parse_events(out.getvalue()), out.getvalue()

    def test_launch_and_exit_share_responder_harness_and_version(self):
        result, row, edge, calls, events, raw = self._run(
            completed(0, "\x1b[1m2.4.1 (Stub Code)\x1b[0m\nextra line\n")
        )
        self.assertEqual(result, "harness_error")
        self.assertEqual(edge.wait_queries[0]["responder"], ["alpha"])
        self.assertEqual([r["responder"] for r in edge.releases], ["alpha"])

        probes = [c for c in calls if c["probe"]]
        runs = [c for c in calls if not c["probe"]]
        self.assertEqual(len(probes), 1)
        self.assertEqual(len(runs), 1)
        # The probe is bounded and runs outside the harness environment.
        self.assertLessEqual(probes[0]["timeout"], 3)
        self.assertNotIn(ENV_SECRET, json.dumps(probes[0]["env"]))
        for name in probes[0]["env"]:
            self.assertFalse(name.startswith("AXLE_"), name)
        self.assertNotIn(PROMPT_TEXT, json.dumps(probes[0]))
        # The harness itself still gets its normal environment.
        self.assertEqual(runs[0]["env"]["AXLE_RESPONDER"], "alpha")
        self.assertEqual(runs[0]["env"]["AXLE_QUEUE_RESPONDER"], "alpha")
        # The launch record is emitted before the harness process starts.
        self.assertEqual(runs[0]["launchesBefore"], 1)

        launches = events_named(events, "harness_launch")
        self.assertEqual(
            launches,
            [
                {
                    "event": "harness_launch",
                    "postId": row["postId"],
                    "responder": "alpha",
                    "harness": "claude",
                    "provider": "claude",
                    "attempt": 0,
                    "harnessVersion": "2.4.1 (Stub Code)",
                }
            ],
        )
        exits = events_named(events, "harness_exit")
        self.assertEqual(len(exits), 1)
        self.assertEqual(exits[0]["postId"], row["postId"])
        self.assertEqual(exits[0]["responder"], "alpha")
        self.assertEqual(exits[0]["harness"], "claude")
        self.assertEqual(exits[0]["harnessVersion"], "2.4.1 (Stub Code)")
        self.assertEqual(exits[0]["exitCategory"], "nonzero_exit")
        self.assert_no_leak(raw)

    def test_version_timeout_reports_null_and_launch_continues(self):
        result, _row, _edge, calls, events, raw = self._run(
            subprocess.TimeoutExpired(cmd="claude", timeout=3, output=PROMPT_TEXT)
        )
        self.assertEqual(result, "harness_error")
        self.assertEqual([c["probe"] for c in calls], [True, False])
        self.assertIsNone(events_named(events, "harness_launch")[0]["harnessVersion"])
        self.assertIsNone(events_named(events, "harness_exit")[0]["harnessVersion"])
        self.assert_no_leak(raw)

    def test_version_nonzero_exit_reports_null_and_launch_continues(self):
        result, _row, _edge, calls, events, raw = self._run(
            completed(2, "9.9.9\n", f"Bearer {JWT_LIKE}")
        )
        self.assertEqual(result, "harness_error")
        self.assertEqual([c["probe"] for c in calls], [True, False])
        self.assertIsNone(events_named(events, "harness_launch")[0]["harnessVersion"])
        self.assertIsNone(events_named(events, "harness_exit")[0]["harnessVersion"])
        self.assert_no_leak(raw)

    def test_successful_single_run_emits_launch_with_executable_basename(self):
        row = turn_row()
        edge = FakeEdge(mentions=[row])
        out = io.StringIO()
        cfg = single_config(["/opt/stub/bin/stub-harness", "-p", "prompt"])
        with contextlib.redirect_stdout(out):
            result = aa.poll_once(cfg, BEARER_TOKEN, edge, lambda argv, env: 0)
        self.assertEqual(result, "answered")
        events = parse_events(out.getvalue())
        launches = events_named(events, "harness_launch")
        self.assertEqual(len(launches), 1)
        self.assertEqual(launches[0]["harness"], "stub-harness")
        self.assertEqual(launches[0]["responder"], "alpha")
        self.assertEqual(launches[0]["provider"], "custom")
        self.assertEqual(launches[0]["attempt"], 0)
        self.assertIsNone(launches[0]["harnessVersion"])
        self.assertEqual(events_named(events, "harness_exit"), [])
        self.assert_no_leak(out.getvalue())


class VersionProbeTest(IdentityTestCase):
    def _probe(self, result, *, name="codex", kind="codex"):
        calls = []

        def fake_run(argv, **kwargs):
            calls.append((list(argv), kwargs))
            if isinstance(result, BaseException):
                raise result
            return result

        with tempfile.TemporaryDirectory() as tmp:
            exe = make_executable(tmp, name)
            version = aa.probe_harness_version([exe, "exec"], kind, run=fake_run)
        return version, calls, exe

    def test_success_returns_first_clean_line(self):
        version, calls, exe = self._probe(
            completed(0, "\n\x1b[32mcodex-cli 0.42.0\x1b[0m\r\nsecond line\n")
        )
        self.assertEqual(version, "codex-cli 0.42.0")
        self.assertEqual(len(calls), 1)
        argv, kwargs = calls[0]
        self.assertEqual(argv, [exe, "--version"])
        self.assertLessEqual(kwargs["timeout"], 3)
        self.assertGreater(kwargs["timeout"], 0)

    def test_output_is_capped_at_80_characters(self):
        version, _calls, _exe = self._probe(completed(0, "v" + "1" * 300 + "\n"))
        self.assertEqual(len(version), 80)

    def test_token_like_output_is_redacted(self):
        version, _calls, _exe = self._probe(
            completed(0, f"codex 1.0 Bearer {JWT_LIKE}\n")
        )
        self.assertIsNotNone(version)
        self.assertNotIn("eyJhbGciOiJIUzI1NiJ9", version)
        self.assertNotIn("sig2673456789", version)

    def test_timeout_maps_to_none(self):
        version, calls, _exe = self._probe(
            subprocess.TimeoutExpired(cmd="codex", timeout=3)
        )
        self.assertIsNone(version)
        self.assertEqual(len(calls), 1)

    def test_nonzero_exit_maps_to_none(self):
        version, _calls, _exe = self._probe(completed(1, "codex-cli 0.42.0\n"))
        self.assertIsNone(version)

    def test_spawn_error_and_empty_output_map_to_none(self):
        version, _calls, _exe = self._probe(OSError("exec format error"))
        self.assertIsNone(version)
        aa._harness_version_cache.clear()
        version, _calls, _exe = self._probe(completed(0, "\x1b[0m\n  \n"))
        self.assertIsNone(version)

    def test_missing_executable_maps_to_none_without_running(self):
        run = mock.Mock()
        with tempfile.TemporaryDirectory() as tmp:
            missing = os.path.join(tmp, "codex")
            self.assertIsNone(aa.probe_harness_version([missing], "codex", run=run))
            self.assertIsNone(
                aa.probe_harness_version(["codex"], "codex", search_path=tmp, run=run)
            )
        run.assert_not_called()

    def test_unknown_provider_kind_is_never_probed(self):
        run = mock.Mock()
        with tempfile.TemporaryDirectory() as tmp:
            exe = make_executable(tmp, "stub-runner")
            for kind in ("generic", "custom", None, ""):
                self.assertIsNone(aa.probe_harness_version([exe], kind, run=run))
        self.assertIsNone(aa.probe_harness_version([], "codex", run=run))
        run.assert_not_called()

    def test_result_is_cached_per_path_and_mtime(self):
        outputs = iter(["codex-cli 1.0.0\n", "codex-cli 2.0.0\n", "other 3.0.0\n"])
        calls = []

        def fake_run(argv, **kwargs):
            calls.append(list(argv))
            return completed(0, next(outputs))

        with tempfile.TemporaryDirectory() as tmp:
            exe = make_executable(tmp, "codex")
            first = aa.probe_harness_version([exe], "codex", run=fake_run)
            again = aa.probe_harness_version([exe], "codex", run=fake_run)
            self.assertEqual((first, again), ("codex-cli 1.0.0", "codex-cli 1.0.0"))
            self.assertEqual(len(calls), 1)
            # An upgraded binary (new mtime) is probed again.
            stat = os.stat(exe)
            os.utime(exe, ns=(stat.st_atime_ns, stat.st_mtime_ns + 5_000_000_000))
            self.assertEqual(
                aa.probe_harness_version([exe], "codex", run=fake_run),
                "codex-cli 2.0.0",
            )
            # A different executable path has its own entry.
            other_dir = os.path.join(tmp, "other")
            os.mkdir(other_dir)
            other = make_executable(other_dir, "codex")
            self.assertEqual(
                aa.probe_harness_version([other], "codex", run=fake_run),
                "other 3.0.0",
            )
        self.assertEqual(len(calls), 3)

    def test_failure_is_cached_too(self):
        calls = []

        def fake_run(argv, **kwargs):
            calls.append(list(argv))
            raise subprocess.TimeoutExpired(cmd=argv, timeout=3)

        with tempfile.TemporaryDirectory() as tmp:
            exe = make_executable(tmp, "codex")
            self.assertIsNone(aa.probe_harness_version([exe], "codex", run=fake_run))
            self.assertIsNone(aa.probe_harness_version([exe], "codex", run=fake_run))
        self.assertEqual(len(calls), 1)

    def test_probe_environment_is_minimal_and_resolves_on_harness_path(self):
        captured = {}

        def fake_run(argv, **kwargs):
            captured["argv"] = list(argv)
            captured["kwargs"] = kwargs
            return completed(0, "codex-cli 0.42.0\n")

        with tempfile.TemporaryDirectory() as tmp:
            exe = make_executable(tmp, "codex")
            with mock.patch.dict(
                os.environ,
                {
                    "AXLE_TEST_SECRET_2673": ENV_SECRET,
                    "AXLE_MCP_TOKEN": BEARER_TOKEN,
                },
            ):
                version = aa.probe_harness_version(
                    ["codex", "exec", PROMPT_TEXT],
                    "codex",
                    search_path=tmp,
                    run=fake_run,
                )
        self.assertEqual(version, "codex-cli 0.42.0")
        self.assertEqual(captured["argv"], [os.path.abspath(exe), "--version"])
        env = captured["kwargs"]["env"]
        self.assertEqual(env["PATH"], tmp)
        self.assertLessEqual(
            set(env), {"PATH", "NO_COLOR", "TERM", "HOME", "LANG", "LC_ALL"}
        )
        self.assertEqual(captured["kwargs"]["stdin"], subprocess.DEVNULL)
        self.assert_no_leak(json.dumps(captured["argv"]), json.dumps(env))


if __name__ == "__main__":
    unittest.main()
