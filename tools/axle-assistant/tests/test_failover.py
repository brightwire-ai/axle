"""Unit tests for multi-subscription quota failover, cooldown persistence, heartbeat health, and CLI auth helpers."""

from __future__ import annotations

import io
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
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import axle_assistant as aa  # noqa: E402
import bootstrap as bs  # noqa: E402
import failover as fo  # noqa: E402

SERVER_TOOLS = [
    "mention_queue_ack",
    "assistant_turn_get",
    "assistant_reply",
    "docs_read",
]


class FakeClock:
    def __init__(self, start: float = 1_800_000_000.0):
        self.now = float(start)

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class FakeEdge:
    def __init__(self, mentions=None, tools=None):
        self.mentions = list(mentions or [])
        self.tools = list(SERVER_TOOLS if tools is None else tools)
        self.calls = []
        self.heartbeats = []
        self.releases = []
        self.renews = []
        self.waits = 0

    def __call__(self, cfg, token, method, path, body, timeout):
        self.calls.append(
            {
                "method": method,
                "path": path,
                "body": body,
                "token": token,
                "timeout": timeout,
            }
        )
        if path == "/me":
            return 200, {
                "role": "hub-admin",
                "scopes": ["mentions:read", "mentions:ack"],
                "allowedTools": self.tools,
            }
        if path.startswith("/mentions/wait"):
            self.waits += 1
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


def multi_config(state_file: str | None = None, **extra) -> dict:
    raw = {
        "mcpBase": "http://127.0.0.1",
        "responder": "hub-assistant",
        "tokenCommand": ["print-token"],
        "timeoutSeconds": 0,
        "heartbeatSeconds": 30,
        "stateFile": state_file,
        "harnesses": [
            {
                "name": "cursor-agent",
                "provider": "cursor-agent",
                "authCheck": False,
                "harness": ["stub-cursor", "-p"],
                "allowedToolsFlag": None,
            },
            {
                "name": "codex",
                "provider": "codex",
                "authCheck": False,
                "command": ["stub-codex", "exec"],
                "allowedToolsFlag": None,
            },
            {
                "name": "claude-code",
                "provider": "claude-code",
                "authCheck": False,
                "harness": ["stub-claude", "-p"],
                "allowedToolsFlag": "--allowedTools",
                "toolPrefix": "mcp__axle__",
                "budgetFlag": "--max-budget-usd",
            },
        ],
    }
    raw.update(extra)
    return aa.load_config_dict(raw)


def turn_row(post_id: str = "turn:" + "a" * 24) -> dict:
    return {
        "postId": post_id,
        "kind": "turn",
        "turnId": "turn-123",
        "door": "open-webui",
        "rule": "door-open-webui",
        "responder": "hub-assistant",
        "text": "TOP_SECRET_USER_MESSAGE_TEXT",
        "conversation": [{"text": "PRIOR_SECRET_CONVERSATION"}],
    }


class MultiConfigTest(unittest.TestCase):
    def test_parses_ordered_harnesses_and_defaults(self):
        cfg = multi_config()
        self.assertTrue(aa.is_multi_harness(cfg))
        self.assertEqual(cfg["cooldownSeconds"], 2700)
        names = [h["name"] for h in cfg["harnesses"]]
        self.assertEqual(names, ["cursor-agent", "codex", "claude-code"])
        self.assertEqual(cfg["harnesses"][0]["cooldownSeconds"], 2700)
        self.assertEqual(cfg["harnesses"][1]["harness"], ["stub-codex", "exec"])
        self.assertEqual(cfg["harnesses"][2]["budgetFlag"], "--max-budget-usd")

    def test_cooldown_minutes_and_per_harness_override(self):
        raw = {
            "mcpBase": "https://mcp.example",
            "responder": "hub-assistant",
            "tokenCommand": ["print-token"],
            "cooldownMinutes": 30,
            "harnesses": [
                {"name": "cursor-agent", "harness": ["cursor-agent", "-p"]},
                {
                    "name": "codex",
                    "harness": ["codex", "exec"],
                    "cooldownSeconds": 600,
                },
            ],
        }
        cfg = aa.load_config_dict(raw)
        self.assertEqual(cfg["cooldownSeconds"], 1800)
        self.assertEqual(cfg["harnesses"][0]["cooldownSeconds"], 1800)
        self.assertEqual(cfg["harnesses"][1]["cooldownSeconds"], 600)
        # Smart default: non-claude harness in harnesses list defaults allowedToolsFlag to None.
        self.assertIsNone(cfg["harnesses"][0]["allowedToolsFlag"])
        self.assertIsNone(cfg["harnesses"][1]["allowedToolsFlag"])

    def test_rejects_invalid_multi_harness_configs(self):
        base = {
            "mcpBase": "https://mcp.example",
            "responder": "hub-assistant",
            "tokenCommand": ["print-token"],
        }
        bad_cases = [
            {
                **base,
                "harness": ["claude"],
                "harnesses": [{"name": "codex", "harness": ["codex"]}],
            },
            {**base, "harnesses": []},
            {
                **base,
                "harnesses": [
                    {"name": "codex", "harness": ["codex"]},
                    {"name": "codex", "harness": ["codex"]},
                ],
            },
            {
                **base,
                "harnesses": [
                    {
                        "name": "codex",
                        "harness": ["codex"],
                        "allowedTools": ["docs_read"],
                    }
                ],
            },
            {
                **base,
                "harnesses": [
                    {"name": "claude-code", "harness": ["claude", "--allowedTools"]}
                ],
            },
            {
                **base,
                "harnesses": [
                    {
                        "name": "claude-code",
                        "harness": ["claude", "mcp__axle__docs_read"],
                    }
                ],
            },
            {
                **base,
                "harnesses": [
                    {"name": "codex", "harness": ["codex"], "command": ["codex"]}
                ],
            },
            {
                **base,
                "harnesses": [
                    {"name": "codex", "harness": ["codex"], "quotaPatterns": ["[bad"]}
                ],
            },
            {
                **base,
                "cooldownSeconds": 60,
                "cooldownMinutes": 1,
                "harnesses": [{"name": "codex", "harness": ["codex"]}],
            },
        ]
        for case in bad_cases:
            with self.subTest(case=case):
                with self.assertRaises(aa.ConfigError):
                    aa.load_config_dict(case)

    def test_single_harness_backwards_compatibility(self):
        raw = {
            "mcpBase": "http://127.0.0.1",
            "responder": "claude-code",
            "tokenCommand": ["print-token"],
            "timeoutSeconds": 0,
            "harness": ["claude", "-p"],
        }
        cfg = aa.load_config_dict(raw)
        self.assertFalse(aa.is_multi_harness(cfg))
        self.assertIsNone(cfg["stateFile"])
        edge = FakeEdge(mentions=[{"postId": "p" * 26}])
        result = aa.poll_once(cfg, "tok", edge, lambda argv, env: 0)
        self.assertEqual(result, "answered")
        # Legacy heartbeat payload shape is untouched for single-harness configs.
        self.assertEqual(
            edge.heartbeats, [{"responder": "claude-code", "status": "up"}]
        )

    def test_bootstrap_multi_harnesses_writes_valid_config(self):
        with tempfile.TemporaryDirectory() as tmp:
            ws = Path(tmp) / "hub-admin-acme"
            out = io.StringIO()
            code = bs.main(
                [
                    "--hub-mcp",
                    "https://mcp.hub.example.test",
                    "--responder",
                    "hub-assistant",
                    "--harnesses",
                    "cursor-agent,codex,claude-code",
                    "--dir",
                    str(ws),
                    "--platform",
                    "none",
                    "--python",
                    "/opt/test/bin/python3",
                    "--skip-check",
                ],
                out=out,
            )
            self.assertEqual(code, 0, out.getvalue())
            loaded = aa.load_config(ws / "config.json")
            self.assertEqual(
                [h["name"] for h in loaded["harnesses"]],
                ["cursor-agent", "codex", "claude-code"],
            )
            self.assertTrue((ws / ".cursor/cli.json").exists())


class QuotaDetectionTest(unittest.TestCase):
    def test_exit_codes_and_deterministic_patterns(self):
        entry = {"name": "cursor-agent", "provider": "cursor-agent"}
        self.assertTrue(fo.is_quota_error(entry, 75))
        self.assertTrue(
            fo.is_quota_error(entry, 1, stderr="Error: HTTP 429 Too Many Requests")
        )
        self.assertTrue(
            fo.is_quota_error(entry, 1, stderr="rate_limit_exceeded for model")
        )
        self.assertTrue(
            fo.is_quota_error(entry, 1, stdout="insufficient_quota on subscription")
        )
        self.assertTrue(
            fo.is_quota_error(
                entry, 1, stderr="fast requests exhausted for billing period"
            )
        )
        # Exit 0 is never a quota error even if output mentions 429 / rate limit.
        self.assertFalse(
            fo.is_quota_error(entry, 0, stdout="The API returned HTTP 429 rate limit.")
        )
        # Ordinary non-quota failures are not misclassified.
        self.assertFalse(
            fo.is_quota_error(entry, 1, stderr="SyntaxError: unexpected EOF")
        )


class FailoverExecutionTest(unittest.TestCase):
    def test_primary_quota_fails_over_immediately_to_secondary_and_persists_cooldown(
        self,
    ):
        clock = FakeClock(1_800_000_000)
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "state.json"
            cfg = multi_config(state_file=str(state_path))
            edge = FakeEdge(mentions=[turn_row()])
            calls = []

            def run_harness(argv, env):
                calls.append((argv[0], env["AXLE_HARNESS"], env["AXLE_TURN_ID"]))
                if argv[0] == "stub-cursor":
                    return (
                        1,
                        "HTTP 429 Too Many Requests: Bearer eyJhbGciOiJIUzI1NiJ9.payload123.sig123456789 TOP_SECRET_USER_MESSAGE_TEXT",
                    )
                if argv[0] == "stub-codex":
                    return 0
                raise AssertionError(f"unexpected harness {argv[0]}")

            with mock.patch("builtins.print") as log:
                result = aa.poll_once(
                    cfg,
                    "secret-bearer-token-999",
                    edge,
                    run_harness,
                    clock=clock,
                )

            self.assertEqual(result, "answered")
            self.assertEqual(
                calls,
                [
                    ("stub-cursor", "cursor-agent", "turn-123"),
                    ("stub-codex", "codex", "turn-123"),
                ],
            )
            # Claim was kept across failover — zero release calls!
            self.assertEqual(edge.releases, [])
            # Heartbeats reported initial ready state and then failover state with cooldownUntil.
            self.assertEqual(len(edge.heartbeats), 2)
            self.assertEqual(edge.heartbeats[0]["status"], "up")
            self.assertEqual(edge.heartbeats[0]["activeHarness"], "cursor-agent")
            self.assertEqual(edge.heartbeats[1]["status"], "up")
            self.assertEqual(edge.heartbeats[1]["activeHarness"], "codex")
            by_name = {h["name"]: h for h in edge.heartbeats[1]["harnesses"]}
            self.assertEqual(by_name["cursor-agent"]["status"], "quota-cooldown")
            self.assertEqual(
                by_name["cursor-agent"]["cooldownUntil"],
                fo.utc_iso(clock.now + 2700),
            )
            self.assertEqual(by_name["codex"]["status"], "ready")
            self.assertEqual(by_name["claude-code"]["status"], "ready")

            # Persisted state file has mode 0600 and contains ONLY ids/timestamps.
            self.assertTrue(state_path.exists())
            mode = stat.S_IMODE(state_path.stat().st_mode)
            self.assertEqual(mode, 0o600)
            raw_state = state_path.read_text(encoding="utf-8")
            parsed_state = json.loads(raw_state)
            self.assertEqual(parsed_state["schema"], fo.STATE_SCHEMA)
            self.assertEqual(list(parsed_state["cooldowns"].keys()), ["cursor-agent"])
            self.assertEqual(
                set(parsed_state["cooldowns"]["cursor-agent"].keys()),
                {"reason", "startedAt", "cooldownUntil", "untilEpoch"},
            )
            # Zero tokens or message text in state file, logs, or heartbeats!
            logged = "\n".join(str(c.args[0]) for c in log.call_args_list)
            hb_dump = json.dumps(edge.heartbeats)
            for secret in (
                "secret-bearer-token-999",
                "eyJhbGciOiJIUzI1NiJ9",
                "TOP_SECRET_USER_MESSAGE_TEXT",
                "PRIOR_SECRET_CONVERSATION",
            ):
                self.assertNotIn(secret, raw_state)
                self.assertNotIn(secret, logged)
                self.assertNotIn(secret, hb_dump)

            # Next poll before cooldown expiry skips cursor-agent completely!
            clock.advance(600)
            edge2 = FakeEdge(mentions=[turn_row("turn:" + "b" * 24)])
            calls2 = []
            res2 = aa.poll_once(
                cfg,
                "tok",
                edge2,
                lambda argv, env: calls2.append(argv[0]) or 0,
                clock=clock,
            )
            self.assertEqual(res2, "answered")
            self.assertEqual(calls2, ["stub-codex"])

    def test_all_harnesses_in_cooldown_releases_claim_and_heartbeats_quota(self):
        clock = FakeClock(1_800_000_000)
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "state.json"
            cfg = multi_config(state_file=str(state_path))
            row = turn_row()
            edge = FakeEdge(mentions=[row])
            started = []

            def run_harness(argv, env):
                started.append(argv[0])
                if argv[0] == "stub-cursor":
                    return (1, "HTTP 429 rate limit exceeded")
                if argv[0] == "stub-codex":
                    return 75
                return (1, "usage limit reached")

            with mock.patch("builtins.print"):
                result = aa.poll_once(cfg, "tok", edge, run_harness, clock=clock)

            self.assertEqual(result, "quota")
            self.assertEqual(started, ["stub-cursor", "stub-codex", "stub-claude"])
            self.assertEqual(
                edge.releases,
                [
                    {
                        "postId": row["postId"],
                        "responder": "hub-assistant",
                        "category": "quota_exhausted",
                    }
                ],
            )
            last_hb = edge.heartbeats[-1]
            self.assertEqual(last_hb["status"], "quota")
            self.assertNotIn("activeHarness", last_hb)
            self.assertEqual(
                [h["status"] for h in last_hb["harnesses"]],
                ["quota-cooldown", "quota-cooldown", "quota-cooldown"],
            )
            for item in last_hb["harnesses"]:
                self.assertIn("cooldownUntil", item)

            # Next poll while all are still in cooldown skips /mentions/wait and heartbeats quota!
            clock.advance(60)
            edge2 = FakeEdge(mentions=[row])
            started2 = []
            res2 = aa.poll_once(
                cfg,
                "tok",
                edge2,
                lambda argv, env: started2.append(argv[0]) or 0,
                clock=clock,
            )
            self.assertEqual(res2, "quota")
            self.assertEqual(edge2.waits, 0)
            self.assertEqual(started2, [])
            self.assertEqual(edge2.heartbeats[-1]["status"], "quota")

    def test_cooldown_expiry_recovers_primary_harness(self):
        clock = FakeClock(1_800_000_000)
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "state.json"
            cfg = multi_config(state_file=str(state_path), cooldownSeconds=120)
            store = fo.CooldownStore(state_path, clock=clock)
            store.set_cooldown("cursor-agent", 120, now=clock.now)

            # Before expiry: runs secondary.
            clock.advance(60)
            edge1 = FakeEdge(mentions=[turn_row()])
            ran1 = []
            self.assertEqual(
                aa.poll_once(
                    cfg,
                    "tok",
                    edge1,
                    lambda argv, env: ran1.append(argv[0]) or 0,
                    clock=clock,
                ),
                "answered",
            )
            self.assertEqual(ran1, ["stub-codex"])
            self.assertEqual(
                edge1.heartbeats[0]["harnesses"][0]["status"], "quota-cooldown"
            )

            # After expiry: state is pruned and primary recovers!
            clock.advance(61)
            edge2 = FakeEdge(mentions=[turn_row()])
            ran2 = []
            self.assertEqual(
                aa.poll_once(
                    cfg,
                    "tok",
                    edge2,
                    lambda argv, env: ran2.append(argv[0]) or 0,
                    clock=clock,
                ),
                "answered",
            )
            self.assertEqual(ran2, ["stub-cursor"])
            self.assertEqual(edge2.heartbeats[0]["activeHarness"], "cursor-agent")
            self.assertEqual(edge2.heartbeats[0]["harnesses"][0]["status"], "ready")
            self.assertNotIn("cooldownUntil", edge2.heartbeats[0]["harnesses"][0])
            # Disk state file pruned expired cooldown cleanly.
            self.assertEqual(json.loads(state_path.read_text())["cooldowns"], {})

    def test_auth_missing_skips_unauthenticated_harness_and_reports_heartbeat(self):
        clock = FakeClock(1_800_000_000)
        cfg = multi_config()
        edge = FakeEdge(mentions=[turn_row()])
        ran = []

        def fake_auth(entry):
            return entry["name"] != "cursor-agent"

        res = aa.poll_once(
            cfg,
            "tok",
            edge,
            lambda argv, env: ran.append(argv[0]) or 0,
            auth_checker=fake_auth,
            clock=clock,
        )
        self.assertEqual(res, "answered")
        self.assertEqual(ran, ["stub-codex"])
        self.assertEqual(edge.heartbeats[0]["harnesses"][0]["status"], "auth-missing")
        self.assertEqual(edge.heartbeats[0]["harnesses"][1]["status"], "ready")
        self.assertEqual(edge.heartbeats[0]["activeHarness"], "codex")

        # When ALL harnesses are auth-missing, heartbeats down and skips /mentions/wait.
        edge_down = FakeEdge(mentions=[turn_row()])
        res_down = aa.poll_once(
            cfg,
            "tok",
            edge_down,
            lambda argv, env: 0,
            auth_checker=lambda _entry: False,
            clock=clock,
        )
        self.assertEqual(res_down, "auth_missing")
        self.assertEqual(edge_down.waits, 0)
        self.assertEqual(edge_down.heartbeats[-1]["status"], "down")

    def test_capped_routine_falls_through_to_budget_capable_harness(self):
        cfg = multi_config()
        routine_row = {
            "postId": "routine:" + "c" * 24,
            "kind": "routine",
            "routine": "decisions-digest",
            "runId": "run-9",
            "slot": "2026-12-08T15:00:00Z",
            "caps": {"usd_per_run": 0.75, "minutes": 10},
        }
        edge = FakeEdge(mentions=[routine_row])
        seen = []
        res = aa.poll_once(
            cfg,
            "tok",
            edge,
            lambda argv, env: seen.append(argv) or 0,
        )
        self.assertEqual(res, "answered")
        self.assertEqual(len(seen), 1)
        self.assertEqual(seen[0][0], "stub-claude")
        self.assertEqual(seen[0][seen[0].index("--max-budget-usd") + 1], "0.75")

    def test_non_quota_error_does_not_cool_down_or_fail_over(self):
        clock = FakeClock(1_800_000_000)
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "state.json"
            cfg = multi_config(state_file=str(state_path))
            row = turn_row()
            edge = FakeEdge(mentions=[row])
            ran = []
            res = aa.poll_once(
                cfg,
                "tok",
                edge,
                lambda argv, env: ran.append(argv[0]) or (1, "unexpected crash"),
                clock=clock,
            )
            self.assertEqual(res, "harness_error")
            self.assertEqual(ran, ["stub-cursor"])
            self.assertEqual(
                edge.releases,
                [
                    {
                        "postId": row["postId"],
                        "responder": "hub-assistant",
                        "category": "nonzero_exit",
                    }
                ],
            )
            self.assertFalse(state_path.exists())


class AuthHelperSubcommandsTest(unittest.TestCase):
    def test_auth_status_checks_each_harness_and_never_leaks_tokens(self):
        clock = FakeClock(1_800_000_000)
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "state.json"
            cfg_path = Path(tmp) / "config.json"
            store = fo.CooldownStore(state_path, clock=clock)
            store.set_cooldown("cursor-agent", 2700, now=clock.now)
            cfg_path.write_text(
                json.dumps(
                    {
                        "mcpBase": "https://mcp.example",
                        "responder": "hub-assistant",
                        "tokenCommand": ["print-token"],
                        "stateFile": str(state_path),
                        "harnesses": [
                            {
                                "name": "cursor-agent",
                                "provider": "cursor-agent",
                                "harness": ["cursor-agent", "-p"],
                            },
                            {
                                "name": "codex",
                                "provider": "codex",
                                "harness": ["codex", "exec"],
                            },
                            {
                                "name": "claude-code",
                                "provider": "claude-code",
                                "harness": ["claude", "-p"],
                            },
                        ],
                    }
                )
            )
            # Test check_harness_auth directly against JSON and text CLI outputs containing fake tokens.
            secret_jwt = "eyJhbGciOiJSUzI1NiJ9.supersecretpayload.signature999"

            fake_refresh = "sk-" + "secret" + "12345678901234"

            def fake_run(cmd, **kw):
                if cmd[0] == "cursor-agent":
                    return subprocess.CompletedProcess(
                        cmd,
                        0,
                        stdout=json.dumps({"loggedIn": True, "token": secret_jwt}),
                        stderr="",
                    )
                if cmd[0] == "codex":
                    return subprocess.CompletedProcess(
                        cmd, 0, stdout=f"Logged in (Bearer {secret_jwt})", stderr=""
                    )
                return subprocess.CompletedProcess(
                    cmd,
                    1,
                    stdout=json.dumps(
                        {"loggedIn": False, "refresh_token": fake_refresh}
                    ),
                    stderr="",
                )

            out = io.StringIO()
            with mock.patch.object(
                aa, "auth_status_report", wraps=aa.auth_status_report
            ):
                code = aa.main(
                    ["auth-status", "--config", str(cfg_path)],
                    auth_checker=lambda e: fo.check_harness_auth(
                        e, run=fake_run, which=lambda exe: f"/usr/bin/{exe}"
                    ),
                    out=out,
                )
            self.assertEqual(code, 0)
            raw_out = out.getvalue()
            self.assertNotIn(secret_jwt, raw_out)
            self.assertNotIn(fake_refresh, raw_out)
            report = json.loads(raw_out)
            self.assertEqual(report["event"], "auth_status")
            self.assertEqual(report["status"], "up")
            self.assertEqual(report["activeHarness"], "codex")
            by_name = {h["name"]: h for h in report["harnesses"]}
            self.assertEqual(by_name["cursor-agent"]["status"], "quota-cooldown")
            self.assertIn("cooldownUntil", by_name["cursor-agent"])
            self.assertEqual(
                by_name["cursor-agent"]["reauthCommand"], "cursor-agent login"
            )
            self.assertEqual(by_name["codex"]["status"], "ready")
            self.assertEqual(by_name["codex"]["authFlow"], "device-code")
            self.assertEqual(
                by_name["codex"]["reauthCommand"], "codex login --device-auth"
            )
            self.assertEqual(by_name["claude-code"]["status"], "auth-missing")
            self.assertEqual(
                by_name["claude-code"]["reauthCommand"], "claude auth login"
            )

    def test_auth_login_device_code_for_codex_and_xai_redacts_tokens(self):
        for name, expected_cmd in (
            ("codex", ["codex", "login", "--device-auth"]),
            ("xai", ["xai", "auth", "login", "--device-code"]),
        ):
            with self.subTest(harness=name):
                seen = []
                fake_key = "sk-" + "1234567890" + "abcdefghijklmnop"

                def fake_login_run(cmd, _seen=seen, _fk=fake_key, **kw):
                    _seen.append(cmd)
                    return subprocess.CompletedProcess(
                        cmd,
                        0,
                        stdout=(
                            "Open https://auth.example/device and enter code ABCD-1234\n"
                            "debug access_token=eyJhbGciOiJIUzI1NiJ9.payload123.sig123456789\n"
                            f"refresh_token={_fk}\n"
                        ),
                        stderr="",
                    )

                out = io.StringIO()
                code = aa.main(
                    ["auth-login", "--harness", name],
                    login_run=fake_login_run,
                    which=lambda exe: f"/usr/bin/{exe}",
                    out=out,
                )
                self.assertEqual(code, 0)
                self.assertEqual(seen, [expected_cmd])
                text = out.getvalue()
                self.assertIn("https://auth.example/device", text)
                self.assertIn("ABCD-1234", text)
                self.assertNotIn("eyJhbGciOiJIUzI1NiJ9", text)
                self.assertNotIn(fake_key, text)
                self.assertIn("[REDACTED]", text)

    def test_auth_login_interactive_prints_exact_one_line_command(self):
        for name, expected_line in (
            ("cursor-agent", "cursor-agent login"),
            ("claude-code", "claude auth login"),
        ):
            with self.subTest(harness=name):
                login_run = mock.Mock()
                out = io.StringIO()
                code = aa.main(
                    ["auth-login", "--harness", name],
                    login_run=login_run,
                    out=out,
                )
                self.assertEqual(code, 0)
                login_run.assert_not_called()
                lines = [
                    line.strip() for line in out.getvalue().splitlines() if line.strip()
                ]
                self.assertIn(expected_line, lines)

                out_json = io.StringIO()
                code_json = aa.main(
                    ["auth-login", "--harness", name, "--json"],
                    login_run=login_run,
                    out=out_json,
                )
                self.assertEqual(code_json, 0)
                payload = json.loads(out_json.getvalue())
                self.assertEqual(payload["authFlow"], "interactive")
                self.assertEqual(payload["command"], expected_line)


class HttpFailoverSubprocessTest(unittest.TestCase):
    """End-to-end subprocess test using real stub harness scripts and a local HTTP edge."""

    def test_real_stub_harness_primary_429_fails_over_to_secondary(self):
        turn_post_id = "turn:" + "f" * 24
        state = {"heartbeats": [], "releases": []}

        with tempfile.TemporaryDirectory() as tmpdir:
            tmp = Path(tmpdir)
            calls_log = tmp / "secondary-calls.json"
            state_file = tmp / "failover-state.json"
            cfg_path = tmp / "config.json"

            primary_stub = tmp / "primary_quota_stub.py"
            primary_stub.write_text(
                "import sys\n"
                "sys.stderr.write('HTTP 429 Too Many Requests: Bearer eyJhbGciOiJIUzI1NiJ9.leaktest999.sig99999999\\n')\n"
                "raise SystemExit(1)\n",
                encoding="utf-8",
            )
            secondary_stub = tmp / "secondary_ok_stub.py"
            secondary_stub.write_text(
                "import json, os, pathlib, sys\n"
                "pathlib.Path(sys.argv[1]).write_text(json.dumps({\n"
                "  'harness': os.environ.get('AXLE_HARNESS'),\n"
                "  'responder': os.environ.get('AXLE_RESPONDER'),\n"
                "  'postId': os.environ.get('AXLE_MENTION_POST_ID'),\n"
                "  'turnId': os.environ.get('AXLE_TURN_ID'),\n"
                "  'text': os.environ.get('AXLE_MENTION_TEXT'),\n"
                "}))\n",
                encoding="utf-8",
            )

            class Handler(BaseHTTPRequestHandler):
                def do_GET(self):
                    path = self.path.split("?", 1)[0]
                    if path == "/me":
                        self._json(
                            {
                                "role": "hub-admin",
                                "scopes": ["mentions:read", "mentions:ack"],
                                "allowedTools": SERVER_TOOLS,
                            }
                        )
                        return
                    if path == "/mentions/wait":
                        self._json({"mentions": [turn_row(turn_post_id)]})
                        return
                    self.send_response(404)
                    self.end_headers()

                def do_POST(self):
                    length = int(self.headers.get("content-length") or 0)
                    body = json.loads(self.rfile.read(length) or b"{}")
                    path = self.path.split("?", 1)[0]
                    if path == "/mentions/heartbeat":
                        state["heartbeats"].append(body)
                        self._json({"ok": True})
                        return
                    if path == "/mentions/release":
                        state["releases"].append(body)
                        self._json({"ok": True})
                        return
                    if path == "/mentions/renew":
                        self._json({"ok": True})
                        return
                    self.send_response(404)
                    self.end_headers()

                def _json(self, body):
                    raw = json.dumps(body).encode()
                    self.send_response(200)
                    self.send_header("content-type", "application/json")
                    self.send_header("content-length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)

                def log_message(self, fmt, *args):
                    return

            server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            port = server.server_address[1]
            try:
                cfg_path.write_text(
                    json.dumps(
                        {
                            "mcpBase": f"http://127.0.0.1:{port}",
                            "responder": "hub-assistant",
                            "tokenCommand": [
                                sys.executable,
                                "-c",
                                "print('ephemeral-poller-bearer-xyz')",
                            ],
                            "timeoutSeconds": 0,
                            "cooldownSeconds": 2700,
                            "stateFile": str(state_file),
                            "harnesses": [
                                {
                                    "name": "cursor-agent",
                                    "harness": [sys.executable, str(primary_stub)],
                                    "allowedToolsFlag": None,
                                },
                                {
                                    "name": "codex",
                                    "harness": [
                                        sys.executable,
                                        str(secondary_stub),
                                        str(calls_log),
                                    ],
                                    "allowedToolsFlag": None,
                                },
                            ],
                        }
                    ),
                    encoding="utf-8",
                )
                env = os.environ.copy()
                env["AXLE_MENTION_TEXT"] = "STALE_PARENT_MESSAGE_SECRET"
                proc = subprocess.run(
                    [
                        sys.executable,
                        str(Path(__file__).resolve().parents[1] / "axle_assistant.py"),
                        "--config",
                        str(cfg_path),
                        "once",
                    ],
                    capture_output=True,
                    text=True,
                    env=env,
                    timeout=20,
                )
                self.assertEqual(proc.returncode, 0, proc.stderr + proc.stdout)
                self.assertIn('"event": "answered"', proc.stdout)
                self.assertEqual(state["releases"], [])
                recorded = json.loads(calls_log.read_text(encoding="utf-8"))
                self.assertEqual(recorded["harness"], "codex")
                self.assertEqual(recorded["postId"], turn_post_id)
                self.assertEqual(recorded["turnId"], "turn-123")
                self.assertIsNone(recorded["text"])

                state_text = state_file.read_text(encoding="utf-8")
                self.assertIn("cursor-agent", state_text)
                for secret in (
                    "ephemeral-poller-bearer-xyz",
                    "eyJhbGciOiJIUzI1NiJ9",
                    "TOP_SECRET_USER_MESSAGE_TEXT",
                    "STALE_PARENT_MESSAGE_SECRET",
                ):
                    self.assertNotIn(secret, proc.stdout)
                    self.assertNotIn(secret, proc.stderr)
                    self.assertNotIn(secret, state_text)
                    self.assertNotIn(secret, json.dumps(state["heartbeats"]))
            finally:
                server.shutdown()
                server.server_close()


if __name__ == "__main__":
    unittest.main()
